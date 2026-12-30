/**
 * Apex Cred — herramientas `apex_cred_*` (semántica de credential-use, src/tools.ts).
 *
 * - list / add / edit / remove / show / reveal / proxy_open / proxy_list / proxy_close.
 * - El modelo nunca recibe un secreto: altas y cambios se escriben en un formulario que
 *   pinta la persona (CredUiPort.requestEntry); `show` va a la pantalla de la persona;
 *   `reveal` devuelve un marcador `[SECRET:…]` que construye apex, con revelación TOTAL.
 * - Aprobaciones de revelar, mostrar, borrar y escrituras de proxy: SOLO persona
 *   (CredUiPort.askApproval). Sin consejero de IA, sin concesión duradera.
 * - Editar la URL, el tipo, el nombre o el secreto, o borrar, revoca los proxies de la entrada
 *   (CredProxyPort.revoke).
 * - Los proxies se identifican por (ruta real del KDBX, uuid de la entrada, origen, directorio).
 *
 * Los puertos (UI y proxy) los implementan otros módulos; aquí se inyectan y, sin ellos, las
 * herramientas fallan con un mensaje claro (ver `UNWIRED_UI` / `UNWIRED_PROXY` en cred.ts).
 */

import { Effect } from "effect"
import { markerFor, secretValuesOf, type CredStore } from "./cred.js"
import type { CredFile } from "./cred-store.js"
import { inferKind, publicMeta, type KdbxEntryRecord } from "./kdbx.js"
import { realPathOf } from "./cred-store.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/cred-text.js"

const say = personSay(EN, ES)
/** The words of a question follow the person; the answers of the tools are for the model, in English. */
const inLanguage = <T>(deps: { readonly ui: CredUiPort }, sessionID: string, body: () => T): T => (deps.ui.speak ? deps.ui.speak(sessionID, body) : body())

// ---------------------------------------------------------------------------
// Puertos (los declara cada lado; la forma es estructural)
// ---------------------------------------------------------------------------

/**
 * "no-ui": nothing could be opened (no Desktop, TUI or mobile form). "no-tunnel": the mobile page needs an
 * HTTPS tunnel and none is up (approvals still work with the mobile form).
 */
export type CredNoReason = "no-ui" | "no-tunnel"

export type CredField = {
  key: string
  title: string
  secret: boolean
  value?: string
  required?: boolean
  minLength?: number
  oneOf?: string[]
  /** Edit: an empty phone or inline answer keeps `value`. The GUI and TUI do not use it. */
  keepWhenEmpty?: boolean
}

export interface CredUiPort {
  /** Runs `body`, which writes the question, in the language of whoever looks at that session (core/language.ts). */
  speak?: <T>(sessionID: string, body: () => T) => T
  /** Pide a la PERSONA que escriba o confirme valores. Nunca vuelven al modelo: solo al que llama. */
  requestEntry(input: {
    sessionID: string
    directory: string
    kind: "add" | "edit"
    name: string
    fields: CredField[]
    timeoutMs: number
  }): Promise<{ status: "submitted"; values: Record<string, string> } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>
  /** Muestra valores a la PERSONA (cred_show). */
  showValues(input: {
    sessionID: string
    directory: string
    items: { name: string; field: string; value: string }[]
    reason: string
    ttlMs: number
  }): Promise<{ status: "shown" } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>
  /** Decisión solo de la persona: revelar, borrar, escrituras de proxy. Sin consejero ni concesión duradera. */
  askApproval(input: {
    sessionID: string
    directory: string
    title: string
    description: string
    options: { id: string; label: string }[]
    writesCheckbox?: boolean
    timeoutMs: number
  }): Promise<{ status: "answered"; option: string; writes?: boolean } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>
}

export interface CredProxyPort {
  /** Un solo llamado entrega secreto y concesión fija (B3). Ninguna operación amplía una concesión. */
  open(input: {
    directory: string
    kdbxRealpath: string
    entryUuid: string
    name: string
    origin: string
    auth: { scheme: "bearer" | "basic" | "header"; header?: string; username?: string; secret: string }
    grant: { expiresAt?: number; uses?: number; writes: boolean }
  }): Promise<{ id: string; url: string; expiresAt?: number; usesLeft?: number }>
  /** Metadata only: NO url and NO prefix (only open() returns the base URL). */
  list(directory: string): Promise<{ id: string; name: string; origin: string; writes: boolean; expiresAt?: number; usesLeft?: number; requests?: number }[]>
  close(input: { directory: string; id?: string; name?: string }): Promise<{ closed: number }>
  /** Al cambiar o borrar una entrada: cierra todos sus proxies y concesiones, en cualquier directorio. */
  revoke(input: { kdbxRealpath: string; entryUuid: string }): Promise<{ closed: number }>
}

