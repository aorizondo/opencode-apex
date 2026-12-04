/**
 * Entrada de credenciales por elicitation MCP: tools del servidor MCP `apex` que piden los
 * datos al usuario con un formulario del propio harness (OpenCode, Claude Code, Hermes…) y
 * los escriben en el KDBX del proyecto. Quien llama a la tool (un agente, o `/cred add`)
 * solo recibe metadatos públicos: el secreto va del formulario al daemon y al fichero, sin
 * pasar por el modelo.
 *
 * - Protocolo 2026-07-28: cada pregunta es un `input_required` (multi-round-trip). Entre
 *   rondas no se guarda nada en memoria: lo aprendido viaja en `requestState`, firmado
 *   (HMAC) y con caducidad. Firmado, NO cifrado: ahí nunca va un secreto.
 * - El KDBX se abre en cada operación, porque el plugin y KeePassXC también lo escriben; el
 *   plugin recarga solo al ver cambiar el fichero (cred.kdbx.watch).
 * - Modo form: el secreto SE VE al escribirlo (los formularios MCP no tienen campo oculto).
 *   El usuario asume ese riesgo; el modo URL (página propia con campo oculto) es otra fase.
 */

import { randomBytes } from "node:crypto"
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
} from "@modelcontextprotocol/server"
import type { KdbxEntryRecord, KdbxStore } from "../core/kdbx.js"

/** Dónde y cómo abrir el KDBX de un proyecto. Lo entrega el plugin (POST /v1/cred); solo en memoria. */
export interface CredTarget {
  readonly path: string
  readonly password?: string
  readonly keyFile?: string
  readonly group?: string
  readonly createIfMissing: boolean
  /** Igual que cred.minLength: un secreto más corto redactaría texto normal. */
  readonly minLength: number
}

type FlowState =
  | { readonly tool: "cred_add"; readonly directory: string; readonly name?: string; readonly kind?: string }
  | { readonly tool: "cred_edit"; readonly directory: string; readonly name: string }
  | { readonly tool: "cred_remove"; readonly directory: string; readonly name: string }

export const CRED_KINDS = [
  { const: "generic", title: "Generic secret" },
  { const: "http-bearer", title: "HTTP bearer token" },
  { const: "http-basic", title: "HTTP basic (username + password)" },
  { const: "api-key", title: "API key in a header" },
  { const: "ssh", title: "SSH" },
  { const: "database", title: "Database" },
] as const
const KIND_VALUES: readonly string[] = CRED_KINDS.map((kind) => kind.const)

const NAME = { type: "string", description: "Credential name (as listed by cred_list)" }

