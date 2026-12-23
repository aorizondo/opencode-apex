/**
 * Piper process of the daemon (voice.tts.engine "piper"). Piper (GPL-3) is never bundled, downloaded or installed by
 * apex: the person installs it and apex only starts it as a separate program, `python -m piper_tts.http_server`.
 *
 * Why a process that stays up: Piper's CLI costs about 0.4 s to load per call; kept loaded by its own HTTP server a
 * short sentence takes about 0.12 s.
 *
 *   - One process per machine (this daemon is one per user). It starts on the first read, on a free loopback port,
 *     with no shell and an environment cut to what a Python program needs (no apex or provider keys).
 *   - Two first requests at once share one start (`starting`).
 *   - It stops after `idleMs` without a read, when the daemon stops, and when the config that started it changes
 *     (the command or the voice files: `keyOf`).
 *   - A crash in the middle of a read restarts it once and asks again. A port taken between "free" and "listening"
 *     makes the start try another port (up to 3 times).
 *   - If the daemon is killed without shutting down, the child outlives it. Node has no parent-death signal, so the
 *     process id and port are written to `piper.pid` and the next start reaps that process when its command line is
 *     still the one apex started (Linux and macOS; Windows only kills the tree it started itself).
 *
 * Only loopback is ever contacted: the URL comes from `piperUrl` (a literal 127.0.0.1 and an integer port). Text goes in
 * the POST body only, never in arguments, logs or notices. Replies are `{ audio, mime, ms }` or `{ error, code }`.
 */

import { spawn as nodeSpawn, execFileSync } from "node:child_process"
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { audioKindOf } from "../core/voice/speech.js"
import { bytesToBase64 } from "../core/voice/engine.js"
import { PIPER_NOTICE, lengthScaleOf, piperDataDirs, piperUrl, piperVoiceFor, piperVoiceName, piperVoicesAmbiguous, type PiperLang } from "../core/voice/piper.js"

/** What a synthesize call needs: the process settings and one text. */
export interface PiperRequest {
  readonly command: readonly string[]
  readonly voices: { readonly es?: string; readonly en?: string }
  readonly lang: PiperLang
  readonly text: string
  /** Speaking speed, 1 normal. Unset: the voice's own. */
  readonly speed?: number
  readonly idleMs: number
}

export type PiperReply = { audio: string; mime: string; ms: number } | { error: string; code: string }

/** The running child, as the manager sees it. */
export interface PiperChild {
  readonly pid: number | undefined
  /** null while running. */
  exitCode(): number | null
  /** The last bytes of stderr, for telling "module missing" from other failures. Never logged. */
  stderrTail(): string
  /** A spawn error code (`ENOENT`), when the program could not be started. */
  spawnError(): string | undefined
  kill(signal: "SIGTERM" | "SIGKILL"): void
}

export interface PiperDeps {
  spawn(command: string, args: readonly string[], env: Record<string, string>): PiperChild
  freePort(): Promise<number>
  fetch: typeof fetch
  sleep(ms: number): Promise<void>
  now(): number
  env: Record<string, string | undefined>
  fileExists(path: string): boolean
  /** The pid file: where the process id of the child is kept so a later daemon can reap it. Undefined: not kept. */
  readonly pidFile?: PidFile
  log(message: string): void
}

export interface PidFile {
  read(): { pid: number; port: number } | undefined
  write(pid: number, port: number): void
  clear(): void
  /** The command line of a process, or undefined when it is gone or cannot be read on this platform. */
  commandLine(pid: number): string | undefined
  kill(pid: number): void
}

export interface PiperManagerOptions {
  /** How long a start may take until /health answers. Default 15 s. */
  readonly startTimeoutMs?: number
  readonly pollMs?: number
  /** One synthesize call's timeout. Default 30 s. */
  readonly requestTimeoutMs?: number
  /** How long a stopped child gets before SIGKILL. Default 2 s. */
  readonly killGraceMs?: number
}

export interface PiperManager {
  synthesize(request: PiperRequest): Promise<PiperReply>
  /** Stops the child now (daemon shutdown, tests). */
  stop(): Promise<void>
  /** Sync stop for a process 'exit' handler: no waiting, SIGKILL. */
  stopNow(): void
  running(): boolean
}

const fail = (code: string, error: string): { error: string; code: string } => ({ error, code })