export interface CredToolDeps {
  readonly store: CredStore
  /** null: no hay KDBX configurado (cred.kdbx.enabled). */
  readonly file: CredFile | null
  readonly ui: CredUiPort
  readonly proxy: CredProxyPort
  readonly directory: string
  readonly minLength: number
  readonly approval: { minutes: number; uses: number }
  /** Plazos de las preguntas a la persona (por defecto: 30 min formulario, 5 min mostrar, 10 min aprobar). */
  readonly timeouts?: { entryMs?: number; showMs?: number; approvalMs?: number }
  /** Redactor de apex (core/cred.ts setCredRedactor). Antes de cada título, descripción o motivo que llega a la UI. */
  readonly redact?: (text: string) => string
}

export interface ToolSpec {
  readonly name: string
  readonly description: string
  readonly input: Record<string, unknown>
  readonly output: Record<string, unknown>
  readonly execute: (raw: unknown, context: { readonly sessionID: string }) => Effect.Effect<{ output: unknown }>
}

const KINDS = ["http-bearer", "http-basic", "api-key", "generic", "ssh", "database"] as const
const ENTRY_MS = 30 * 60_000
const SHOW_MS = 5 * 60_000
const APPROVAL_MS = 10 * 60_000

type Result = { ok: boolean; message: string } & Record<string, unknown>

const text = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function noFile(deps: CredToolDeps): Result | null {
  if (deps.file) return null
  return { ok: false, message: "No credential file is configured: set cred.kdbx.enabled and cred.kdbx.path." }
}

function failure(error: unknown): Result {
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, message: `apex cred: ${message}` }
}

/** Ejecuta una herramienta: nunca lanza (los errores van en `ok:false` sin repetir valores). */
function run(fn: () => Promise<Result>): Effect.Effect<{ output: unknown }> {
  return Effect.promise(async () => {
    try {
      return { output: await fn() }
    } catch (error) {
      return { output: failure(error) }
    }
  })
}

/** Lectura de una entrada por nombre (o nada). */
async function readNamed(deps: CredToolDeps, name: string): Promise<KdbxEntryRecord | undefined> {
  return deps.file!.read((kdbx) => kdbx.get(name))
}

function realOf(deps: CredToolDeps): string {
  return realPathOf(deps.file!.path)
}

/**
 * Lo que sale hacia la UI (el evento `cred.request` es público): el redactor de apex y, además, cada
 * literal del almacén. Un valor nunca viaja en un título, una descripción ni un motivo.
 */
function scrubForUi(deps: CredToolDeps, value: string): string {
  let out = deps.redact ? deps.redact(value) : value
  for (const entry of deps.store.entries()) {
    for (const secret of secretValuesOf(entry)) if (secret.length >= deps.minLength) out = out.split(secret).join("[redacted]")
  }
  return out
}

/**
 * Sin UI que conteste (`no-ui`) o sin túnel para la página del móvil (`no-tunnel`): nada se abrió. Se le dice
 * al modelo lo que la persona debe hacer; el mensaje nunca repite un valor.
 */
function noUi(reason: string | undefined, what: string): Result | null {
  if (reason === "no-tunnel") {
    return {
      ok: false,
      message: `The OpenCode mobile app needs an HTTPS tunnel for ${what}, and none is up (apex_tunnel), so it was not opened. The person can also open the Desktop app or the TUI.`,
      noUi: true,
      noTunnel: true,
    }
  }
  if (reason !== "no-ui") return null
  return {
    ok: false,
    message: `No Desktop or TUI is connected and the mobile app did not answer (modules.ui or cred.mobile is off), so ${what} was not opened. The person must open the Desktop app or the TUI, or the OpenCode mobile app, then ask again.`,
    noUi: true,
  }
}

