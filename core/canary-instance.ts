/**
 * Isolated instance driver for the canary (METRICS.md §10, F4). One `opencode serve` per task × model,
 * on a free localhost port, with its own XDG data, state and cache dirs, so it never touches the live
 * server's database, service file or ledger. Each run: a fresh build session on a fresh workdir, the
 * task prompt, wait for idle, then the done-when command in that workdir.
 *
 * Process spawn, HTTP, shell exec, clocks and temp dirs are injected (`DriverDeps`). `nodeDeps()` is
 * the real wiring; tests pass fakes and never spawn. Checked in the opencode v2.4.5 binary: the
 * `serve --hostname --port` flags, basic auth as user `opencode` with OPENCODE_SERVER_PASSWORD, and
 * GET /api/info. The session routes follow the brief; they are not checked against a live server.
 */

import { execFile, spawn as nodeSpawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import type { CanaryFactory, CanaryInstance, CanaryResult, CanaryTask } from "./canary.js"
import { sumTokens } from "./metrics-ledger.js"
import { parseModel } from "./model-tiers.js"

const USERNAME = "opencode"

export interface ChildHandle {
  kill(signal?: "SIGTERM" | "SIGKILL"): boolean
  /** null while running; otherwise the exit code (-1 if it never started or died by signal). */
  exitCode(): number | null
}

export interface HttpResponse {
  status: number
  json(): Promise<unknown>
}

export interface DriverDeps {
  spawn(command: string, args: readonly string[], options: { env: Record<string, string>; cwd?: string }): ChildHandle
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<HttpResponse>
  /** Runs a shell command in `cwd`; `code` is its exit status (1 on timeout). */
  exec(command: string, cwd: string, timeoutMs: number): Promise<{ code: number }>
  freePort(): Promise<number>
  makeDir(prefix: string): string
  removeDir(dir: string): void
  sleep(ms: number): Promise<void>
  now(): number
  /** Parent environment; passed on to the instance except for the variables listed in `instanceEnvOf`. */
  env: Record<string, string | undefined>
  password(): string
  /** Text of a file, or undefined if it is missing. */
  readFile(path: string): string | undefined
  /** Writes a file (parent dirs created) with the given permission bits. */
  writeFile(path: string, content: string, mode: number): void
}

/** The live server's footprint: ports it may listen on and dirs it uses. A new instance must not overlap. */
export interface LiveServer {
  ports: readonly number[]
  dirs: readonly string[]
}

export interface DriverOptions {
  /** OpenCode binary. */
  binary: string
  live: LiveServer
  readyTimeoutMs: number
  /** Budget for one task run, from session creation to idle. */
  runTimeoutMs: number
  pollMs: number
  doneWhenTimeoutMs: number
}

/** Ports and dirs of the live server, from the parent environment and the XDG defaults. */
export function liveServerOf(env: Record<string, string | undefined>, home: string = homedir()): LiveServer {
  const ports = [env.OPENCODE_SERVER_PORT, env.OPENCODE_PORT, "4096"].flatMap((value) => (value && /^\d+$/.test(value) ? [Number(value)] : []))
  const base = (key: string, fallback: string) => env[key] || join(home, fallback)
  const dirs = [
    join(base("XDG_DATA_HOME", ".local/share"), "opencode"),
    join(base("XDG_STATE_HOME", ".local/state"), "opencode"),
    join(base("XDG_CACHE_HOME", ".cache"), "opencode"),
  ]
  return { ports, dirs }
}

/** A file of the parent's OpenCode dir: `$xdgKey` or the home default, then `opencode/<file>`. */
export function parentFileOf(
  env: Record<string, string | undefined>,
  xdgKey: "XDG_CONFIG_HOME" | "XDG_DATA_HOME",
  fallback: string,
  file: string,
  home: string = homedir(),
): string {
  return join(env[xdgKey] || join(home, fallback), "opencode", file)
}

/**
 * The parent env minus what would point the instance at the live server (OPENCODE_SERVER_*, OPENCODE_PORT),
 * override its password, or load the parent's config and plugins (OPENCODE_CONFIG*).
 */
export function instanceEnvOf(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key === "OPENCODE_PORT" || key === "OPENCODE_PASSWORD") continue
    if (key.startsWith("OPENCODE_SERVER_") || key.startsWith("OPENCODE_CONFIG")) continue
    out[key] = value
  }
  return out
}

/**
 * The instance's opencode.json: no plugins, no MCP servers. Only the parent's `provider` section, so the
 * instance reaches the same models. Missing or unparsable parent config: no provider.
 */