/** Lo que publica `tools/list`. Los nombres en OpenCode quedan como `apex_cred_add`, etc. */
export const CRED_TOOLS = [
  {
    name: "cred_list",
    title: "List stored credentials",
    description:
      "List the credentials stored in this project's apex KDBX: names, kind, host and username only, never a secret.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "cred_add",
    title: "Add a credential (asks the user)",
    description:
      "Ask the user, with a form, for a new credential (secret, username, URL…) and store it in apex's KDBX. " +
      "Use it whenever a task needs a password, token or API key the user has not stored yet: never ask for a " +
      "secret in the chat. The secret goes from the form to the store and is never returned; you get only its " +
      "public metadata, and can then use it with apex_cred (action open).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Suggested name (e.g. github, prod-db). Asked in the form if omitted." },
        kind: { type: "string", enum: KIND_VALUES, description: "Suggested kind (the user can change it)" },
        username: { type: "string", description: "Suggested username, prefilled in the form" },
        url: { type: "string", description: "Where it is used (https://api.example.com, ssh://host:22), prefilled in the form" },
        header: { type: "string", description: "Header name for an API key (e.g. x-api-key), prefilled in the form" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "cred_edit",
    title: "Edit a credential (asks the user)",
    description:
      "Ask the user, with a form prefilled with the public fields, to change a stored credential (rename it, " +
      "replace the secret, fix the URL…). The secret is never shown to you nor returned.",
    inputSchema: { type: "object", properties: { name: NAME }, required: ["name"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "cred_remove",
    title: "Delete a credential (asks the user)",
    description: "Delete a stored credential after the user confirms it in a form.",
    inputSchema: { type: "object", properties: { name: NAME }, required: ["name"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
]

const TOOL_NAMES = new Set(CRED_TOOLS.map((tool) => tool.name))

export function isCredTool(name: string): boolean {
  return TOOL_NAMES.has(name)
}

export interface CredToolCall {
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly directory: string
  readonly target: CredTarget | undefined
  /** `ctx.mcpReq.requestState()`: ya verificado por el codec (undefined en la primera ronda). */
  readonly state: unknown
  readonly responses: Record<string, unknown> | undefined
}

export type CredToolResult = CallToolResult | InputRequiredResult

/**
 * Un juego de tools con su propio codec de `requestState` (clave aleatoria por proceso: el
 * mismo daemon sirve todas las rondas de un flujo; si se reinicia a mitad, la ronda
 * siguiente falla con -32602 y basta con repetir la llamada).
 */
export function createCredTools() {
  const codec = createRequestStateCodec<FlowState>({ key: randomBytes(32), ttlSeconds: 600 })
  const call = async (input: CredToolCall): Promise<CredToolResult> => {
    if (!input.target) return failure(NOT_CONFIGURED)
    const target = input.target
    const state = input.state as FlowState | undefined
    if (state && (state.tool !== input.tool || state.directory !== input.directory))
      return failure("This answer belongs to another credential form; call the tool again.")
    if (input.tool === "cred_list") return listCredentials(target)
    if (input.tool === "cred_add") return addCredential(input, target, state, codec.mint)
    if (input.tool === "cred_edit") return editCredential(input, target, state, codec.mint)
    return removeCredential(input, target, state, codec.mint)
  }
  return { tools: CRED_TOOLS, verify: codec.verify, call }
}

const NOT_CONFIGURED =
  "Credential forms need apex's KDBX store: set cred.kdbx.enabled=true (with its password or keyFile) in the " +
  "apex config and open this project in OpenCode with apex loaded; the plugin hands the daemon the KDBX path and key."

type Mint = (state: FlowState) => Promise<string>

async function listCredentials(target: CredTarget): Promise<CallToolResult> {
  const { publicMeta } = await kdbxModule()
  const credentials = await withKdbx(target, (kdbx) => kdbx.entries().map(publicMeta))
  const text =
    credentials.length === 0
      ? "No credentials stored."
      : credentials.map((meta) => `${meta.name} [${meta.kind}]${meta.host ? ` ${meta.host}` : ""}`).join("\n")
  return { content: [{ type: "text", text }], structuredContent: { credentials } }
}

async function addCredential(input: CredToolCall, target: CredTarget, state: FlowState | undefined, mint: Mint): Promise<CredToolResult> {
  const suggested = text(input.args.name)
  const kind = KIND_VALUES.includes(String(input.args.kind)) ? String(input.args.kind) : undefined
  if (!state) {
    if (suggested && (await withKdbx(target, (kdbx) => kdbx.get(suggested))))
      return failure(`A credential named "${suggested}" already exists: use cred_edit to change it.`)
    return askAdd(input.directory, target, { name: suggested, kind }, prefillFrom(input.args), mint)
  }
  if (state.tool !== "cred_add") return failure("Unexpected form state.")
  const stopped = stoppedBy(input.responses, "entry")
  if (stopped) return stopped
  const answer = acceptedContent(input.responses, "entry") ?? {}
  const name = state.name ?? text(answer.name)
  const secret = text(answer.secret)
  // Al repreguntar se conserva lo ya escrito, salvo el secreto.
  const again = (problem: string) => askAdd(input.directory, target, state, prefillFrom(answer), mint, problem)
  if (!name) return again("The name is required.")
  if (!secret || secret.length < target.minLength)
    return again(`The secret must have at least ${target.minLength} characters.`)
  const record: KdbxEntryRecord = {
    name,
    username: text(answer.username) ?? "",
    password: secret,
    url: text(answer.url) ?? "",
    notes: text(answer.notes) ?? "",
    fields: text(answer.header) ? { header: text(answer.header)! } : {},
    protectedFields: [],
    kind: KIND_VALUES.includes(String(answer.kind)) ? String(answer.kind) : (state.kind ?? "generic"),
  }
  const saved = await withKdbx(target, async (kdbx) => {
    if (kdbx.get(name)) return null
    kdbx.set(record)
    await kdbx.save()
    return kdbx.get(name)
  })
  if (!saved) return again(`A credential named "${name}" already exists; choose another name.`)
  return done("added", saved, `Credential "${name}" stored. The secret was not shown to you.`)
}

async function askAdd(
  directory: string,
  target: CredTarget,
  state: { name?: string; kind?: string },
  prefill: Prefill,
  mint: Mint,
  problem?: string,
): Promise<InputRequiredResult> {
  const properties: Record<string, unknown> = {
    ...(state.name
      ? {}
      : {
          name: {
            type: "string",
            title: "Name",
            description: "How you and the agent refer to it (github, prod-db…)",
            minLength: 1,
            ...withDefault(prefill.name),
          },
        }),
    kind: { type: "string", title: "Kind", oneOf: CRED_KINDS, default: prefill.kind ?? state.kind ?? "generic" },
    secret: {
      type: "string",
      title: "Secret",
      description: `Password, token or API key, at least ${target.minLength} characters. It is visible while you type.`,
      minLength: target.minLength,
    },
    ...publicFieldsSchema(prefill),
  }
  return inputRequired({
    inputRequests: {
      entry: inputRequired.elicit({
        message:
          (problem ? `${problem}\n\n` : "") +
          (state.name ? `New credential "${state.name}".` : "New credential.") +
          " The secret goes straight to your KDBX: the agent only gets its name, kind, host and username.",
        requestedSchema: {
          type: "object",
          properties: properties as never,
          required: state.name ? ["secret"] : ["name", "secret"],
        },
      }),
    },
    requestState: await mint({ tool: "cred_add", directory, ...(state.name ? { name: state.name } : {}), ...(state.kind ? { kind: state.kind } : {}) }),
  })
}

async function editCredential(input: CredToolCall, target: CredTarget, state: FlowState | undefined, mint: Mint): Promise<CredToolResult> {
  const name = state?.name ?? text(input.args.name)
  if (!name) return failure("name is required.")
  const current = await withKdbx(target, (kdbx) => kdbx.get(name))
  if (!current) return failure(`No credential named "${name}".`)
  const { inferKind } = await kdbxModule()
  if (!state) return askEdit(input.directory, target, current, prefillOf(current, inferKind), mint)
  if (state.tool !== "cred_edit") return failure("Unexpected form state.")
  const stopped = stoppedBy(input.responses, "entry")
  if (stopped) return stopped
  const answer = acceptedContent(input.responses, "entry") ?? {}
  const newName = text(answer.name) ?? name
  const secret = text(answer.secret)
  const again = (problem: string) => askEdit(input.directory, target, current, prefillFrom(answer), mint, problem)
  if (secret && secret.length < target.minLength)
    return again(`The secret must have at least ${target.minLength} characters (or leave it empty to keep it).`)
  const header = text(answer.header)
  const otherFields = Object.fromEntries(Object.entries(current.fields).filter(([key]) => key !== "header"))
  // Sin cambiar el tipo propuesto se conserva el guardado (vacío = inferido por la URL).
  const kind = String(answer.kind)
  const record: KdbxEntryRecord = {
    ...current,
    name: newName,
    username: text(answer.username) ?? "",
    password: secret ?? current.password,
    url: text(answer.url) ?? "",
    notes: text(answer.notes) ?? "",
    fields: header ? { ...otherFields, header } : otherFields,
    kind: KIND_VALUES.includes(kind) && kind !== editKind(current, inferKind) ? kind : current.kind,
  }
  const saved = await withKdbx(target, async (kdbx) => {
    if (newName !== name && kdbx.get(newName)) return null
    // Renombrar: el título es la clave, así que se borra la vieja y se crea la nueva.
    if (newName !== name) kdbx.remove(name)
    kdbx.set(record)
    await kdbx.save()
    return kdbx.get(newName)
  })
  if (!saved) return again(`A credential named "${newName}" already exists; choose another name.`)
  const renamed = newName !== name ? ` (renamed from "${name}")` : ""
  return done("updated", saved, `Credential "${newName}" updated${renamed}.${secret ? " The new secret was not shown to you." : ""}`)
}

async function askEdit(
  directory: string,
  target: CredTarget,
  current: KdbxEntryRecord,
  prefill: Prefill,
  mint: Mint,
  problem?: string,
): Promise<InputRequiredResult> {
  const properties = {
    name: { type: "string", title: "Name", default: prefill.name ?? current.name, minLength: 1 },
    kind: { type: "string", title: "Kind", oneOf: CRED_KINDS, default: prefill.kind ?? "generic" },
    secret: {
      type: "string",
      title: "New secret",
      description: `Leave it empty to keep the current one. At least ${target.minLength} characters; visible while you type.`,
    },
    ...publicFieldsSchema(prefill),
  }
  return inputRequired({
    inputRequests: {
      entry: inputRequired.elicit({
        message: (problem ? `${problem}\n\n` : "") + `Edit credential "${current.name}". The agent never sees the secret.`,
        requestedSchema: { type: "object", properties: properties as never, required: ["name"] },
      }),
    },
    requestState: await mint({ tool: "cred_edit", directory, name: current.name }),
  })
}

async function removeCredential(input: CredToolCall, target: CredTarget, state: FlowState | undefined, mint: Mint): Promise<CredToolResult> {
  const name = state?.name ?? text(input.args.name)
  if (!name) return failure("name is required.")
  const current = await withKdbx(target, (kdbx) => kdbx.get(name))
  if (!current) return failure(`No credential named "${name}".`)
  if (!state) {
    const meta = (await kdbxModule()).publicMeta(current)
    return inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({
          message: `Delete credential "${name}" (${meta.kind}${meta.host ? `, ${meta.host}` : ""})? It is removed from the KDBX file.`,
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: `Delete "${name}"`, default: false } },
            required: ["confirm"],
          },
        }),
      },
      requestState: await mint({ tool: "cred_remove", directory: input.directory, name }),
    })
  }
  const stopped = stoppedBy(input.responses, "confirm")
  if (stopped) return stopped
  if (acceptedContent(input.responses, "confirm")?.confirm !== true)
    return { content: [{ type: "text", text: `Kept "${name}": the user did not confirm.` }], structuredContent: { ok: false, kept: name } }
  const removed = await withKdbx(target, async (kdbx) => {
    if (!kdbx.remove(name)) return false
    await kdbx.save()
    return true
  })
  if (!removed) return failure(`No credential named "${name}".`)
  return { content: [{ type: "text", text: `Credential "${name}" deleted.` }], structuredContent: { ok: true, action: "removed", name } }
}