function entryFieldsFor(input: {
  minLength: number
  askName: boolean
  secretOptional?: boolean
  values: Record<string, string | undefined>
  proposedSecret?: string
}): CredField[] {
  const v = input.values
  // Edit: the current values are prefilled, so an empty phone or inline answer means "unchanged".
  const keep = input.secretOptional ? { keepWhenEmpty: true } : {}
  return [
    ...(input.askName ? [{ key: "name", title: say("fieldName"), secret: false, value: v.name, required: true }] : []),
    { key: "kind", title: say("fieldKind"), secret: false, value: v.kind ?? "http-bearer", required: true, oneOf: [...KINDS] },
    {
      key: "secret",
      title: input.secretOptional
        ? say("fieldNewSecret", { n: input.minLength })
        : say("fieldSecret", { n: input.minLength }),
      secret: true,
      value: input.proposedSecret,
      required: !input.secretOptional,
      minLength: input.minLength,
    },
    { key: "url", title: say("fieldUrl"), secret: false, value: v.url, ...keep },
    { key: "username", title: say("fieldUser"), secret: false, value: v.username, ...keep },
    { key: "header", title: say("fieldHeader"), secret: false, value: v.header, ...keep },
    { key: "notes", title: say("fieldNotes"), secret: false, value: v.notes, ...keep },
  ]
}

