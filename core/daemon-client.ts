/**
 * Lado plugin del daemon de apex: lo encuentra, lo lanza si hace falta y le habla por
 * su API de control (127.0.0.1 + token de daemon.json, 0600).
 *
 * Se lanza desacoplado con el binario que ejecuta este plugin: dentro de OpenCode es su
 * propio ejecutable, que con `BUN_BE_BUN=1` se comporta como bun (todas las plataformas).
 * Así sobrevive a que OpenCode descargue el plugin o se reinicie.
 */

import { spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { daemonPaths, type DaemonInfo, type DaemonPaths, type ServerTarget } from "../daemon/shared.js"
import type { ServerEndpoint } from "./server-endpoint.js"

export const DAEMON_SCRIPT = fileURLToPath(new URL("../daemon/main.ts", import.meta.url))

export class DaemonError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

/** a > b en semver simple (x.y.z[-pre.N]); una pre-release va antes de su versión final; lo demás cuenta como igual. */
export function newerVersion(a: string, b: string): boolean {
  const parse = (v: string) => {
    const [core = "", ...pre] = v.split("-")
    return { nums: core.split(".").slice(0, 3).map((n) => Number(n)), pre: pre.join("-") }
  }
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < 3; i++) {
    const l = x.nums[i] ?? 0
    const r = y.nums[i] ?? 0
    if (!Number.isFinite(l) || !Number.isFinite(r)) return false
    if (l !== r) return l > r
  }
  if (x.pre === y.pre) return false
  if (x.pre === "") return true
  if (y.pre === "") return false
  // beta.2 > beta.1 > alpha.9: dotted parts, numbers as numbers
  const px = x.pre.split("."), py = y.pre.split(".")
  for (let i = 0; i < Math.max(px.length, py.length); i++) {
    const l = px[i], r = py[i]
    if (l === r) continue
    if (l === undefined) return false
    if (r === undefined) return true
    const [ln, rn] = [Number(l), Number(r)]
    if (Number.isFinite(ln) && Number.isFinite(rn)) return ln > rn
    return l > r
  }
  return false
}

/** Cómo lanzar el daemon: el ejecutable actual en modo bun. */
export function daemonCommand(version: string, execPath = process.execPath, script = DAEMON_SCRIPT, home?: string) {
  const env: Record<string, string> = { BUN_BE_BUN: "1", APEX_DAEMON_VERSION: version }
  if (home) env.APEX_DAEMON_HOME = home
  return { command: execPath, args: [script], env }
}

function readInfo(paths: DaemonPaths): DaemonInfo | null {
  try {
    return JSON.parse(readFileSync(paths.info, "utf8")) as DaemonInfo
  } catch {
    return null
  }
}

async function call<T>(info: DaemonInfo, method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    data = { error: text }
  }
  if (!response.ok) throw new DaemonError((data as { error?: string }).error || `daemon HTTP ${response.status} on ${method} ${path}`, response.status)
  return data as T
}

