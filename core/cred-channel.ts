/**
 * Apex Cred — canales: usar una credencial contra su recurso SIN que el agente
 * vea el secreto.
 *
 * Regla que sostiene todo el módulo: el DESTINO lo fija la credencial, nunca el
 * agente. Si el agente pudiera elegir host/URL, bastaría con apuntar el canal a
 * un servidor suyo para recibir el `Authorization` o la contraseña. Por eso:
 *   - http: solo se llama al mismo origen (esquema+host+puerto) que la URL
 *     guardada; las redirecciones no se siguen.
 *   - ssh: host, puerto y usuario salen de la credencial.
 *
 * La contraseña de ssh viaja por SSH_ASKPASS (OpenSSH ≥ 8.4), no por argv ni
 * por `sshpass`: el script auxiliar no contiene el secreto, solo imprime una
 * variable de entorno del proceso hijo.
 */

import { spawn } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CredEntry } from "./cred.js"

export interface ChannelResult {
  ok: boolean
  output: unknown
  /** Cadenas derivadas del secreto que se inyectaron (p. ej. base64 de Basic): a redactar en la salida. */
  injected: string[]
}

const MAX_OUTPUT = 20000
const HTTP_KINDS = new Set(["http", "https", "http-bearer", "http-basic", "api-key"])

const limit = (text: string): string =>
  text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n...[truncated]` : text

const fail = (output: string): ChannelResult => ({ ok: false, output, injected: [] })

export function channelKind(entry: CredEntry, mode?: string): string {
  if (mode && mode !== "auto") return mode
  if (entry.kind && entry.kind !== "generic") return entry.kind
  const url = (entry.url ?? "").toLowerCase()
  if (url.startsWith("ssh://")) return "ssh"
  if (url.startsWith("http://") || url.startsWith("https://")) {
    if (entry.fields?.["token"]) return "http-bearer"
    if (entry.fields?.["apiKey"] || entry.fields?.["apikey"]) return "api-key"
    return entry.username ? "http-basic" : "http-bearer"
  }
  return entry.kind ?? "generic"
}

export function isSupportedChannel(kind: string): boolean {
  return kind === "ssh" || HTTP_KINDS.has(kind)
}

/** Ejemplo de uso (sin secretos) para devolver al agente al abrir el canal. */
export function channelUsage(kind: string): Record<string, unknown> {
  if (kind === "ssh") return { action: "exec", params: { command: "uname -a", timeoutMs: 30000 } }
  return {
    action: "request",
    params: { method: "GET", path: "/", headers: {}, body: null },
    note: "path/url must stay on the credential's own origin",
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export interface HttpTarget {
  url: URL
  error?: undefined
}

/**
 * Resuelve el destino de una petición contra el origen de la credencial.
 * Acepta `path` relativo o `url` absoluta; cualquier otro origen se rechaza.
 */
export function resolveHttpTarget(
  entry: CredEntry,
  params: Record<string, unknown>,
): { url: URL } | { error: string } {
  if (!entry.url) return { error: "credential has no URL: set one (/cred set <name> --url https://host) to bind the channel to a host" }
  let base: URL
  try {
    base = new URL(entry.url)
  } catch {
    return { error: "credential URL is not a valid URL" }
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    return { error: `credential URL scheme ${base.protocol} is not http(s)` }
  }
  base.username = ""
  base.password = ""
  const wanted = params.url ?? params.path
  let target: URL
  try {
    target = wanted === undefined || wanted === null || wanted === "" ? base : new URL(String(wanted), base)
  } catch {
    return { error: "invalid url/path" }
  }
  if (target.origin !== base.origin) {
    return { error: `refused: ${target.origin} is not the credential's origin (${base.origin}); the secret is only sent to its own host` }
  }
  if (target.username || target.password) return { error: "refused: userinfo in URL" }
  return { url: target }
}