export function instanceConfigOf(parentConfigText: string | undefined): string {
  let provider: unknown
  if (parentConfigText !== undefined) {
    try {
      provider = (JSON.parse(parentConfigText) as { provider?: unknown }).provider
    } catch {
      provider = undefined
    }
  }
  return `${JSON.stringify(provider === undefined ? {} : { provider }, null, 2)}\n`
}

const overlaps = (a: string, b: string): boolean => {
  const x = resolve(a)
  const y = resolve(b)
  return x === y || x.startsWith(y + sep) || y.startsWith(x + sep)
}

/** Refuses a port or dir that belongs to the live server. Throws with the reason; no side effects. */
export function assertIsolated(port: number, dirs: readonly string[], live: LiveServer): void {
  if (live.ports.includes(port)) throw new Error(`port ${port} is the live server's; refusing to run an instance on it`)
  for (const dir of dirs) {
    const hit = live.dirs.find((liveDir) => overlaps(dir, liveDir))
    if (hit) throw new Error(`instance dir ${dir} overlaps the live server's ${hit}; refusing to run`)
  }
}

/** First string value among `keys`, or undefined. */
const pickString = (value: unknown, keys: readonly string[]): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  for (const key of keys) {
    const found = (value as Record<string, unknown>)[key]
    if (typeof found === "string" && found) return found
  }
  return undefined
}

const listOf = (body: unknown): unknown[] => {
  if (Array.isArray(body)) return body
  if (typeof body === "object" && body !== null) {
    const items = (body as Record<string, unknown>).items ?? (body as Record<string, unknown>).data
    if (Array.isArray(items)) return items
  }
  return []
}

/** Instances still running, so a signal handler can stop them all. */
const running = new Set<() => Promise<void>>()

/** Stops every instance this process started (for SIGINT/SIGTERM in the script). */
export async function closeAllInstances(): Promise<void> {
  await Promise.all([...running].map((stop) => stop().catch(() => undefined)))
}

/**
 * Factory for the canary runner: one instance per call (the runner calls it once per task × model).
 * Throws before anything is left behind when the port or dirs are refused or the server never comes up.
 */