async function healthy(info: DaemonInfo | null): Promise<{ version: string } | null> {
  if (!info) return null
  try {
    return await call<{ version: string }>(info, "GET", "/v1/health", undefined, 1500)
  } catch {
    return null
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface DaemonClient {
  readonly info: DaemonInfo
  /** `timeoutMs`: how long to wait for the reply (default 10 s); a call start is slower. */
  readonly request: <T = Record<string, unknown>>(method: string, path: string, body?: unknown, timeoutMs?: number) => Promise<T>
}

export interface EnsureOptions {
  readonly version: string
  /** false: solo si ya corre (no lanzar). */
  readonly spawn: boolean
  readonly paths?: DaemonPaths
  /** Script del daemon (tests); por defecto daemon/main.ts. */
  readonly script?: string
  /** Cuánto esperar a que arranque, en ms (por defecto 10 s). */
  readonly startTimeoutMs?: number
}

/**
 * Whether the daemon holds a voice call, asked so that one of any older version says it and loses nothing: `vocab` with no words answers yes only
 * during a call and changes nothing; then `state`, which would take the call's requests from the window that follows it, can only show one whose page has
 * not started yet.
 */
async function inCall(info: DaemonInfo): Promise<boolean> {
  const ask = <T>(action: string): Promise<T | undefined> => call<T>(info, "POST", `/workbench/voice/call/${action}`, { workbench: true }, 3_000).catch(() => undefined)
  if ((await ask<{ ok?: boolean }>("vocab"))?.ok === true) return true
  const state = await ask<{ snapshot?: { phase?: string } | null }>("state")
  return typeof state?.snapshot?.phase === "string" && state.snapshot.phase !== "ended"
}

/** An older daemon that holds a call, maybe of another OpenCode: a newer plugin leaves it alone until the call ends (see `ensureDaemon`). */
export async function daemonHeldByCall(version: string, paths: DaemonPaths = daemonPaths()): Promise<boolean> {
  const info = readInfo(paths)
  const health = await healthy(info)
  return !!info && !!health && newerVersion(version, health.version) && (await inCall(info))
}

/** El daemon vivo, lanzándolo (o sustituyéndolo por uno más nuevo) si hace falta. */
export async function ensureDaemon(options: EnsureOptions): Promise<DaemonClient | null> {
  const paths = options.paths ?? daemonPaths()
  let info = readInfo(paths)
  let health = await healthy(info)
  // Plugin actualizado: el daemon viejo se cierra y arranca el nuevo, pero solo cuando esta llamada puede arrancarlo
  // (spawn). Sin spawn (una lectura de estado), el daemon que corre sigue vivo: se devuelve su cliente.
  // Una llamada de voz en curso se cortaría: mientras dura, sirve el daemon viejo; lo sustituye la primera llamada a esta función tras colgar.
  if (health && info && options.spawn && newerVersion(options.version, health.version) && !(await inCall(info))) {
    await call(info, "POST", "/v1/shutdown", {}).catch(() => undefined)
    for (let i = 0; i < 50 && (await healthy(info)); i++) await sleep(100)
    health = null
  }
  if (health && info) return client(info)
  if (!options.spawn) return null

  mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  const { command, args, env } = daemonCommand(options.version, process.execPath, options.script ?? DAEMON_SCRIPT, paths.home)
  const fd = openSync(paths.log, "a", 0o600)
  let pid: number | undefined
  try {
    const child = spawn(command, args, {
      cwd: paths.home,
      env: { ...process.env, ...env },
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    })
    child.on("error", () => {})
    child.unref()
    pid = child.pid
  } finally {
    closeSync(fd)
  }
  const deadline = Date.now() + (options.startTimeoutMs ?? 10_000)
  while (Date.now() < deadline) {
    await sleep(100)
    info = readInfo(paths)
    if (info && (await healthy(info))) return client(info)
  }
  // No arrancó: Bun a veces se cuelga cargando módulos (zod/v4/locales del SDK MCP) al ~100 %
  // de CPU y sin tomar el lock. Se mata, o cada reintento dejaría otro huérfano.
  if (pid) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // ya había salido
    }
  }
  throw new DaemonError(`apex daemon did not start; see ${paths.log}`)
}

function client(info: DaemonInfo): DaemonClient {
  return { info, request: (method, path, body, timeoutMs) => call(info, method, path, body, timeoutMs) }
}

/** ¿Hay algo que mantener? (sin registro no se lanza nada al cargar el plugin). Callbacks cuentan: su listener vive en el daemon. */
export function hasRegistryEntries(paths: DaemonPaths = daemonPaths()): boolean {
  const registered = (() => {
    if (!existsSync(paths.registry)) return false
    try {
      const registry = JSON.parse(readFileSync(paths.registry, "utf8")) as Record<string, unknown[] | undefined>
      return ["tunnels", "webhooks", "panels"].some((key) => (registry[key]?.length ?? 0) > 0)
    } catch {
      return false
    }
  })()
  if (registered) return true
  const callbacksIndex = join(paths.home, "callbacks", "index.json")
  if (!existsSync(callbacksIndex)) return false
  try {
    const index = JSON.parse(readFileSync(callbacksIndex, "utf8")) as { callbacks?: unknown[] }
    return (index.callbacks?.length ?? 0) > 0
  } catch {
    return false
  }
}

/** Cómo llega el daemon al servidor de este proyecto, desde lo que ya resuelve events. */
export function serverTarget(endpoint: ServerEndpoint, env: NodeJS.ProcessEnv = process.env): ServerTarget | null {
  if (!endpoint.baseUrl) return null
  const source = endpoint.auth.password
  let password: ServerTarget["password"] = null
  if (source?.kind === "file" && source.file) password = { kind: "file", file: source.file, field: source.field ?? "password" }
  else if (source?.kind === "env" && source.env && env[source.env]) password = { kind: "value", value: env[source.env]! }
  return { baseUrl: endpoint.baseUrl, password, updatedAt: Date.now() }
}