/** Cabeceras de autenticación según el tipo. Devuelve también las cadenas inyectadas. */
export function authHeaders(
  kind: string,
  entry: CredEntry,
): { headers: Record<string, string>; injected: string[] } {
  const password = entry.password ?? entry.value ?? ""
  const username = entry.username ?? ""
  const token = entry.fields?.["token"] || password
  const apiKey = entry.fields?.["apiKey"] || entry.fields?.["apikey"] || password

  if (kind === "api-key") {
    const name = entry.fields?.["header"] || "x-api-key"
    return apiKey ? { headers: { [name]: apiKey }, injected: [apiKey] } : { headers: {}, injected: [] }
  }
  if (kind === "http-basic" || ((kind === "http" || kind === "https") && username && password && !entry.fields?.["token"])) {
    const b64 = Buffer.from(`${username}:${password}`).toString("base64")
    return { headers: { authorization: `Basic ${b64}` }, injected: [b64] }
  }
  if (token) return { headers: { authorization: `Bearer ${token}` }, injected: [token] }
  return { headers: {}, injected: [] }
}

async function httpRequest(kind: string, entry: CredEntry, params: Record<string, unknown>): Promise<ChannelResult> {
  const target = resolveHttpTarget(entry, params)
  if ("error" in target) return fail(target.error)

  const auth = authHeaders(kind, entry)
  if (auth.injected.length === 0) return fail("credential has no secret to authenticate with")

  const headers = new Headers()
  const requested = params.headers && typeof params.headers === "object" ? (params.headers as Record<string, unknown>) : {}
  for (const [k, v] of Object.entries(requested)) {
    try {
      headers.set(k, String(v))
    } catch {
      return fail(`invalid header: ${k}`)
    }
  }
  // La credencial manda: el agente no puede sustituir la cabecera de autenticación.
  for (const [k, v] of Object.entries(auth.headers)) headers.set(k, v)

  const method = String(params.method ?? "GET").toUpperCase()
  let body: string | undefined
  if (params.body !== undefined && params.body !== null && method !== "GET" && method !== "HEAD") {
    if (typeof params.body === "string") body = params.body
    else {
      body = JSON.stringify(params.body)
      if (!headers.has("content-type")) headers.set("content-type", "application/json")
    }
  }

  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 30000, 1000), 120000)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    // redirect manual: un 30x hacia otro host no debe llevarse la credencial.
    const resp = await fetch(target.url, { method, headers, body, redirect: "manual", signal: controller.signal })
    const text = await resp.text()
    const out: Record<string, unknown> = {
      status: resp.status,
      headers: Object.fromEntries(resp.headers.entries()),
      body: limit(text),
    }
    if (resp.status >= 300 && resp.status < 400) out.note = "redirect not followed (the credential stays on its own origin)"
    return { ok: resp.ok, output: out, injected: auth.injected }
  } catch (error) {
    return { ok: false, output: `http request failed: ${String((error as Error)?.message ?? error)}`, injected: auth.injected }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// SSH
// ---------------------------------------------------------------------------

export interface SshTarget {
  host: string
  port: string
  user: string
}

export function resolveSshTarget(entry: CredEntry): SshTarget | { error: string } {
  if (!entry.url) return { error: "credential has no URL: expected ssh://host[:port]" }
  const m = /^ssh:\/\/(?:([^:@/]*)(?::[^@/]*)?@)?(\[[0-9a-fA-F:]+\]|[^/:?#\s]+)(?::(\d{1,5}))?(?:[/?#].*)?$/.exec(entry.url.trim())
  if (!m) return { error: "credential URL is not a valid ssh:// URL" }
  const host = m[2]!.replace(/^\[|\]$/g, "")
  let user = entry.username || ""
  if (!user && m[1]) {
    try { user = decodeURIComponent(m[1]) } catch { user = m[1] }
  }
  const port = m[3] ?? "22"
  if (!user) return { error: "credential has no username" }
  // Nada que ssh pueda leer como opción, ni espacios.
  if (/^-/.test(host) || /^-/.test(user) || /[\s@]/.test(user) || /\s/.test(host)) return { error: "invalid ssh host/user" }
  if (Number(port) < 1 || Number(port) > 65535) return { error: "invalid ssh port" }
  return { host, port, user }
}

function run(
  cmd: string,
  args: string[],
  opts: { env: Record<string, string | undefined>; timeoutMs: number; stdin?: string },
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: opts.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], detached: true })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const cap = MAX_OUTPUT * 4
    child.stdout.on("data", (d) => { if (stdout.length < cap) stdout += String(d) })
    child.stderr.on("data", (d) => { if (stderr.length < cap) stderr += String(d) })
    const timer = setTimeout(() => {
      timedOut = true
      try { process.kill(-child.pid!, "SIGKILL") } catch { child.kill("SIGKILL") }
    }, opts.timeoutMs)
    child.on("error", (error) => { clearTimeout(timer); reject(error) })
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }) })
    child.stdin.on("error", () => {})
    if (opts.stdin !== undefined) child.stdin.write(opts.stdin)
    child.stdin.end()
  })
}