export function instanceFactory(deps: DriverDeps, options: DriverOptions): CanaryFactory {
  return async (model: string): Promise<CanaryInstance> => {
    const choice = parseModel(model)
    if (!choice) throw new Error(`not a provider/model#variant: ${model}`)
    const dirs = {
      data: deps.makeDir("apex-canary-data-"),
      state: deps.makeDir("apex-canary-state-"),
      cache: deps.makeDir("apex-canary-cache-"),
      config: deps.makeDir("apex-canary-config-"),
    }
    const workdirs: string[] = []
    let child: ChildHandle | undefined
    let authCopy: string | undefined
    let stopped = false

    const removeAll = () => {
      for (const dir of [...Object.values(dirs), ...workdirs]) deps.removeDir(dir)
    }
    const stop = async (): Promise<void> => {
      if (stopped) return
      stopped = true
      running.delete(stop)
      if (child && child.exitCode() === null) {
        child.kill("SIGTERM")
        for (let i = 0; i < 50 && child.exitCode() === null; i++) await deps.sleep(100)
        if (child.exitCode() === null) child.kill("SIGKILL")
      }
      if (authCopy) deps.removeDir(authCopy)
      removeAll()
    }

    try {
      const port = await deps.freePort()
      assertIsolated(port, Object.values(dirs), options.live)
      // Minimal config of our own (no plugins, no MCP), with the parent's provider section only.
      const home = deps.env.HOME
      deps.writeFile(join(dirs.config, "opencode", "opencode.json"), instanceConfigOf(deps.readFile(parentFileOf(deps.env, "XDG_CONFIG_HOME", ".config", "opencode.json", home))), 0o600)
      // The parent's auth (provider keys) goes into the instance data dir; stop() deletes it.
      const parentAuth = deps.readFile(parentFileOf(deps.env, "XDG_DATA_HOME", ".local/share", "auth.json", home))
      if (parentAuth !== undefined) {
        authCopy = join(dirs.data, "opencode", "auth.json")
        deps.writeFile(authCopy, parentAuth, 0o600)
      }
      const password = deps.password()
      const env = instanceEnvOf(deps.env)
      Object.assign(env, {
        XDG_CONFIG_HOME: dirs.config,
        XDG_DATA_HOME: dirs.data,
        XDG_STATE_HOME: dirs.state,
        XDG_CACHE_HOME: dirs.cache,
        OPENCODE_SERVER_PASSWORD: password,
      })
      child = deps.spawn(options.binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { env })
      running.add(stop)
      const base = `http://127.0.0.1:${port}`
      const headers = { Authorization: `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`, "content-type": "application/json" }
      const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
        const response = await deps.fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
        if (response.status < 200 || response.status >= 300) throw new Error(`${method} ${path} answered ${response.status}`)
        return response.json()
      }

      // Readiness: GET /api/info answers 200 once the server listens.
      const deadline = deps.now() + options.readyTimeoutMs
      for (;;) {
        const handle = child
        if (handle.exitCode() !== null) throw new Error(`opencode serve exited (${handle.exitCode()}) before it was ready`)
        const ready = await deps
          .fetch(base + "/api/info", { method: "GET", headers })
          .then((response) => response.status === 200)
          .catch(() => false)
        if (ready) break
        if (deps.now() > deadline) throw new Error("opencode serve was not ready in time")
        await deps.sleep(250)
      }

      const waitIdle = async (sessionID: string): Promise<void> => {
        const until = deps.now() + options.runTimeoutMs
        for (;;) {
          const entries = listOf(await request("GET", `/api/session/${sessionID}/message?limit=1`))
          if (entries.some((entry) => pickString(entry, ["type"]) === "idle")) return
          if (child && child.exitCode() !== null) throw new Error("instance exited during the run")
          if (deps.now() > until) throw new Error("timed out waiting for idle")
          await deps.sleep(options.pollMs)
        }
      }

      return {
        async run(task: CanaryTask): Promise<CanaryResult> {
          const workdir = deps.makeDir("apex-canary-work-")
          workdirs.push(workdir)
          const started = deps.now()
          const created = await request("POST", "/api/session", {
            title: `canary ${task.id}`,
            agent: "build",
            model: { providerID: choice.providerID, id: choice.id, ...(choice.variant ? { variant: choice.variant } : {}) },
            location: { directory: workdir },
          })
          const sessionID = pickString(created, ["id", "sessionID"]) ?? pickString((created as { session?: unknown })?.session, ["id"])
          if (!sessionID) throw new Error("session creation returned no id")
          await request("POST", `/api/session/${sessionID}/prompt`, { text: task.prompt })
          await waitIdle(sessionID)
          const minutes = (deps.now() - started) / 60_000
          const usage = sumTokens(listOf(await request("GET", `/api/session/${sessionID}/message?limit=500`)))
          const check = await deps.exec(task.doneWhen, workdir, options.doneWhenTimeoutMs)
          return {
            passed: check.code === 0,
            minutes,
            ...(usage.tokens ? { tokens: usage.tokens } : {}),
            ...(usage.costUSD !== undefined ? { costUSD: usage.costUSD } : {}),
          }
        },
        async close(): Promise<void> {
          await stop()
        },
      }
    } catch (error) {
      await stop()
      throw error
    }
  }
}

/** The real wiring: node child processes, global fetch, temp dirs under the OS temp folder. */
export function nodeDeps(env: Record<string, string | undefined> = process.env): DriverDeps {
  return {
    spawn(command, args, options) {
      const child = nodeSpawn(command, [...args], { env: options.env, ...(options.cwd ? { cwd: options.cwd } : {}), stdio: "ignore" })
      let code: number | null = null
      child.on("exit", (status) => {
        code = status ?? -1
      })
      child.on("error", () => {
        code = -1
      })
      return { kill: (signal) => child.kill(signal ?? "SIGTERM"), exitCode: () => code }
    },
    async fetch(url, init) {
      const response = await fetch(url, { method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }), signal: AbortSignal.timeout(30_000) })
      return {
        status: response.status,
        json: async () => {
          const text = await response.text()
          return text ? JSON.parse(text) : undefined
        },
      }
    },
    exec(command, cwd, timeoutMs) {
      return new Promise((done) => {
        execFile("sh", ["-c", command], { cwd, timeout: timeoutMs }, (error) => {
          done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0 })
        })
      })
    },
    freePort() {
      return new Promise((done, fail) => {
        const server = createServer()
        server.unref()
        server.on("error", fail)
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          const port = typeof address === "object" && address ? address.port : 0
          server.close(() => done(port))
        })
      })
    },
    makeDir: (prefix) => mkdtempSync(join(tmpdir(), prefix)),
    removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8")
      } catch {
        return undefined
      }
    },
    writeFile: (path, content, mode) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, { mode })
    },
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => Date.now(),
    env,
    password: () => randomBytes(24).toString("base64url"),
  }
}