/** El tipo que el formulario de edición propone: el guardado o el inferido, si es de la lista. */
function editKind(current: KdbxEntryRecord, inferKind: (record: KdbxEntryRecord) => string): string {
  const kind = current.kind || inferKind(current)
  return KIND_VALUES.includes(kind) ? kind : "generic"
}

/** Valores no secretos con los que se rellena un formulario. Nunca lleva el secreto. */
interface Prefill {
  readonly name?: string
  readonly kind?: string
  readonly username?: string
  readonly url?: string
  readonly header?: string
  readonly notes?: string
}

/** De lo que llega sin validar: los argumentos del agente o la respuesta de una ronda anterior. */
function prefillFrom(values: Record<string, unknown>): Prefill {
  const kind = String(values.kind)
  return {
    name: text(values.name),
    kind: KIND_VALUES.includes(kind) ? kind : undefined,
    username: text(values.username),
    url: text(values.url),
    header: text(values.header),
    notes: text(values.notes),
  }
}

/** De lo guardado, para el primer formulario de edición. */
function prefillOf(current: KdbxEntryRecord, inferKind: (record: KdbxEntryRecord) => string): Prefill {
  return {
    name: current.name,
    kind: editKind(current, inferKind),
    username: current.username,
    url: current.url,
    header: current.fields.header,
    notes: current.notes,
  }
}