async function sshExec(entry: CredEntry, params: Record<string, unknown>): Promise<ChannelResult> {
  const target = resolveSshTarget(entry)
  if ("error" in target) return fail(target.error)
  const command = typeof params.command === "string" ? params.command : ""
  if (!command.trim()) return fail("missing params.command")
  const password = entry.password ?? entry.value ?? ""
  if (!password) return fail("credential has no password")
  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 30000, 1000), 600000)

  const dir = mkdtempSync(join(tmpdir(), "apex-askpass-"))
  const askpass = join(dir, "askpass.sh")
  try {
    writeFileSync(askpass, '#!/bin/sh\nprintf \'%s\\n\' "$APEX_CRED_ASKPASS_VALUE"\n', { mode: 0o700 })
    chmodSync(askpass, 0o700)
    const r = await run(
      "ssh",
      [
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "PreferredAuthentications=password,keyboard-interactive",
        "-o", "PubkeyAuthentication=no",
        "-o", "NumberOfPasswordPrompts=1",
        "-o", `ConnectTimeout=${Math.min(30, Math.ceil(timeoutMs / 1000))}`,
        "-p", target.port,
        "-l", target.user,
        "--",
        target.host,
        command,
      ],
      {
        env: {
          ...process.env,
          SSH_ASKPASS: askpass,
          SSH_ASKPASS_REQUIRE: "force",
          DISPLAY: process.env.DISPLAY ?? "apex:0",
          APEX_CRED_ASKPASS_VALUE: password,
        },
        timeoutMs,
        stdin: typeof params.stdin === "string" ? params.stdin : undefined,
      },
    )
    const out: Record<string, unknown> = { code: r.code, stdout: limit(r.stdout), stderr: limit(r.stderr) }
    if (r.timedOut) out.note = `timed out after ${timeoutMs}ms`
    return { ok: r.code === 0 && !r.timedOut, output: out, injected: [] }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return fail(code === "ENOENT" ? "ssh client not found on this machine" : `ssh failed: ${String((error as Error)?.message ?? error)}`)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

// ---------------------------------------------------------------------------

export async function runChannelAction(
  kind: string,
  entry: CredEntry,
  action: string,
  params: Record<string, unknown>,
): Promise<ChannelResult> {
  if (kind === "ssh") {
    if (action !== "exec") return fail(`ssh channel supports action "exec" (got "${action}")`)
    return sshExec(entry, params)
  }
  if (HTTP_KINDS.has(kind)) {
    if (action !== "request") return fail(`http channel supports action "request" (got "${action}")`)
    return httpRequest(kind, entry, params)
  }
  return fail(`no channel for kind "${kind}": supported kinds are ssh, http, http-bearer, http-basic, api-key`)
}