/** Environment variables a Python program needs; everything else (apex and provider keys included) stays out. */
const ENV_ALLOW = new Set([
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT",
  "TEMP", "TMP", "TMPDIR", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "VIRTUAL_ENV",
  "PYTHONHOME", "PYTHONPATH", "XDG_DATA_HOME", "XDG_CACHE_HOME",
])

export function piperEnvOf(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && ENV_ALLOW.has(key.toUpperCase())) out[key] = value
  }
  return out
}

/** The same process settings → the same key. A different one restarts the child. */
function keyOf(request: PiperRequest): string {
  return JSON.stringify({ command: request.command, es: request.voices.es ?? null, en: request.voices.en ?? null })
}

interface Running {
  readonly key: string
  readonly child: PiperChild
  readonly port: number
  /** The second voice was loaded already (see `warmOther`). */
  warmed?: boolean
}

export function createPiperManager(deps: PiperDeps, options: PiperManagerOptions = {}): PiperManager {
  const startTimeoutMs = options.startTimeoutMs ?? 15_000
  const pollMs = options.pollMs ?? 100
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  const killGraceMs = options.killGraceMs ?? 2_000
  let current: Running | undefined
  let starting: { key: string; done: Promise<Running | { error: string; code: string }> } | undefined
  /** Children spawned and not adopted yet (their /health is awaited): a hard exit must take them too. */
  const booting = new Set<PiperChild>()
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let reaped = false

  const clearIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = undefined
  }

  /** Stops what is running: SIGTERM, then SIGKILL after the grace. Resolves when the process is gone (or the grace ran out). */
  async function stopChild(running: Running): Promise<void> {
    await endChild(running.child)
    deps.pidFile?.clear()
  }

  async function endChild(child: PiperChild): Promise<void> {
    if (child.exitCode() !== null) return
    child.kill("SIGTERM")
    const until = deps.now() + killGraceMs
    while (child.exitCode() === null && deps.now() < until) await deps.sleep(25)
    if (child.exitCode() === null) child.kill("SIGKILL")
  }

  async function stop(): Promise<void> {
    clearIdle()
    const running = current
    current = undefined
    // A start in flight is let finish and then stopped: its child must not be left behind.
    const pending = starting
    starting = undefined
    if (running) await stopChild(running)
    if (pending) {
      const started = await pending.done
      if (!("error" in started) && started !== current) await stopChild(started)
    }
  }

  function stopNow(): void {
    clearIdle()
    const running = current
    current = undefined
    running?.child.kill("SIGKILL")
    for (const child of booting) child.kill("SIGKILL")
    booting.clear()
    deps.pidFile?.clear()
  }

  /** Kills a process left by a daemon that died without stopping it, when its command line is still ours. */
  function reapStale(): void {
    if (reaped || !deps.pidFile) return
    reaped = true
    const stale = deps.pidFile.read()
    if (!stale) return
    const line = deps.pidFile.commandLine(stale.pid)
    if (line !== undefined && line.includes("--host") && line.includes("127.0.0.1") && line.includes(String(stale.port))) {
      deps.log(`piper: stopped a process left by a previous daemon (pid ${stale.pid})`)
      deps.pidFile.kill(stale.pid)
    }
    deps.pidFile.clear()
  }

  function armIdle(idleMs: number): void {
    clearIdle()
    idleTimer = setTimeout(() => {
      deps.log("piper: stopped after idle time")
      void stop()
    }, idleMs)
    idleTimer.unref?.()
  }

  /** One start attempt on `port`: the child is in `booting` until it is ready or gone. */
  async function startOn(request: PiperRequest, key: string, port: number): Promise<Running | { error: string; code: string } | "port-taken"> {
    let child: PiperChild | undefined
    try {
      return await bootOn(request, key, port, (spawned) => {
        child = spawned
        booting.add(spawned)
      })
    } finally {
      if (child) booting.delete(child)
    }
  }

  /** Spawns, then polls /health until it answers, the child exits, or the deadline. */
  async function bootOn(request: PiperRequest, key: string, port: number, spawned: (child: PiperChild) => void): Promise<Running | { error: string; code: string } | "port-taken"> {
    const [program, ...rest] = request.command
    const first = request.voices.es ?? request.voices.en
    if (!program || !first) return fail("piper-voice", PIPER_NOTICE.noVoice)
    const args = [...rest, "--host", "127.0.0.1", "--port", String(port), "-m", first]
    for (const dir of piperDataDirs(request.voices)) args.push("--data-dir", dir)
    const child = deps.spawn(program, args, piperEnvOf(deps.env))
    spawned(child)
    const deadline = deps.now() + startTimeoutMs
    const target = piperUrl(port, "/health")
    for (;;) {
      if (child.spawnError() !== undefined || child.exitCode() !== null) {
        const tail = child.stderrTail()
        if (child.spawnError() === "ENOENT" || child.spawnError() === "EACCES") return fail("piper-missing", PIPER_NOTICE.commandMissing)
        if (/No module named|ModuleNotFoundError/i.test(tail)) return fail("piper-module", PIPER_NOTICE.moduleMissing)
        if (/address already in use|Errno 98|Errno 48|WinError 10048/i.test(tail)) return "port-taken"
        if (/Unable to find voice/i.test(tail)) return fail("piper-voice", PIPER_NOTICE.voiceMissing)
        return fail("piper-failed", PIPER_NOTICE.startFailed)
      }
      const healthy = await deps
        .fetch(target, { method: "GET", redirect: "error", signal: AbortSignal.timeout(1000) })
        .then(async (response) => {
          if (!response.ok) return false
          const body = (await response.json().catch(() => undefined)) as { status?: unknown } | undefined
          return body?.status === "healthy"
        })
        .catch(() => false)
      // The child must still be ours and alive: a stranger on that port would also answer.
      if (healthy && child.exitCode() === null && child.spawnError() === undefined) {
        if (child.pid !== undefined) deps.pidFile?.write(child.pid, port)
        deps.log(`piper: started (pid ${child.pid ?? "?"}, loopback port ${port})`)
        return { key, child, port }
      }
      if (deps.now() > deadline) {
        child.kill("SIGKILL")
        return fail("piper-timeout", PIPER_NOTICE.startTimeout)
      }
      await deps.sleep(pollMs)
    }
  }

  async function startProcess(request: PiperRequest, key: string): Promise<Running | { error: string; code: string }> {
    reapStale()
    for (let attempt = 0; attempt < 3; attempt++) {
      let port: number
      try {
        port = await deps.freePort()
      } catch {
        return fail("piper-failed", PIPER_NOTICE.startFailed)
      }
      const out = await startOn(request, key, port)
      if (out !== "port-taken") return out
    }
    return fail("piper-failed", PIPER_NOTICE.startFailed)
  }

  /** The running child for these settings: reused, shared with a start in flight, or started (replacing one with other settings). */
  async function ensure(request: PiperRequest): Promise<Running | { error: string; code: string }> {
    const key = keyOf(request)
    if (current && current.key !== key) {
      const old = current
      current = undefined
      clearIdle()
      await stopChild(old)
    }
    if (current && current.child.exitCode() === null) return current
    current = undefined
    if (starting && starting.key === key) return starting.done
    const done: Promise<Running | { error: string; code: string }> = startProcess(request, key).then(async (out) => {
      if (starting?.done === done) {
        starting = undefined
        if (!("error" in out)) current = out
        return out
      }
      // Not adopted: a stop() came in meanwhile, or a read with other settings started its own process. This one would
      // have no owner, so it ends here.
      if ("error" in out) return out
      await endChild(out.child)
      return fail("piper-failed", PIPER_NOTICE.failed)
    })
    starting = { key, done }
    return done
  }

  async function ask(running: Running, request: PiperRequest, voice: string): Promise<{ bytes: Uint8Array } | "retry" | { error: string; code: string }> {
    const body: Record<string, unknown> = { text: request.text, voice }
    const scale = lengthScaleOf(request.speed)
    if (scale !== undefined) body.length_scale = scale
    let response: Response
    try {
      response = await deps.fetch(piperUrl(running.port, "/synthesize"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (error) {
      // A connection that fails with the child gone is a crash: one restart. A timeout with the child alive is not.
      if (running.child.exitCode() !== null || (error as { name?: string })?.name !== "TimeoutError") return "retry"
      return fail("piper-failed", PIPER_NOTICE.failed)
    }
    if (!response.ok) return fail("piper-failed", PIPER_NOTICE.failed)
    const bytes = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)))
    if (bytes.byteLength === 0) return fail("piper-failed", PIPER_NOTICE.noAudio)
    if (audioKindOf(bytes) !== "wav") return fail("piper-failed", PIPER_NOTICE.failed)
    return { bytes }
  }

  /**
   * Piper loads a voice on its first request (about 1 s for a medium one). With two voices set, the other one is loaded
   * once, right after the first read, with a fixed word (never the person's text), so the first sentence of the other
   * language does not pay for it. Fire and forget: a failure only means the voice loads on its first real use.
   */
  function warmOther(running: Running, request: PiperRequest, used: string): void {
    if (running.warmed) return
    running.warmed = true
    const other = used === request.voices.es ? request.voices.en : request.voices.es
    if (other === undefined || other === used) return
    void ask(running, { ...request, text: "Hola.", speed: undefined }, piperVoiceName(other)).catch(() => undefined)
  }

  async function synthesize(request: PiperRequest): Promise<PiperReply> {
    const voicePath = piperVoiceFor(request.voices, request.lang)
    if (!voicePath) return fail("piper-voice", PIPER_NOTICE.noVoice)
    if (piperVoicesAmbiguous(request.voices)) return fail("piper-voice", PIPER_NOTICE.ambiguous)
    for (const path of [request.voices.es, request.voices.en]) {
      if (path !== undefined && !deps.fileExists(path)) return fail("piper-voice", PIPER_NOTICE.voiceMissing)
    }
    const started = deps.now()
    for (let attempt = 0; attempt < 2; attempt++) {
      const running = await ensure(request)
      if ("error" in running) return running
      armIdle(request.idleMs)
      const out = await ask(running, request, piperVoiceName(voicePath))
      if (out === "retry") {
        // The process died under us (or the connection broke): forget it and start a fresh one, once.
        if (current === running) current = undefined
        await stopChild(running)
        continue
      }
      if ("error" in out) return out
      armIdle(request.idleMs)
      warmOther(running, request, voicePath)
      return { audio: bytesToBase64(out.bytes), mime: "audio/wav", ms: deps.now() - started }
    }
    return fail("piper-failed", PIPER_NOTICE.failed)
  }

  return { synthesize, stop, stopNow, running: () => current !== undefined && current.child.exitCode() === null }
}