function withDefault(value: string | undefined) {
  return value ? { default: value } : {}
}

/** Campos públicos comunes a alta y edición. */
function publicFieldsSchema(prefill: Prefill) {
  return {
    username: { type: "string", title: "Username", description: "Optional", ...withDefault(prefill.username) },
    url: {
      type: "string",
      title: "URL",
      description: "Optional. Where it is used (https://api.example.com, ssh://host:22): lets the agent open a channel to it.",
      ...withDefault(prefill.url),
    },
    header: {
      type: "string",
      title: "Header name",
      description: "Only for API keys (default x-api-key)",
      ...withDefault(prefill.header),
    },
    notes: { type: "string", title: "Notes", description: "Optional", ...withDefault(prefill.notes) },
  }
}

/** El usuario canceló o rechazó el formulario: no es un error, no se guarda nada. */
function stoppedBy(responses: Record<string, unknown> | undefined, key: string): CallToolResult | null {
  const view = inputResponse(responses, key)
  if (view.kind !== "elicit" || view.action === "accept") return null
  return {
    content: [{ type: "text", text: `The user chose ${view.action}; nothing was changed.` }],
    structuredContent: { ok: false, cancelled: true },
  }
}

async function done(action: string, record: KdbxEntryRecord | undefined, message: string): Promise<CallToolResult> {
  const { publicMeta } = await kdbxModule()
  const credential = record ? publicMeta(record) : null
  return { content: [{ type: "text", text: message }], structuredContent: { ok: true, action, credential } }
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true }
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * kdbxweb y hash-wasm solo se cargan al primer uso: el daemon arranca con lo mínimo (cargar
 * más módulos al arrancar hacía más frecuente un cuelgue de Bun al cargar zod/v4/locales).
 */
const kdbxModule = () => import("../core/kdbx.js")

// Una operación cada vez por fichero: dos formularios a la vez no se pisan el guardado.
const queues = new Map<string, Promise<unknown>>()

async function withKdbx<T>(target: CredTarget, run: (kdbx: KdbxStore) => T | Promise<T>): Promise<T> {
  const previous = queues.get(target.path) ?? Promise.resolve()
  const next = previous.then(async () => {
    const { openKdbxStore } = await kdbxModule()
    const kdbx = await openKdbxStore({
      path: target.path,
      password: target.password,
      keyFile: target.keyFile,
      createIfMissing: target.createIfMissing,
      dbName: "apex-creds",
      group: target.group,
    })
    try {
      return await run(kdbx)
    } finally {
      kdbx.close()
    }
  })
  queues.set(target.path, next.catch(() => undefined))
  return next
}
