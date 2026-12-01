/**
 * Apex Cred — comando `/cred` + herramienta `apex_cred` para el agente.
 *
 * Almacén local de credenciales:
 *  - Declaración explícita: `/cred set ...` (sin modelo, siempre disponible).
 *  - Aprendizaje opcional: `/cred learn ...` con modelo local (off por defecto).
 *  - Backing KDBX opcional: interoperable con KeePassXC/KeePass/apps externas.
 *  - Redacción: todo valor secreto se inyecta en el motor de redact vía
 *    `core/cred.ts#getActiveCredStore().patterns()`.
 *  - Acceso del agente sin conocer el secreto: herramienta `apex_cred` que
 *    abre canales temporales (handles) y spawnea herramientas efímeras.
 *
 * Seguridad:
 *  - `list/get/describe` nunca devuelven valores secretos.
 *  - Las herramientas de canal usan el secreto internamente; la salida se
 *    redacta antes de devolverla al agente.
 *  - El TUI no enmascara `/cred set nombre=valor`; usar `--from-env` o
 *    `--from-file` para no dejar el secreto en historial.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { existsSync, readFileSync, watch as fsWatch, type FSWatcher } from "node:fs"
import { homedir } from "node:os"
import { resolve as resolvePath } from "node:path"
import { spawn } from "node:child_process"
import { resolveKey } from "./core/crypto.js"
import {
  createCredStore,
  getActiveCredStore,
  publicEntry,
  secretValuesOf,
  setActiveCredStore,
  type CredEntry,
  type CredStore,
} from "./core/cred.js"
import { openKdbxStore, parseCredentialUri, inferKind, type KdbxStore } from "./core/kdbx.js"
import type { CredConfig } from "./core/config.js"

export type { CredConfig }

const STORAGE_KEY = "apex:cred"

export function createDefaultCredConfig(): CredConfig & { enabled: boolean } {
  return {
    enabled: true,
    minLength: 6,
    llm: {
      enabled: false,
      endpoint: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:3b",
      timeoutMs: 4000,
      allowRemote: false,
    },
    kdbx: {
      enabled: false,
      path: "~/.config/opencode/apex-creds.kdbx",
      password: "env:APEX_CRED_KDBX_PASSWORD",
      keyFile: "",
      createIfMissing: true,
      watch: true,
      group: "apex",
    },
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? p.replace(/^~/, homedir()) : p
}

function resolveSecretSpec(spec: string | undefined): string | undefined {
  const raw = (spec ?? "").trim()
  if (!raw) return undefined
  if (raw.startsWith("env:")) {
    const name = raw.slice(4).trim()
    return process.env[name]
  }
  if (raw.startsWith("file:")) {
    const p = expandHome(raw.slice(5).trim())
    try {
      return readFileSync(p, "utf8").trim()
    } catch {
      return undefined
    }
  }
  return raw
}

function redactKnownSecrets(text: string, store: CredStore): string {
  // Redacción defensiva de salida: reemplaza cualquier valor secreto conocido.
  let out = text
  for (const entry of store.entries()) {
    for (const secret of secretValuesOf(entry)) {
      if (!secret || secret.length < 2) continue
      out = out.split(secret).join(`[REDACTED:${entry.name}]`)
    }
  }
  return out
}

function notify(ctx: Plugin.Context, sessionID: string, text: string): Effect.Effect<void> {
  return ctx.session
    .synthetic({
      sessionID,
      text,
      description: "apex cred",
      delivery: "queue",
      resume: false,
    } as never)
    .pipe(Effect.asVoid, Effect.catch(() => Effect.void))
}

function parseFlags(rest: string): { positional: string[]; flags: Record<string, string | boolean> } {
  const tokens = rest.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? []
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.startsWith("--")) {
      const key = t.slice(2)
      const eq = key.indexOf("=")
      if (eq >= 0) {
        flags[key.slice(0, eq)] = key.slice(eq + 1).replace(/^['"]|['"]$/g, "")
        continue
      }
      const next = tokens[i + 1]
      if (next && !next.startsWith("--")) {
        flags[key] = next.replace(/^['"]|['"]$/g, "")
        i++
      } else {
        flags[key] = true
      }
    } else {
      positional.push(t.replace(/^['"]|['"]$/g, ""))
    }
  }
  return { positional, flags }
}

function parseSetArgs(rest: string):
  | { name: string; value?: string; fromEnv?: string; fromFile?: string; uri?: string; fields: Record<string, string>; secretFields: Record<string, string>; flags: Record<string, string | boolean> }
  | null {
  const { positional, flags } = parseFlags(rest)
  const first = positional[0]
  if (!first) return null

  let name = first
  let value: string | undefined
  const eq = first.indexOf("=")
  if (eq > 0) {
    name = first.slice(0, eq)
    value = first.slice(eq + 1)
    if (positional.length > 1 && !value) value = positional.slice(1).join(" ")
  } else if (positional.length > 1 && !String(flags["from-env"] ?? flags["from-file"] ?? "")) {
    // /cred set name <value-or-uri>
    value = positional.slice(1).join(" ")
  }

  const fields: Record<string, string> = {}
  const secretFields: Record<string, string> = {}
  for (const [k, v] of Object.entries(flags)) {
    if (k.startsWith("field.")) fields[k.slice(6)] = String(v)
    if (k.startsWith("secret.") || k.startsWith("secret-field.")) {
      const key = k.startsWith("secret-field.") ? k.slice(13) : k.slice(7)
      secretFields[key] = String(v)
    }
  }

  return {
    name,
    value,
    fromEnv: typeof flags["from-env"] === "string" ? flags["from-env"] : undefined,
    fromFile: typeof flags["from-file"] === "string" ? flags["from-file"] : undefined,
    uri: typeof flags["uri"] === "string" ? flags["uri"] : typeof flags["url-cred"] === "string" ? flags["url-cred"] : undefined,
    fields,
    secretFields,
    flags,
  }
}

function looksLikeUri(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/.+/.test(value)
}

function entryFromSet(
  name: string,
  value: string | undefined,
  opts: {
    uri?: string
    username?: string
    password?: string
    url?: string
    kind?: string
    notes?: string
    fields: Record<string, string>
    secretFields: Record<string, string>
  },
): CredEntry {
  let base: Partial<CredEntry> = {}
  const uri = opts.uri ?? (value && looksLikeUri(value) ? value : undefined)
  if (uri) base = parseCredentialUri(uri)

  const password = opts.password ?? (uri ? base.password : value)
  const username = opts.username ?? base.username
  const url = opts.url ?? base.url ?? (uri && !looksLikeUri(uri) ? undefined : uri)
  const kind = opts.kind ?? base.kind ?? inferKind({ url, password, username, fields: opts.fields, protectedFields: Object.keys(opts.secretFields) })

  const fields: Record<string, string> = { ...(opts.fields ?? {}) }
  const protectedFields = new Set<string>(Object.keys(opts.secretFields ?? {}))
  for (const [k, v] of Object.entries(opts.secretFields ?? {})) fields[k] = v

  return {
    name,
    value: password,
    password,
    username,
    url,
    notes: opts.notes,
    kind,
    fields,
    protectedFields: [...protectedFields],
  }
}

// ---------------------------------------------------------------------------
// LLM learn (opcional)
// ---------------------------------------------------------------------------

async function learnWithLocalModel(
  config: CredConfig["llm"],
  freeText: string,
): Promise<{ name: string; value: string } | null> {
  if (!config.enabled) return null
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(config.endpoint)
  if (!isLocal && !config.allowRemote) {
    console.warn(`[apex.cred] endpoint "${config.endpoint}" no local y allowRemote=false: se ignora /cred learn`)
    return null
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const response = await fetch(`${config.endpoint.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "Extrae de la frase del usuario un nombre corto (sin espacios) y el valor literal de una " +
              "credencial. Responde SOLO JSON: {\"name\":\"...\",\"value\":\"...\"}. Si no hay ninguna " +
              "credencial clara, responde {\"name\":null,\"value\":null}.",
          },
          { role: "user", content: freeText },
        ],
      }),
    })
    if (!response.ok) return null
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content
    if (!content) return null
    const parsed = JSON.parse(content) as { name?: string | null; value?: string | null }
    if (!parsed.name || !parsed.value) return null
    return { name: parsed.name, value: parsed.value }
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

// ---------------------------------------------------------------------------
// KDBX backing
// ---------------------------------------------------------------------------

async function openKdbxFromConfig(config: CredConfig["kdbx"]): Promise<KdbxStore | null> {
  if (!config.enabled) return null
  const path = expandHome(config.path)
  const password = resolveSecretSpec(config.password)
  const keyFile = config.keyFile ? expandHome(config.keyFile) : undefined
  if (!password && !keyFile) {
    console.warn("[apex.cred] KDBX habilitado pero sin password/keyFile resolubles; se usa almacén en memoria")
    return null
  }
  try {
    const store = await openKdbxStore({
      path,
      password,
      keyFile,
      createIfMissing: config.createIfMissing,
      dbName: "apex-creds",
      group: config.group,
    })
    console.info(`[apex.cred] KDBX cargado: ${path} (${store.entries().length} entradas)`)
    return store
  } catch (error) {
    console.warn(`[apex.cred] No se pudo abrir KDBX ${path}: ${String(error)}`)
    return null
  }
}

function credEntryFromKdbx(rec: ReturnType<KdbxStore["entries"]>[number]): CredEntry {
  return {
    name: rec.name,
    value: rec.password || undefined,
    username: rec.username || undefined,
    password: rec.password || undefined,
    url: rec.url || undefined,
    notes: rec.notes || undefined,
    kind: rec.kind || inferKind(rec),
    fields: { ...(rec.fields ?? {}) },
    protectedFields: [...(rec.protectedFields ?? [])],
  }
}

function syncKdbxToStore(kdbx: KdbxStore, store: CredStore): void {
  // Reemplazar entradas que vienen del KDBX: estrategia simple — recargar todo.
  // Conservamos el store como índice vivo; limpiamos entradas existentes y cargamos del KDBX.
  for (const name of store.list()) store.remove(name)
  for (const rec of kdbx.entries()) {
    const entry = credEntryFromKdbx(rec)
    const secrets = secretValuesOf(entry)
    if (secrets.length === 0) continue
    try {
      store.setEntry(entry)
    } catch {
      // entrada inválida/corta: ignorar pero no tumbar
    }
  }
}

async function persistEntryToKdbx(kdbx: KdbxStore, entry: CredEntry): Promise<void> {
  kdbx.set({
    name: entry.name,
    username: entry.username ?? "",
    password: entry.password ?? entry.value ?? "",
    url: entry.url ?? "",
    notes: entry.notes ?? "",
    fields: { ...(entry.fields ?? {}) },
    protectedFields: [...(entry.protectedFields ?? [])],
    kind: entry.kind ?? inferKind(entry),
  })
  await kdbx.save()
}

async function removeEntryFromKdbx(kdbx: KdbxStore, name: string): Promise<boolean> {
  const removed = kdbx.remove(name)
  if (removed) await kdbx.save()
  return removed
}

// ---------------------------------------------------------------------------
// Handles/canales temporales para el agente (sin exponer secretos)
// ---------------------------------------------------------------------------

interface CredHandle {
  id: string
  credentialName: string
  kind: string
  createdAt: number
  lastUsedAt: number
  uses: number
}

interface HandleExecResult {
  ok: boolean
  output: unknown
}

function makeHandleId(): string {
  return Math.random().toString(36).slice(2, 10)
}

async function runProcess(
  cmd: string,
  args: string[],
  opts: { env?: Record<string, string>; cwd?: string; timeoutMs?: number; stdin?: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolveP, rejectP) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => (stdout += String(d)))
    child.stderr.on("data", (d) => (stderr += String(d)))
    child.on("error", rejectP)
    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      rejectP(new Error(`timeout after ${opts.timeoutMs ?? 30000}ms`))
    }, opts.timeoutMs ?? 30000)
    if (opts.stdin !== undefined) child.stdin.write(opts.stdin)
    child.stdin.end()
    child.on("close", (code) => {
      clearTimeout(timer)
      resolveP({ code: code ?? -1, stdout, stderr })
    })
  })
}

function safeUrlForMeta(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return url.replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/, "://$1:***@")
  }
}

async function executeHandleAction(
  handle: CredHandle,
  entry: CredEntry,
  action: string,
  params: Record<string, unknown>,
  store: CredStore,
): Promise<HandleExecResult> {
  const kind = handle.kind || inferKind(entry)
  const password = entry.password ?? entry.value ?? ""
  const username = entry.username ?? ""

  if (action === "describe") {
    return { ok: true, output: publicEntry(entry) }
  }

  if (kind === "ssh" || action === "ssh.exec") {
    if (action !== "exec" && action !== "ssh.exec") {
      return { ok: false, output: `acción no soportada para ssh: ${action}. Usa exec.` }
    }
    const command = String(params.command ?? "")
    if (!command) return { ok: false, output: "falta params.command" }
    const u = entry.url ? new URL(entry.url) : null
    const host = u?.hostname ?? String(params.host ?? "")
    const port = u?.port || String(params.port ?? "22")
    const user = username || u?.username || String(params.user ?? "")
    if (!host || !user) return { ok: false, output: "credencial ssh incompleta: falta host/user" }

    // Usar sshpass -e para no exponer password en argv; si no está, error claro.
    const args = [
      "-e",
      "ssh",
      "-o", "StrictHostKeyChecking=accept-new",
      "-p", port,
      `${user}@${host}`,
      command,
    ]
    try {
      const r = await runProcess("sshpass", args, {
        env: { SSHPASS: password },
        timeoutMs: Number(params.timeoutMs ?? 30000),
      })
      return {
        ok: r.code === 0,
        output: {
          code: r.code,
          stdout: redactKnownSecrets(r.stdout, store),
          stderr: redactKnownSecrets(r.stderr, store),
        },
      }
    } catch (error) {
      return { ok: false, output: `ssh falló (${String(error)}). Requiere sshpass instalado.` }
    }
  }

  if (kind === "http" || kind === "http-bearer" || kind === "http-basic" || kind === "api-key" || action === "http.request") {
    if (action !== "request" && action !== "http.request") {
      return { ok: false, output: `acción no soportada para http: ${action}. Usa request.` }
    }
    const method = String(params.method ?? "GET").toUpperCase()
    const rawUrl = String(params.url ?? entry.url ?? "")
    if (!rawUrl) return { ok: false, output: "falta url" }
    const headers = new Headers()
    const inHeaders = (params.headers ?? {}) as Record<string, string>
    for (const [k, v] of Object.entries(inHeaders)) headers.set(k, String(v))

    // Inyectar credencial según kind/campos
    if (kind === "http-bearer" || entry.fields?.["token"] || entry.protectedFields?.includes("token")) {
      const token = entry.fields?.["token"] ?? password
      if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`)
    } else if (kind === "http-basic" || (username && password)) {
      if (!headers.has("authorization") && username) {
        headers.set("authorization", `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`)
      }
    } else if (kind === "api-key") {
      const headerName = String(entry.fields?.["header"] ?? params.header ?? "x-api-key")
      const key = entry.fields?.["apiKey"] ?? entry.fields?.["apikey"] ?? password
      if (key && !headers.has(headerName)) headers.set(headerName, key)
    }

    const body = params.body !== undefined ? (typeof params.body === "string" ? params.body : JSON.stringify(params.body)) : undefined
    if (body && !headers.has("content-type") && typeof params.body === "object") headers.set("content-type", "application/json")

    try {
      const resp = await fetch(rawUrl, { method, headers, body })
      const text = await resp.text()
      const limited = text.length > 20000 ? text.slice(0, 20000) + "\n...[truncado]" : text
      return {
        ok: resp.ok,
        output: {
          status: resp.status,
          ok: resp.ok,
          headers: Object.fromEntries(resp.headers.entries()),
          body: redactKnownSecrets(limited, store),
        },
      }
    } catch (error) {
      return { ok: false, output: `http request falló: ${String(error)}` }
    }
  }

  if (kind === "database") {
    return {
      ok: false,
      output:
        "canal database: no ejecuto queries directamente para evitar exponer URI/secreto. " +
        "Usa un cliente externo con la credencial desde KDBX/tu almacén, o abre un canal ssh+comando si aplica.",
    }
  }

  return { ok: false, output: `kind "${kind}" no tiene acción "${action}" soportada` }
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------

export function register(
  ctx: Plugin.Context,
  config: CredConfig & { enabled?: boolean },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!config.enabled) return

    const key = resolveKey("").key
    const store: CredStore = createCredStore({ key, minLength: config.minLength })
    let kdbx: KdbxStore | null = null
    let watcher: FSWatcher | null = null

    // Cargar backing store
    if (config.kdbx?.enabled) {
      kdbx = yield* Effect.promise(() => openKdbxFromConfig(config.kdbx))
      if (kdbx) {
        syncKdbxToStore(kdbx, store)
        // Migración suave: si KDBX está vacío y hay secretos en ctx.storage, importarlos.
        if (kdbx.entries().length === 0) {
          const persisted = yield* ctx.storage.get(STORAGE_KEY)
          if (persisted && typeof persisted === "object") {
            const legacy = createCredStore({ key, minLength: config.minLength })
            legacy.load(persisted as Record<string, string>)
            const toMigrate = legacy.entries()
            if (toMigrate.length > 0) {
              for (const entry of toMigrate) {
                try {
                  store.setEntry(entry)
                  yield* Effect.promise(() => persistEntryToKdbx(kdbx!, entry)).pipe(Effect.catch(() => Effect.void))
                } catch {}
              }
              console.info(`[apex.cred] migradas ${toMigrate.length} credencial(es) de ctx.storage a KDBX`)
            }
          }
        }
        if (config.kdbx.watch) {
          const kdbxPath = expandHome(config.kdbx.path)
          try {
            let timer: ReturnType<typeof setTimeout> | null = null
            watcher = fsWatch(kdbxPath, () => {
              if (timer) clearTimeout(timer)
              timer = setTimeout(() => {
                void (async () => {
                  try {
                    await kdbx?.reload()
                    if (kdbx) syncKdbxToStore(kdbx, store)
                    console.info("[apex.cred] KDBX recargado por cambio externo")
                  } catch (error) {
                    console.warn(`[apex.cred] recarga KDBX falló: ${String(error)}`)
                  }
                })()
              }, 250)
            })
          } catch (error) {
            console.warn(`[apex.cred] no se pudo vigilar KDBX: ${String(error)}`)
          }
        }
      }
    }

    // Fallback: ctx.storage cuando no hay KDBX
    if (!kdbx) {
      const persisted = yield* ctx.storage.get(STORAGE_KEY)
      if (persisted && typeof persisted === "object") {
        store.load(persisted as Record<string, string>)
      }
    }

    setActiveCredStore(store)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (watcher) try { watcher.close() } catch {}
        watcher = null
        if (getActiveCredStore() === store) setActiveCredStore(null)
        kdbx?.close()
        kdbx = null
      }),
    )

    const persist = (): Effect.Effect<void> =>
      kdbx
        ? Effect.void // KDBX se guarda por operación
        : ctx.storage.set(STORAGE_KEY, store.serialize())

    const pending = new Map<string, { name: string; value: string }>()
    const handles = new Map<string, CredHandle>()

    // ---------------------------------------------------------------------
    // /cred command
    // ---------------------------------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "cred",
        description:
          "Gestiona credenciales locales redactadas del contexto. " +
          "`/cred set <n>=<v>|--from-env VAR|--from-file RUTA|<uri>`, " +
          "`/cred get <n>`, `/cred list`, `/cred rm <n>`, " +
          "`/cred kdbx status|reload`, `/cred learn ...` (+confirm/discard con modelo local).",
        execute: (input) =>
          Effect.gen(function* () {
            const text = String(input.prompt.text ?? "").trim()
            const [sub, ...restParts] = text.split(/\s+/)
            const rest = text.slice(sub?.length ?? 0).trim()

            if (sub === "list") {
              const names = store.list()
              if (names.length === 0) {
                yield* notify(ctx, input.sessionID, "apex cred: no hay secretos guardados")
                return
              }
              const lines = names.map((n) => {
                const e = store.get(n)
                if (!e) return n
                const kind = e.kind ?? inferKind(e)
                const host = safeUrlForMeta(e.url)
                return `${n}${kind ? ` [${kind}]` : ""}${host ? ` ${host}` : ""}${e.username ? ` user=${e.username}` : ""}`
              })
              yield* notify(ctx, input.sessionID, `apex cred: ${names.length} entrada(s)\n${lines.join("\n")}`)
              return
            }

            if (sub === "get" || sub === "show" || sub === "describe") {
              const name = restParts[0]
              if (!name) { yield* notify(ctx, input.sessionID, "apex cred: uso: /cred get <nombre>"); return }
              const entry = store.get(name)
              if (!entry) { yield* notify(ctx, input.sessionID, `apex cred: "${name}" no existe`); return }
              yield* notify(ctx, input.sessionID, `apex cred: ${JSON.stringify(publicEntry(entry), null, 2)}`)
              return
            }

            if (sub === "rm" || sub === "remove" || sub === "del") {
              const name = restParts[0]
              if (!name) { yield* notify(ctx, input.sessionID, "apex cred: uso: /cred rm <nombre>"); return }
              const removed = store.remove(name)
              if (removed) {
                if (kdbx) yield* Effect.promise(() => removeEntryFromKdbx(kdbx!, name))
                else yield* persist()
              }
              yield* notify(ctx, input.sessionID, removed ? `apex cred: "${name}" eliminado` : `apex cred: "${name}" no existía`)
              return
            }

            if (sub === "set" || sub === "add") {
              const parsed = parseSetArgs(rest)
              if (!parsed) {
                yield* notify(ctx, input.sessionID, "apex cred: uso: /cred set <nombre>=<valor>|<uri> [--from-env VAR] [--from-file RUTA] [--username U] [--password P] [--url URL] [--kind K] [--secret.FIELD V]")
                return
              }

              let value = parsed.value
              if (parsed.fromEnv) value = process.env[parsed.fromEnv]
              if (parsed.fromFile) {
                try { value = readFileSync(expandHome(parsed.fromFile), "utf8").trim() }
                catch (error) { yield* notify(ctx, input.sessionID, `apex cred: no se pudo leer fichero (${String(error)})`); return }
              }

              const entry = entryFromSet(parsed.name, value, {
                uri: parsed.uri,
                username: typeof parsed.flags.username === "string" ? parsed.flags.username : undefined,
                password: typeof parsed.flags.password === "string" ? parsed.flags.password : undefined,
                url: typeof parsed.flags.url === "string" ? parsed.flags.url : undefined,
                kind: typeof parsed.flags.kind === "string" ? parsed.flags.kind : undefined,
                notes: typeof parsed.flags.notes === "string" ? parsed.flags.notes : undefined,
                fields: parsed.fields,
                secretFields: parsed.secretFields,
              })

              const secrets = secretValuesOf(entry)
              if (secrets.length === 0) {
                yield* notify(ctx, input.sessionID, `apex cred: "${parsed.name}" no tiene ningún valor secreto`)
                return
              }
              try {
                store.setEntry(entry)
              } catch (error) {
                yield* notify(ctx, input.sessionID, `apex cred: ${(error as Error).message}`)
                return
              }
              if (kdbx) {
                yield* Effect.promise(() => persistEntryToKdbx(kdbx!, entry)).pipe(
                  Effect.catch((e) => Effect.sync(() => console.warn(`[apex.cred] no se pudo guardar en KDBX: ${String(e)}`))),
                )
              } else {
                yield* persist()
              }
              yield* notify(ctx, input.sessionID, `apex cred: "${entry.name}" guardado (${entry.kind ?? inferKind(entry)}) y redactado desde ahora`)
              return
            }

            if (sub === "kdbx") {
              const action = restParts[0]
              if (action === "status") {
                if (!kdbx) { yield* notify(ctx, input.sessionID, "apex cred: KDBX no habilitado"); return }
                yield* notify(ctx, input.sessionID, `apex cred: KDBX activo en ${kdbx.path} (${kdbx.entries().length} entradas)`)
                return
              }
              if (action === "reload") {
                if (!kdbx) { yield* notify(ctx, input.sessionID, "apex cred: KDBX no habilitado"); return }
                yield* Effect.promise(() => kdbx!.reload()).pipe(
                  Effect.tap(() => Effect.sync(() => syncKdbxToStore(kdbx!, store))),
                  Effect.tap(() => notify(ctx, input.sessionID, `apex cred: KDBX recargado (${kdbx!.entries().length} entradas)`)),
                  Effect.catch((e) => notify(ctx, input.sessionID, `apex cred: recarga KDBX falló (${String(e)})`)),
                )
                return
              }
              if (action === "save") {
                if (!kdbx) { yield* notify(ctx, input.sessionID, "apex cred: KDBX no habilitado"); return }
                yield* Effect.promise(() => kdbx!.save()).pipe(
                  Effect.tap(() => notify(ctx, input.sessionID, `apex cred: KDBX guardado en ${kdbx!.path}`)),
                  Effect.catch((e) => notify(ctx, input.sessionID, `apex cred: guardado KDBX falló (${String(e)})`)),
                )
                return
              }
              yield* notify(ctx, input.sessionID, "apex cred: uso: /cred kdbx status|reload|save")
              return
            }

            if (sub === "learn") {
              if (!config.llm.enabled) {
                yield* notify(ctx, input.sessionID, "apex cred: /cred learn necesita cred.llm.enabled=true y modelo local. Usa /cred set.")
                return
              }
              const guess = yield* Effect.promise(() => learnWithLocalModel(config.llm, rest))
              if (!guess) { yield* notify(ctx, input.sessionID, "apex cred: no se identificó secreto. Usa /cred set."); return }
              pending.set(input.sessionID, guess)
              yield* notify(ctx, input.sessionID, `apex cred: detecté "${guess.name}" (${guess.value.length} caracteres). /cred confirm | /cred discard`)
              return
            }

            if (sub === "confirm") {
              const guess = pending.get(input.sessionID)
              if (!guess) { yield* notify(ctx, input.sessionID, "apex cred: no hay candidato pendiente"); return }
              pending.delete(input.sessionID)
              try { store.set(guess.name, guess.value) }
              catch (error) { yield* notify(ctx, input.sessionID, `apex cred: ${(error as Error).message}`); return }
              if (kdbx) {
                const entry = store.get(guess.name)
                if (entry) yield* Effect.promise(() => persistEntryToKdbx(kdbx!, entry)).pipe(Effect.catch(() => Effect.void))
              } else {
                yield* persist()
              }
              yield* notify(ctx, input.sessionID, `apex cred: "${guess.name}" guardado y redactado desde ahora`)
              return
            }

            if (sub === "discard") {
              const had = pending.delete(input.sessionID)
              yield* notify(ctx, input.sessionID, had ? "apex cred: candidato descartado" : "apex cred: no había nada pendiente")
              return
            }

            yield* notify(ctx, input.sessionID, "apex cred: subcomandos — set | get | list | rm | kdbx status|reload|save | learn | confirm | discard")
          }),
      })
    })

    // ---------------------------------------------------------------------
    // Herramienta del agente: apex_cred
    // ---------------------------------------------------------------------
    const dynamicTools = new Map<string, any>()

    const buildHandleTool = (handle: CredHandle) => ({
      name: `apex_cred_use_${handle.id}`,
      description:
        `Canal temporal para usar la credencial "${handle.credentialName}" (${handle.kind}) sin exponer el secreto. ` +
        `Acciones: describe, request (http/api), exec (ssh). Cierra con apex_cred action=close handle=${handle.id}.`,
      input: {
        type: "object",
        properties: {
          action: { type: "string", description: "describe | request | exec" },
          params: { type: "object", description: "Parámetros de la acción", additionalProperties: true },
        },
        required: ["action"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          output: {},
        },
        required: ["ok"],
        additionalProperties: true,
      },
      execute: (rawInput: unknown) =>
        Effect.promise(async () => {
          const input = (rawInput ?? {}) as { action: string; params?: Record<string, unknown> }
          const current = handles.get(handle.id)
          if (!current) return { output: { ok: false, output: "handle cerrado o inexistente" } }
          const entry = store.get(current.credentialName)
          if (!entry) return { output: { ok: false, output: "credencial no encontrada" } }
          current.lastUsedAt = Date.now()
          current.uses += 1
          const result = await executeHandleAction(current, entry, input.action, input.params ?? {}, store)
          // Redacción defensiva: nunca devolver secretos
          const safe = JSON.parse(JSON.stringify(result.output, (_k, v) => (typeof v === "string" ? redactKnownSecrets(v, store) : v)))
          return { output: { ok: result.ok, output: safe } }
        }),
    })

    yield* ctx.tool.transform((editor) => {
      // Herramienta principal
      editor.add({
        name: "apex_cred",
        description:
          "Accede a credenciales almacenadas en apex sin exponer secretos al agente. " +
          "Acciones: list, get (metadatos públicos), open (crea canal temporal y herramienta efímera), close, handles. " +
          "Los secretos nunca se devuelven; para usarlos, abre un canal y llama a la herramienta apex_cred_use_<handle>.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "get", "open", "close", "handles"] },
            name: { type: "string", description: "Nombre de credencial (get/open)" },
            handle: { type: "string", description: "Id de handle (close)" },
            mode: { type: "string", description: "Modo del canal: ssh|http|http-bearer|http-basic|api-key|auto" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: { type: "object", properties: { ok: { type: "boolean" }, result: {} }, required: ["ok"], additionalProperties: true },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const input = (rawInput ?? {}) as { action: string; name?: string; handle?: string; mode?: string }
            const action = input.action

            if (action === "list") {
              return {
                output: {
                  ok: true,
                  result: store.entries().map((e) => publicEntry(e)),
                },
              }
            }

            if (action === "get") {
              if (!input.name) return { output: { ok: false, result: "falta name" } }
              const entry = store.get(input.name)
              if (!entry) return { output: { ok: false, result: "credencial no encontrada" } }
              return { output: { ok: true, result: publicEntry(entry) } }
            }

            if (action === "handles") {
              return { output: { ok: true, result: [...handles.values()] } }
            }

            if (action === "close") {
              if (!input.handle) return { output: { ok: false, result: "falta handle" } }
              const existed = handles.delete(input.handle)
              dynamicTools.delete(input.handle)
              return { output: { ok: existed, result: existed ? "cerrado" : "handle no encontrado" } }
            }

            if (action === "open") {
              if (!input.name) return { output: { ok: false, result: "falta name" } }
              const entry = store.get(input.name)
              if (!entry) return { output: { ok: false, result: "credencial no encontrada" } }
              const kind = input.mode && input.mode !== "auto" ? input.mode : (entry.kind ?? inferKind(entry))
              const handle: CredHandle = {
                id: makeHandleId(),
                credentialName: entry.name,
                kind,
                createdAt: Date.now(),
                lastUsedAt: Date.now(),
                uses: 0,
              }
              handles.set(handle.id, handle)
              dynamicTools.set(handle.id, buildHandleTool(handle))
              return {
                output: {
                  ok: true,
                  result: {
                    handle: handle.id,
                    tool: `apex_cred_use_${handle.id}`,
                    credential: entry.name,
                    kind,
                    usage: kind === "ssh"
                      ? { action: "exec", params: { command: "ls -la" } }
                      : { action: "request", params: { method: "GET", url: safeUrlForMeta(entry.url) ?? "https://...", headers: {}, body: undefined } },
                    note: "La herramienta efímera usa el secreto internamente; no devuelve valores secretos.",
                  },
                },
              }
            }

            return { output: { ok: false, result: `acción desconocida: ${action}` } }
          }),
      })

      // Herramientas efímeras de handles activos
      for (const tool of dynamicTools.values()) editor.add(tool)
    })
  })
}