// ============================================================================
// Live wiring
// ============================================================================

function liveChild(command: string, args: readonly string[], env: Record<string, string>): PiperChild {
  let code: number | null = null
  let err: string | undefined
  let tail = ""
  // Own process group on Unix, so a wrapper script and its Python are stopped together (kill(-pid)).
  const child = nodeSpawn(command, [...args], { env, stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32", windowsHide: true, shell: false })
  child.stderr?.on("data", (chunk: Buffer) => {
    tail = (tail + chunk.toString("utf8")).slice(-4096)
  })
  child.on("exit", (status, signal) => {
    code = status ?? (signal ? 128 : -1)
  })
  child.on("error", (error: NodeJS.ErrnoException) => {
    err = error.code ?? "ERROR"
    code = -1
  })
  const killTree = (signal: "SIGTERM" | "SIGKILL"): void => {
    if (child.pid === undefined) return
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      else process.kill(-child.pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        // already gone
      }
    }
  }
  return { pid: child.pid, exitCode: () => code, stderrTail: () => tail, spawnError: () => err, kill: killTree }
}

function liveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** The pid file of the daemon's home. The command-line check reads /proc on Linux and `ps` on macOS; elsewhere nothing is reaped. */
export function livePidFile(home: string): PidFile {
  const file = join(home, "piper.pid")
  return {
    read() {
      try {
        const data = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; port?: unknown }
        return Number.isInteger(data.pid) && Number.isInteger(data.port) ? { pid: data.pid as number, port: data.port as number } : undefined
      } catch {
        return undefined
      }
    },
    write(pid, port) {
      try {
        writeFileSync(file, JSON.stringify({ pid, port }), { mode: 0o600 })
      } catch {
        // not kept: only the reaping after a hard kill is lost
      }
    },
    clear() {
      try {
        if (existsSync(file)) unlinkSync(file)
      } catch {
        // already gone
      }
    },
    commandLine(pid) {
      try {
        if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ")
        if (process.platform === "darwin") return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      } catch {
        return undefined
      }
      return undefined
    },
    kill(pid) {
      try {
        process.kill(-pid, "SIGTERM")
      } catch {
        try {
          process.kill(pid, "SIGTERM")
        } catch {
          // already gone
        }
      }
    },
  }
}

export function liveDeps(home: string, log: (message: string) => void): PiperDeps {
  return {
    spawn: liveChild,
    freePort: liveFreePort,
    fetch: ((input: string | URL | Request, init?: RequestInit) => fetch(input, init)) as typeof fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    env: process.env,
    fileExists: (path) => existsSync(path),
    pidFile: livePidFile(home),
    log,
  }
}