function checkKind(kind: string | undefined): string | undefined {
  if (kind === undefined) return undefined
  if (!(KINDS as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`)
  return kind
}

function recordFrom(name: string, values: Record<string, string>, fallbackKind: string): KdbxEntryRecord {
  const kind = checkKind(values.kind) ?? fallbackKind
  const header = text(values.header)
  return {
    name,
    username: text(values.username) ?? "",
    password: values.secret ?? "",
    url: text(values.url) ?? "",
    notes: text(values.notes) ?? "",
    fields: header ? { header } : {},
    protectedFields: [],
    kind,
  }
}

/** Lo que la persona ve de una entrada en el formulario de edición (nunca el secreto). */
function shownValues(record: KdbxEntryRecord): Record<string, string | undefined> {
  return {
    name: record.name,
    kind: record.kind || inferKind(record),
    url: record.url,
    username: record.username,
    header: record.fields.header,
    notes: record.notes,
  }
}

function summary(record: KdbxEntryRecord): Record<string, unknown> {
  return publicMeta(record)
}

function changedNames(before: KdbxEntryRecord, after: KdbxEntryRecord): string[] {
  const changes: string[] = []
  if (before.name !== after.name) changes.push("name")
  if (before.kind !== after.kind) changes.push("kind")
  if (before.url !== after.url) changes.push("url")
  if (before.password !== after.password) changes.push("secret")
  return changes
}

// ---------------------------------------------------------------------------
// Herramientas
// ---------------------------------------------------------------------------

/** The deps of each directory's last credToolSpecs call: machines.cred.ask opens the same entry dialogs through them. */
const entryDepsByDirectory = new Map<string, CredToolDeps>()
/** Entry requests being opened or open, by directory and name: one per name. */
const openEntries = new Set<string>()

/** The tools of one apex cred store. Also remembers the deps of the directory (openEntryRequest). */
export function credToolSpecs(deps: CredToolDeps): ToolSpec[] {
  entryDepsByDirectory.set(deps.directory, deps)
  return buildToolSpecs(deps)
}

/** The open credential store of a directory (its tools are registered), or undefined: names and bindings only, never values. */
export function storeOfDirectory(directory: string): CredStore | undefined {
  const deps = entryDepsByDirectory.get(directory)
  return deps?.file ? deps.store : undefined
}

export type EntryOpenCode = "locked" | "exists" | "not-found" | "open-already"

/**
 * Opens the add or edit entry dialog through the tools' own code (apex_cred_add / apex_cred_edit) and answers with the
 * request ID as soon as the form request is on the event stream. The person's values are stored by the tool, exactly as
 * for the model's call; this answer never carries them. `open()` lists the open requests of the directory (cred-ui list).
 * `locked` also means that no form could open (no UI answered).
 */
export async function openEntryRequest(input: {
  directory: string
  sessionID: string
  mode: "add" | "edit"
  name?: string
  open: () => readonly { requestID: string; kind: string; name: string }[]
}): Promise<{ ok: true; requestID: string } | { ok: false; code: EntryOpenCode }> {
  const deps = entryDepsByDirectory.get(input.directory)
  if (!deps || !deps.file) return { ok: false, code: "locked" }
  const name = text(input.name)
  if (input.mode === "edit" && name === undefined) return { ok: false, code: "not-found" }
  if (name !== undefined) {
    const current = await readNamed(deps, name)
    if (input.mode === "add" && current) return { ok: false, code: "exists" }
    if (input.mode === "edit" && !current) return { ok: false, code: "not-found" }
  }
  const key = `${input.directory}\u0000${name ?? ""}`
  // Checked and taken in one synchronous step, so two calls for one name cannot both pass.
  if (openEntries.has(key) || input.open().some((item) => item.kind === "entry" && item.name === (name ?? ""))) return { ok: false, code: "open-already" }
  openEntries.add(key)
  let answerID!: (requestID: string | undefined) => void
  const requestID = new Promise<string | undefined>((resolve) => (answerID = resolve))
  const ui: CredUiPort = {
    ...deps.ui,
    requestEntry(request) {
      // The request is on the event stream as soon as requestEntry runs: the last open entry of that name is ours.
      const answer = deps.ui.requestEntry(request)
      answerID(input.open().filter((item) => item.kind === "entry" && item.name === request.name).at(-1)?.requestID)
      return answer
    },
  }
  const spec = buildToolSpecs({ ...deps, ui }).find((item) => item.name === (input.mode === "add" ? "apex_cred_add" : "apex_cred_edit"))!
  void Effect.runPromise(spec.execute({ name }, { sessionID: input.sessionID }))
    .catch(() => undefined)
    .finally(() => {
      openEntries.delete(key)
      answerID(undefined)
    })
  const id = await requestID
  return id === undefined ? { ok: false, code: "locked" } : { ok: true, requestID: id }
}

function buildToolSpecs(deps: CredToolDeps): ToolSpec[] {
  const entryMs = deps.timeouts?.entryMs ?? ENTRY_MS
  const showMs = deps.timeouts?.showMs ?? SHOW_MS
  const approvalMs = deps.timeouts?.approvalMs ?? APPROVAL_MS
  /**
   * URL de cada proxy abierto, por sesión y por id. El puerto solo la devuelve en open(); list() no la
   * trae, así que un proxy abierto en otra sesión aparece sin URL.
   */
  const openedUrls = new Map<string, Map<string, { name: string; uuid: string; url: string }>>()
  const sessionUrls = (sessionID: string) => {
    let urls = openedUrls.get(sessionID)
    if (!urls) openedUrls.set(sessionID, (urls = new Map()))
    return urls
  }
  const forgetWhere = (match: (id: string, value: { name: string; uuid: string }) => boolean) => {
    for (const urls of openedUrls.values()) for (const [id, value] of [...urls]) if (match(id, value)) urls.delete(id)
  }

  const list: ToolSpec = {
    name: "apex_cred_list",
    description: "List stored credentials: name, kind, host, username. Never a secret.",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (_raw, _ctx) =>
      run(async () => {
        const missing = noFile(deps)
        if (missing) return missing
        const credentials = await deps.file!.read((kdbx) => kdbx.entries().map(summary))
        return { ok: true, message: credentials.length > 0 ? JSON.stringify(credentials) : "No credentials stored.", credentials }
      }),
  }

  const add: ToolSpec = {
    name: "apex_cred_add",
    description:
      "Add a credential. The person types or checks it in a form (you never see the secret unless you pass `secret`, which is prefilled for them to check). Returns public metadata only.",
    input: {
      type: "object",
      properties: {
        name: { type: "string" },
        kind: { type: "string", enum: [...KINDS] },
        secret: { type: "string", description: "Only if you already have it" },
        username: { type: "string" },
        url: { type: "string" },
        header: { type: "string" },
        notes: { type: "string" },
      },
      additionalProperties: false,
    },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (raw, ctx) =>
      run(async () => {
        const missing = noFile(deps)
        if (missing) return missing
        const args = (raw ?? {}) as Record<string, unknown>
        const name = text(args.name)
        if (name && (await readNamed(deps, name))) return { ok: false, message: `A credential named "${name}" already exists: use apex_cred_edit.` }
        const proposed = text(args.secret)
        const asked = await deps.ui.requestEntry(
          inLanguage(deps, ctx.sessionID, () => ({
            sessionID: ctx.sessionID,
            directory: deps.directory,
            kind: "add",
            name: name ?? "",
            fields: entryFieldsFor({
              minLength: deps.minLength,
              askName: !name,
              values: { name, kind: text(args.kind), url: text(args.url), username: text(args.username), header: text(args.header), notes: text(args.notes) },
              proposedSecret: proposed,
            }),
            timeoutMs: entryMs,
          })),
        )
        if (asked.status !== "submitted") return noUi(asked.reason, "the form") ?? { ok: false, message: `Not added: ${asked.status}.`, cancelled: true }
        const values = asked.values
        const finalName = name ?? text(values.name)
        if (!finalName) return { ok: false, message: "The name is required." }
        if (!values.secret || values.secret.length < deps.minLength)
          return { ok: false, message: `The secret must be at least ${deps.minLength} characters.` }
        const record = recordFrom(finalName, values, checkKind(text(args.kind)) ?? "generic")
        const saved = await deps.file!.write((kdbx) => {
          if (kdbx.get(finalName)) return false
          kdbx.set(record)
          return true
        })
        if (!saved) return { ok: false, message: `A credential named "${finalName}" already exists.` }
        const stored = await readNamed(deps, finalName)
        return { ok: true, message: `Credential "${finalName}" stored.`, action: "added", credential: stored ? summary(stored) : { name: finalName } }
      }),
  }

  const edit: ToolSpec = {
    name: "apex_cred_edit",
    description:
      "Change a stored credential. The person gets the current public fields plus your proposals and submits the change; the stored secret is never shown to you.",
    input: {
      type: "object",
      properties: {
        name: { type: "string" },
        newName: { type: "string" },
        kind: { type: "string", enum: [...KINDS] },
        secret: { type: "string", description: "Only if you already have the new secret" },
        username: { type: "string" },
        url: { type: "string" },
        header: { type: "string" },
        notes: { type: "string" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (raw, ctx) =>
      run(async () => {
        const missing = noFile(deps)
        if (missing) return missing
        const args = (raw ?? {}) as Record<string, unknown>
        const name = text(args.name)
        if (!name) return { ok: false, message: "name is required." }
        const current = await readNamed(deps, name)
        if (!current) return { ok: false, message: `No credential named "${name}".` }
        const proposed = text(args.secret)
        const shown = shownValues(current)
        const proposal = { name: text(args.newName), kind: text(args.kind), url: text(args.url), username: text(args.username), header: text(args.header), notes: text(args.notes) }
        const asked = await deps.ui.requestEntry(
          inLanguage(deps, ctx.sessionID, () => ({
            sessionID: ctx.sessionID,
            directory: deps.directory,
            kind: "edit",
            name,
            fields: entryFieldsFor({
              minLength: deps.minLength,
              askName: true,
              secretOptional: true,
              values: { ...shown, ...Object.fromEntries(Object.entries(proposal).filter(([, v]) => v !== undefined)) },
              proposedSecret: proposed,
            }),
            timeoutMs: entryMs,
          })),
        )
        if (asked.status !== "submitted") return noUi(asked.reason, "the form") ?? { ok: false, message: `Not changed: ${asked.status}.`, cancelled: true }
        const values = asked.values
        const newName = text(values.name) ?? name
        const secret = text(values.secret)
        if (secret !== undefined && secret.length < deps.minLength) return { ok: false, message: `The secret must be at least ${deps.minLength} characters.` }
        const kind = checkKind(text(values.kind)) ?? current.kind
        const otherFields = Object.fromEntries(Object.entries(current.fields).filter(([k]) => k !== "header"))
        const header = text(values.header)
        // Con uuid, `set` actualiza la misma entrada: un renombrado no crea otra.
        const record: KdbxEntryRecord = {
          ...current,
          name: newName,
          kind,
          username: text(values.username) ?? "",
          password: secret ?? current.password,
          url: text(values.url) ?? "",
          notes: text(values.notes) ?? "",
          fields: header ? { ...otherFields, header } : otherFields,
        }
        const saved = await deps.file!.write((kdbx) => {
          if (newName !== name && kdbx.get(newName)) return false
          kdbx.set(record)
          return true
        })
        if (!saved) return { ok: false, message: `A credential named "${newName}" already exists.` }
        // M3: cualquier cambio de URL, tipo, nombre o secreto revoca sus proxies y concesiones.
        if (current.uuid && changedNames(current, record).length > 0) {
          await deps.proxy.revoke({ kdbxRealpath: realOf(deps), entryUuid: current.uuid })
          forgetWhere((_id, value) => value.uuid === current.uuid)
        }
        const stored = await readNamed(deps, newName)
        return { ok: true, message: `Credential "${newName}" updated.`, action: "updated", credential: stored ? summary(stored) : { name: newName } }
      }),
  }

  const remove: ToolSpec = {
    name: "apex_cred_remove",
    description: "Delete a stored credential after the person approves it. Closes its proxies.",
    input: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (raw, ctx) =>
      run(async () => {
        const missing = noFile(deps)
        if (missing) return missing
        const name = text((raw as { name?: unknown } | undefined)?.name)
        if (!name) return { ok: false, message: "name is required." }
        const current = await readNamed(deps, name)
        if (!current) return { ok: false, message: `No credential named "${name}".` }
        const answer = await deps.ui.askApproval(
          inLanguage(deps, ctx.sessionID, () => ({
            sessionID: ctx.sessionID,
            directory: deps.directory,
            title: scrubForUi(deps, say("deleteTitle", { name })),
            description: scrubForUi(deps, say("deleteHelp", { name, kind: current.kind || inferKind(current) })),
            // Deny/Keep first: the first option is the default in the GUI and TUI.
            options: [
              { id: "keep", label: say("keep") },
              { id: "delete", label: say("delete") },
            ],
            timeoutMs: approvalMs,
          })),
        )
        if (answer.status !== "answered") return noUi(answer.reason, "the confirmation") ?? { ok: false, message: `"${name}" kept.`, kept: name }
        if (answer.option !== "delete") return { ok: false, message: `"${name}" kept.`, kept: name }
        const removed = await deps.file!.write((kdbx) => kdbx.remove(name))
        if (current.uuid) {
          await deps.proxy.revoke({ kdbxRealpath: realOf(deps), entryUuid: current.uuid })
          forgetWhere((_id, value) => value.uuid === current.uuid)
        }
        return removed ? { ok: true, message: `Credential "${name}" deleted.`, action: "removed", name } : { ok: false, message: `No credential named "${name}".` }
      }),
  }

  const reveal: ToolSpec = {
    name: "apex_cred_reveal",
    description:
      "FULL DISCLOSURE: returns the secret's marker; the person approves each read and sees your reason. Restoring the marker in tool inputs hands the real value to that tool. Use only when a proxy cannot do the job.",
    input: {
      type: "object",
      properties: { name: { type: "string" }, reason: { type: "string" } },
      required: ["name", "reason"],
      additionalProperties: false,
    },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (raw, ctx) =>
      run(async () => {
        const missing = noFile(deps)
        if (missing) return missing
        const args = (raw ?? {}) as { name?: unknown; reason?: unknown }
        const name = text(args.name)
        const reason = text(args.reason)
        if (!name) return { ok: false, message: "name is required." }
        if (!reason) return { ok: false, message: "reason is required: tell the person what you need the secret for." }
        const current = await readNamed(deps, name)
        if (!current) return { ok: false, message: `No credential named "${name}".` }
        const answer = await deps.ui.askApproval(
          inLanguage(deps, ctx.sessionID, () => ({
            sessionID: ctx.sessionID,
            directory: deps.directory,
            title: scrubForUi(deps, `Reveal "${name}" to the agent`),
            description: scrubForUi(deps, say("revealHelp", { name, reason })),
            options: [
              { id: "deny", label: say("deny") },
              { id: "once", label: say("revealOnce") },
            ],
            timeoutMs: approvalMs,
          })),
        )
        if (answer.status !== "answered") return noUi(answer.reason, "the approval") ?? { ok: false, message: `The person did not approve revealing "${name}".`, denied: true }
        if (answer.option !== "once") return { ok: false, message: `The person did not approve revealing "${name}".`, denied: true }
        // Re-lectura: la entrada pudo cambiar mientras la persona decidía.
        const record = await readNamed(deps, name)
        if (!record || !record.password) return { ok: false, message: `No credential named "${name}" has a secret.` }
        // Un marcador, registrado sea cual sea la longitud. Sin redacción activa no hay marcador: no se devuelve nada.
        const marker = markerFor(name, record.password)
        if (!marker) return { ok: false, message: "apex redaction is off: reveal is refused, the value is not returned." }
        deps.store.register(record.password)
        return {
          ok: true,
          message: `Secret of "${name}" (approved for this use only): ${marker}. Restoring the marker in tool inputs gives the real value to that tool.`,
          marker,
        }
      }),
  }

  const show: ToolSpec = {
    name: "apex_cred_show",
    description:
      "Show stored secrets TO THE PERSON on screen (dialog or local page, 5 min). You never receive the values; you get counts and what was missing. Prefer it over apex_cred_reveal when the person wants to see a secret.",
    input: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "object", properties: { name: { type: "string" }, field: { type: "string" } }, required: ["name"] },
        },
        reason: { type: "string" },
      },
      required: ["items", "reason"],
      additionalProperties: false,
    },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (raw, ctx) =>
      run(async () => {
        const missing = noFile(deps)
        if (missing) return missing
        const args = (raw ?? {}) as { items?: Array<{ name?: unknown; field?: unknown }>; reason?: unknown }
        const reason = text(args.reason)
        if (!reason) return { ok: false, message: "reason is required: tell the person why they need to see the secrets." }
        const requested = (args.items ?? []).map((item) => ({ name: text(item.name) ?? "", field: text(item.field) }))
        const resolved = await deps.file!.read((kdbx) => {
          const items: { name: string; field: string; value: string }[] = []
          const missingNames: string[] = []
          for (const request of requested) {
            if (!request.name) continue
            const record = kdbx.get(request.name)
            if (!record) {
              missingNames.push(request.name)
              continue
            }
            if (request.field) {
              if (!record.protectedFields.includes(request.field) || !record.fields[request.field]) missingNames.push(request.name)
              else items.push({ name: request.name, field: request.field, value: record.fields[request.field]! })
            } else if (!record.password) missingNames.push(request.name)
            else items.push({ name: request.name, field: "password", value: record.password })
          }
          return { items, missing: [...new Set(missingNames)] }
        })
        if (resolved.items.length === 0) return { ok: false, message: `None of these can be shown: ${resolved.missing.join(", ")}.`, missing: resolved.missing }
        const outcome = await deps.ui.showValues({ sessionID: ctx.sessionID, directory: deps.directory, items: resolved.items, reason: scrubForUi(deps, reason), ttlMs: showMs })
        if (outcome.status !== "shown") return noUi(outcome.reason, "the secrets") ?? { ok: false, message: `Nothing was shown: ${outcome.status}.`, cancelled: true }
        const notFound = resolved.missing.length > 0 ? ` Not found: ${resolved.missing.join(", ")}.` : ""
        return {
          ok: true,
          message: `Shown ${resolved.items.length} secret(s) to the person.${notFound} They were not sent to you.`,
          count: resolved.items.length,
          ...(resolved.missing.length > 0 ? { missing: resolved.missing } : {}),
        }
      }),
  }

  const proxyOpen: ToolSpec = {
    name: "apex_cred_proxy_open",
    description:
      "Open a local proxy to a stored HTTP credential's service: the returned http://127.0.0.1 URL adds the authentication for you (you never see the secret). The person approves it for some minutes and/or requests; reads only unless they tick writes.",
    input: {
      type: "object",
      properties: { credential: { type: "string" }, writes: { type: "boolean" } },
      required: ["credential"],
      additionalProperties: false,
    },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (raw, ctx) =>
      run(async () => {
        const missing = noFile(deps)
        if (missing) return missing
        const args = (raw ?? {}) as { credential?: unknown; writes?: unknown }
        const name = text(args.credential)
        if (!name) return { ok: false, message: "credential is required." }
        const record = await readNamed(deps, name)
        if (!record) return { ok: false, message: `No credential named "${name}". Use apex_cred_list, or apex_cred_add.` }
        const unsupported = unsupportedProxy(record)
        if (unsupported) return { ok: false, message: unsupported }
        if (!record.uuid) return { ok: false, message: `"${name}" has no stable id in the file: edit it once to give it one.` }
        const writes = args.writes === true
        const origin = new URL(record.url).origin
        const usesLimit = deps.approval.uses > 0 ? deps.approval.uses : 20
        const answer = await deps.ui.askApproval(
          inLanguage(deps, ctx.sessionID, () => ({
            sessionID: ctx.sessionID,
            directory: deps.directory,
            title: scrubForUi(deps, say("useTitle", { name })),
            description: scrubForUi(
              deps,
              say("useHelp", { origin, name, access: say(writes ? "readsWrites" : "readsOnly"), minutes: deps.approval.minutes, uses: usesLimit }),
            ),
            options: [
              { id: "deny", label: say("deny") },
              { id: "once", label: say("allowOnce") },
              { id: "time", label: say("allowTime", { minutes: deps.approval.minutes }) },
              { id: "uses", label: say("allowUses", { uses: usesLimit }) },
              { id: "both", label: say("allowBoth") },
            ],
            writesCheckbox: true,
            timeoutMs: approvalMs,
          })),
        )
        if (answer.status !== "answered") return noUi(answer.reason, "the approval") ?? { ok: false, message: `The person did not allow "${name}".`, denied: true }
        if (answer.option === "deny") return { ok: false, message: `The person did not allow "${name}".`, denied: true }
        const grantWrites = writes && answer.writes === true
        const now = Date.now()
        const grant: { expiresAt?: number; uses?: number; writes: boolean } = { writes: grantWrites }
        if (answer.option === "once") grant.uses = 1
        if (answer.option === "time" || answer.option === "both") grant.expiresAt = now + deps.approval.minutes * 60_000
        if (answer.option === "uses" || answer.option === "both") grant.uses = deps.approval.uses > 0 ? deps.approval.uses : 20
        const auth = authOf(record)
        const proxy = await deps.proxy.open({
          directory: deps.directory,
          kdbxRealpath: realOf(deps),
          entryUuid: record.uuid,
          name,
          origin,
          auth,
          grant,
        })
        // El puerto solo da la base (origen); el plugin añade la ruta de la URL de la credencial.
        const basePath = new URL(record.url).pathname.replace(/\/$/, "")
        const url = `${proxy.url.replace(/\/$/, "")}${basePath}`
        sessionUrls(ctx.sessionID).set(proxy.id, { name, uuid: record.uuid, url })
        return {
          ok: true,
          message:
            `Proxy ready: use ${url} as the base URL and append the endpoint path (${auth.scheme} added for you; do not send your own Authorization). ` +
            `${grantWrites ? "Writes allowed." : "Read-only: POST, PUT, PATCH and DELETE are refused."} Close it with apex_cred_proxy_close when done.`,
          proxy: { id: proxy.id, url, expiresAt: proxy.expiresAt, usesLeft: proxy.usesLeft },
          writes: grantWrites,
        }
      }),
  }

  const proxyList: ToolSpec = {
    name: "apex_cred_proxy_list",
    description: "List this directory's open proxies (URL, target, approval left).",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (_raw, ctx) =>
      run(async () => {
        const listed = await deps.proxy.list(deps.directory)
        const mine = sessionUrls(ctx.sessionID)
        // URL solo para los proxies de esta sesión; los de otra sesión salen sin ella.
        const proxies = listed.map((proxy) => {
          const url = mine.get(proxy.id)?.url
          return url ? { ...proxy, url } : { ...proxy, urlNote: "opened in another session: its URL is not shown here" }
        })
        return { ok: true, message: proxies.length > 0 ? `${proxies.length} open proxy(ies).` : "No open proxies.", proxies }
      }),
  }

  const proxyClose: ToolSpec = {
    name: "apex_cred_proxy_close",
    description: "Close a proxy by credential name or proxy id.",
    input: {
      type: "object",
      properties: { credential: { type: "string", description: "Credential name or proxy id" } },
      required: ["credential"],
      additionalProperties: false,
    },
    output: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } }, required: ["ok", "message"] },
    execute: (raw) =>
      run(async () => {
        const target = text((raw as { credential?: unknown } | undefined)?.credential)
        if (!target) return { ok: false, message: "credential is required." }
        const closed = await deps.proxy.close({ directory: deps.directory, id: target, name: target })
        forgetWhere((id, value) => id === target || value.name === target)
        return { ok: closed.closed > 0, message: closed.closed > 0 ? `Closed ${closed.closed} proxy(ies) for "${target}".` : `No open proxy for "${target}".`, closed: closed.closed }
      }),
  }

  return [list, add, edit, remove, reveal, show, proxyOpen, proxyList, proxyClose]
}

/** Por qué una entrada no puede tener proxy (o undefined si sí). */
export function unsupportedProxy(record: KdbxEntryRecord): string | undefined {
  if (!record.url) return `"${record.name}" has no URL: set one with apex_cred_edit (proxies need it).`
  try {
    const protocol = new URL(record.url).protocol
    if (protocol !== "https:" && protocol !== "http:") return `"${record.name}": proxies only reach http(s) URLs.`
  } catch {
    return `"${record.name}": its URL is not valid.`
  }
  const kind = record.kind || inferKind(record)
  if (kind === "ssh" || kind === "database") return `"${record.name}" is a ${kind} credential: proxies only serve HTTP kinds.`
  return undefined
}

/** Cómo el proxy añade la autenticación: el secreto nunca vuelve al modelo. */
export function authOf(record: KdbxEntryRecord): { scheme: "bearer" | "basic" | "header"; header?: string; username?: string; secret: string } {
  const kind = record.kind || inferKind(record)
  if (kind === "http-basic") return { scheme: "basic", username: record.username, secret: record.password }
  if (kind === "api-key") return { scheme: "header", header: record.fields.header || "x-api-key", secret: record.password }
  return { scheme: "bearer", secret: record.password }
}
