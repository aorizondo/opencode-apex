// apex-machine-worker: makes this host a machine of an OpenCode server, so its agents run their file and shell tools here.
// Unofficial: not affiliated with or supported by OpenCode. Implements the machine link protocol 3.
//
//   apex-machine-worker join <ocjoin_...|->   remember a join string from `opencode machine add <name>`
//   apex-machine-worker run                   connect to the home and serve it until stopped, reconnecting as needed
//   apex-machine-worker up <ocjoin_...|->     join, then run
//   apex-machine-worker stdio                 serve one home over stdin/stdout (ssh, container exec), with no state
//   apex-machine-worker status                print what this worker knows about its home
//   apex-machine-worker version               print this worker's version
//
// A join string is read from stdin when the argument is "-", or from APEX_MACHINE_JOIN. A join string given as an
// argument is visible to other users in the process list. The worker removes every APEX_MACHINE_* and REE_* setting from
// its own environment as soon as it has read them, so the commands it starts do not inherit them (settings.ts). That
// is all it does: the environment the worker was started with stays readable in /proc/<pid>/environ by the same user,
// so a setting passed in the environment is not hidden from that user.
//
// With an update source (--update-url or $APEX_MACHINE_UPDATE_URL, a manifest such as
// https://door.example.com/ree/worker.json), `opencode machine update <name> --to x.y.z` replaces this file
// with that version and restarts it, under the same process id. The update token goes as an Authorization: Bearer
// header; hosts set up earlier may still keep it in ?token= in that URL or in state/update-token. --refuse-updates ($APEX_MACHINE_REFUSE_UPDATES=1) turns
// those requests down; --auto-update ($APEX_MACHINE_AUTO_UPDATE=1) has the worker look for a newer version on every
// connection and update itself once no work is in progress and the home has been quiet for --update-quiet seconds (60).
// It checks at most once every $APEX_MACHINE_UPDATE_CHECK_EVERY seconds (60), however often the connection drops.
//
// Needs a global WebSocket: Node 22 or newer, or Bun. Under a runtime without one, join, up and run exit with code 2 and
// say so; version, help, status and stdio keep working.
//
// Settings named REE_* (REE_JOIN, REE_WORKER_STATE, REE_WORKER_SHELL, REE_WORKER_OUTPUT_BUFFER, REE_UPDATE_URL,
// REE_UPDATE_QUIET, REE_UPDATE_CHECK_EVERY, REE_REFUSE_UPDATES, REE_AUTO_UPDATE) are read when the APEX_MACHINE_* name
// is unset, and never written.

import { spawn } from "node:child_process"
import { handOverCommand } from "./handover"
import { isWorkerSetting } from "./settings"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { dial, generateSeed, identityFromSeed, LinkError, parseJoin, stdioSession, webSocketCarrier } from "./link"
import { ProcessTable } from "./processes"
import { HelloRefused, serve } from "./serve"
import { Updater } from "./update"
import { WORKER_VERSION } from "./version"

interface State {
  readonly version: 1
  /** This worker's Ed25519 seed, base64url. The home pairs the machine with its public key. */
  readonly seed: string
  readonly home: string
  readonly urls: ReadonlyArray<string>
  /** Kept only until the home has let this worker in once. */
  readonly secret?: string
  readonly expires?: number
  readonly machine?: string
}

const EXIT_USAGE = 64
const EXIT_REFUSED = 2
/** The commands that dial a home, so they need a global WebSocket. */
const NEEDS_WEBSOCKET = new Set(["join", "up", "run"])
const REFUSALS_BEFORE_EXIT = 5
const NOTICE = "Unofficial: not affiliated with or supported by OpenCode. Implements the machine link protocol 3."

// Read once, then removed from this process's environment: nothing the worker starts inherits them. The values stay here
// for the run, the updater and the hand-over.
const SETTINGS = new Map(Object.entries(process.env).filter(([name]) => isWorkerSetting(name)) as Array<[string, string]>)
for (const name of SETTINGS.keys()) delete process.env[name]

/** A setting under its APEX_MACHINE_ name, or else under its older REE_ name, which is read but never written. */
const environment = (name: string, legacy: string) => SETTINGS.get(name) ?? SETTINGS.get(legacy)
const ENVIRONMENT_JOIN = environment("APEX_MACHINE_JOIN", "REE_JOIN")

const log = (message: string) => process.stderr.write(`apex-machine-worker: ${message}\n`)

/**
 * The default state folder: apex's own, or ree's (`ree-worker`, the default of its worker) when apex's is absent and
 * ree's exists, so a host set up by ree keeps its identity.
 */
const defaultStateDir = () => {
  const base = process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state")
  const apex = path.join(base, "apex-machine-worker")
  const ree = path.join(base, "ree-worker")
  return !fs.existsSync(apex) && fs.existsSync(ree) ? ree : apex
}

const stateDir = (flags: Map<string, string>) =>
  flags.get("state") ?? environment("APEX_MACHINE_STATE", "REE_WORKER_STATE") ?? defaultStateDir()

/** A small file the state folder may hold (update-url, update-token), or undefined. Mode 0600 when the script wrote it. */
const stateText = (dir: string, name: string) => {
  try {
    return fs.readFileSync(path.join(dir, name), "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

const stateFile = (dir: string) => path.join(dir, "state.json")

const readState = (dir: string): State | undefined => {
  try {
    return JSON.parse(fs.readFileSync(stateFile(dir), "utf8")) as State
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") return undefined
    throw cause
  }
}

const writeState = (dir: string, state: State) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = `${stateFile(dir)}.${process.pid}.tmp`
  // The seed is this machine's identity: nobody else on the host reads it.
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
  fs.renameSync(temporary, stateFile(dir))
}

const join = (dir: string, joinString: string, urlOverride?: string) => {
  const parsed = parseJoin(joinString)
  const urls = urlOverride ? [urlOverride] : parsed.urls
  if (urls.length === 0)
    throw new LinkError(
      "the join string has no WebSocket address this worker can dial; pass --url ws(s)://host/api/experimental/machine/link, or mint it with `opencode machine add <name> --url <server url>`",
    )
  if (parsed.expires <= Date.now()) throw new LinkError("the join string has expired; mint a new one")
  const previous = readState(dir)
  // A worker that joins again keeps its key, so the home sees the same machine rather than a stranger.
  const state: State = {
    version: 1,
    seed: previous?.seed ?? Buffer.from(generateSeed()).toString("base64url"),
    home: Buffer.from(parsed.home).toString("base64url"),
    urls,
    secret: Buffer.from(parsed.secret).toString("base64url"),
    expires: parsed.expires,
  }
  writeState(dir, state)
  return state
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const readStdin = async () => {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString("utf8").trim()
}

/** The join string a command was given: `-` reads stdin, an argument is used as it is, and otherwise the environment. */
const joinInput = async (positional: ReadonlyArray<string>) => {
  const given = positional[0]
  if (given === "-") return readStdin()
  return given ?? ENVIRONMENT_JOIN
}

interface RunOptions {
  readonly once: boolean
  readonly idleSeconds?: number
  /** An update manifest URL, requested as it is. A source that needs a token has it in its own query, or in `updateToken`. */
  readonly updateSource?: string
  /** The update token, when it is not in the URL. */
  readonly updateToken?: string
  readonly refuseUpdates: boolean
  readonly autoUpdate: boolean
  /** Seconds the home must have been quiet before a self-update restarts. */
  readonly updateQuietSeconds: number
}

const run = async (dir: string, options: RunOptions) => {
  const { once } = options
  const idleExitMs = options.idleSeconds === undefined ? undefined : options.idleSeconds * 1000
  let state = readState(dir)
  if (!state) throw new LinkError(`no home in ${dir}; run \`apex-machine-worker join -\` with a join string on stdin first`)
  const identity = identityFromSeed(new Uint8Array(Buffer.from(state.seed, "base64url")))
  const home = new Uint8Array(Buffer.from(state.home, "base64url"))
  const table = new ProcessTable({
    ...(environment("APEX_MACHINE_OUTPUT_BUFFER", "REE_WORKER_OUTPUT_BUFFER") ? { outputBuffer: Number(environment("APEX_MACHINE_OUTPUT_BUFFER", "REE_WORKER_OUTPUT_BUFFER")) } : {}),
  })
  // One value for this process's whole life: a new one tells the home every process the old one held is gone.
  const instance = randomUUID()
  const shell = environment("APEX_MACHINE_SHELL", "REE_WORKER_SHELL")

  let stopping = false
  /** Set once an update has put a new file in place: the loop ends and the new file takes over. */
  let handingOver = false
  let current: { close(): void } | undefined
  let live: { send(message: unknown): void } | undefined
  let wake!: () => void
  // Settles on stop, so a wait between attempts or a connection attempt in flight ends at once instead of running out.
  const stopped = new Promise<void>((resolve) => (wake = resolve))
  const stop = () => {
    if (stopping) return
    stopping = true
    log("stopping")
    updater.cancel()
    table.killAll()
    current?.close()
    wake()
    // Whatever is still pending (a socket mid-handshake) must not hold up whoever is waiting for this process to end.
    setTimeout(() => process.exit(), 3_000).unref()
  }
  const dropConnection = () => current?.close()
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  // Drops the connection and nothing else, to see a reconnect pick its processes up again.
  process.on("SIGUSR2", dropConnection)

  const script = path.resolve(process.argv[1] ?? "")
  const updater = new Updater({
    current: WORKER_VERSION,
    ...(options.updateSource === undefined ? {} : { source: options.updateSource }),
    script,
    table,
    send: (message) => live?.send(message),
    ...(options.updateToken === undefined ? {} : { token: options.updateToken }),
    refuseRemote: options.refuseUpdates,
    auto: options.autoUpdate,
    quiet: () => Date.now() - lastActivity >= options.updateQuietSeconds * 1000,
    ...(environment("APEX_MACHINE_UPDATE_CHECK_EVERY", "REE_UPDATE_CHECK_EVERY") ? { checkEveryMs: Number(environment("APEX_MACHINE_UPDATE_CHECK_EVERY", "REE_UPDATE_CHECK_EVERY")) * 1000 } : {}),
    log,
    restart: () => {
      handingOver = true
      stopping = true
      current?.close()
      wake()
    },
  })

  // A host billed by the minute stops itself once nothing has used it for a while: its supervisor (a systemd unit
  // that powers the VM off, a container that exits) turns this exit into a suspend, and `connect` brings it back.
  let lastActivity = Date.now()
  const activity = () => {
    lastActivity = Date.now()
  }
  const idleTimer =
    idleExitMs === undefined
      ? undefined
      : setInterval(() => {
      if (table.running() > 0) return activity()
      if (Date.now() - lastActivity < idleExitMs) return
      log(`idle for ${Math.round(idleExitMs / 1000)} s`)
      stop()
        }, Math.min(idleExitMs, 5_000))
  idleTimer?.unref()

  let delay = 1_000
  let refusals = 0
  while (!stopping) {
    let served = false
    for (const url of state.urls) {
      if (stopping) break
      try {
        const attempt = webSocketCarrier(url)
        const carrier = await Promise.race([attempt, stopped.then(() => undefined)])
        if (!carrier) {
          void attempt.then((late) => late.close(), () => {})
          break
        }
        current = carrier
        let linked: Awaited<ReturnType<typeof dial>>
        try {
          linked = await dial(carrier, {
            home,
            identity,
            ...(state.secret === undefined ? {} : { secret: new Uint8Array(Buffer.from(state.secret, "base64url")) }),
          })
        } catch (cause) {
          carrier.close()
          refusals++
          log(`${url}: ${cause instanceof Error ? cause.message : String(cause)}`)
          continue
        }
        refusals = 0
        delay = 1_000
        served = true
        if (state.secret !== undefined || state.machine !== linked.machine) {
          // The home has this worker's key now: the secret is spent and has no further use.
          state = { version: 1, seed: state.seed, home: state.home, urls: state.urls, machine: linked.machine }
          writeState(dir, state)
        }
        log(`connected to ${url} as machine "${linked.machine}"`)
        current = linked.session
        live = linked.session
        activity()
        // In the background: a newer version is fetched now and put in place only once no work is in progress.
        updater.connected()
        await serve(linked.session, {
          instance,
          table,
          ...(shell === undefined ? {} : { shell }),
          log,
          activity,
          update: (message) => updater.handle(message),
        })
        live = undefined
        linked.session.close()
        log("connection lost")
        break
      } catch (cause) {
        if (cause instanceof HelloRefused) throw cause
        log(`${url}: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
    }
    if (stopping || once) break
    if (refusals >= REFUSALS_BEFORE_EXIT) {
      log(
        state.secret === undefined
          ? "the home keeps refusing this worker; it may have been removed or re-paired. Join again with a new join string."
          : "the home keeps refusing this join string; it is spent or expired. Mint a new one with `opencode machine add <name> --replace`.",
      )
      process.exitCode = EXIT_REFUSED
      return
    }
    if (!served) delay = Math.min(delay * 2, 30_000)
    await Promise.race([sleep(delay / 2 + Math.random() * (delay / 2)), stopped])
  }
  if (handingOver) await handOver(script, dir, options, idleTimer, [stop, dropConnection])
}

/**
 * Runs the updated file in this process's place. Node cannot replace a running program, so this process stays as its
 * parent: it keeps the process id that a supervisor (systemd, a launcher's `wait`) watches, passes signals on, and
 * exits with the new worker's code. The new worker reconnects as the same machine from the same state.
 */
const handOver = async (
  script: string,
  dir: string,
  options: RunOptions,
  idleTimer: ReturnType<typeof setInterval> | undefined,
  handlers: ReadonlyArray<() => void>,
) => {
  if (idleTimer !== undefined) clearInterval(idleTimer)
  for (const signal of ["SIGINT", "SIGTERM", "SIGUSR2"] as const)
    for (const handler of handlers) process.off(signal, handler)
  // What the new worker reads from its environment, under the names it reads them by.
  const settings: Record<string, string> = {}
  const passed: Array<[string, string | undefined]> = [
    ["APEX_MACHINE_SHELL", environment("APEX_MACHINE_SHELL", "REE_WORKER_SHELL")],
    ["APEX_MACHINE_OUTPUT_BUFFER", environment("APEX_MACHINE_OUTPUT_BUFFER", "REE_WORKER_OUTPUT_BUFFER")],
    ["APEX_MACHINE_UPDATE_CHECK_EVERY", environment("APEX_MACHINE_UPDATE_CHECK_EVERY", "REE_UPDATE_CHECK_EVERY")],
  ]
  for (const [name, value] of passed) if (value !== undefined) settings[name] = value
  const { args, env } = handOverCommand(script, dir, { ...options, settings })
  const child = spawn(process.execPath, [...process.execArgv, ...args], { stdio: "inherit", env })
  for (const signal of ["SIGINT", "SIGTERM", "SIGUSR2"] as const) process.on(signal, () => child.kill(signal))
  process.exitCode = await new Promise<number>((resolve) => {
    child.once("error", (cause) => {
      log(`the updated worker did not start: ${cause.message}`)
      resolve(1)
    })
    child.once("exit", (code, signal) => resolve(code ?? (signal === "SIGTERM" || signal === "SIGINT" ? 0 : 1)))
  })
}

const stdio = async () => {
  const table = new ProcessTable()
  const session = stdioSession(process.stdin, process.stdout)
  const shell = environment("APEX_MACHINE_SHELL", "REE_WORKER_SHELL")
  try {
    await serve(session, { instance: randomUUID(), table, ...(shell === undefined ? {} : { shell }), log })
  } finally {
    // The byte stream was the only way back to the home: nothing it started may outlive it.
    table.killAll()
  }
}

const usage = () =>
  [
    NOTICE,
    "usage:",
    "  apex-machine-worker join <ocjoin_...|-> [--state DIR] [--url WS_URL]",
    "  apex-machine-worker run [--state DIR] [--once] [--idle-exit SECONDS] [UPDATES]",
    "  apex-machine-worker up <ocjoin_...|-> [--state DIR] [--url WS_URL] [--idle-exit SECONDS] [UPDATES]",
    "  apex-machine-worker stdio",
    "  apex-machine-worker status [--state DIR]",
    "  apex-machine-worker version",
    "",
    "A join string is read from stdin with `-`, or from APEX_MACHINE_JOIN. An argument is visible in the process list.",
    "--state defaults to $APEX_MACHINE_STATE, then $XDG_STATE_HOME/apex-machine-worker.",
    "UPDATES: [--update-url URL] [--refuse-updates] [--auto-update] [--update-quiet SECONDS]",
    "  from $APEX_MACHINE_UPDATE_URL, $APEX_MACHINE_REFUSE_UPDATES, $APEX_MACHINE_AUTO_UPDATE, $APEX_MACHINE_UPDATE_QUIET",
  ].join("\n")

const main = async () => {
  const [command, ...rest] = process.argv.slice(2)
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(usage() + "\n")
    return
  }
  const flags = new Map<string, string>()
  const positional: string[] = []
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index]!
    if (!argument.startsWith("--")) positional.push(argument)
    else if (argument === "--once" || argument === "--refuse-updates" || argument === "--auto-update")
      flags.set(argument.slice(2), "true")
    else if (argument.startsWith("--") && argument.includes("=")) flags.set(argument.slice(2, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1))
    else flags.set(argument.slice(2), rest[++index] ?? "")
  }
  const dir = stateDir(flags)
  const idleSeconds = flags.has("idle-exit") ? Number(flags.get("idle-exit")) : undefined
  if (idleSeconds !== undefined && !(idleSeconds > 0)) throw new LinkError("--idle-exit takes a number of seconds")
  const updateSource = flags.get("update-url") || environment("APEX_MACHINE_UPDATE_URL", "REE_UPDATE_URL") || stateText(dir, "update-url") || undefined
  const updateToken = environment("APEX_MACHINE_UPDATE_TOKEN", "REE_UPDATE_TOKEN") || stateText(dir, "update-token") || undefined
  const enabled = (flag: string, name: string, legacy: string) =>
    flags.has(flag) || /^(1|true|yes)$/i.test(environment(name, legacy) ?? "")
  const updateQuietSeconds = Number(flags.get("update-quiet") ?? environment("APEX_MACHINE_UPDATE_QUIET", "REE_UPDATE_QUIET") ?? 60)
  if (!(updateQuietSeconds >= 0)) throw new LinkError("--update-quiet takes a number of seconds")
  const runOptions: RunOptions = {
    once: flags.has("once"),
    refuseUpdates: enabled("refuse-updates", "APEX_MACHINE_REFUSE_UPDATES", "REE_REFUSE_UPDATES"),
    autoUpdate: enabled("auto-update", "APEX_MACHINE_AUTO_UPDATE", "REE_AUTO_UPDATE"),
    updateQuietSeconds,
    ...(idleSeconds === undefined ? {} : { idleSeconds }),
    ...(updateSource === undefined ? {} : { updateSource }),
    ...(updateToken === undefined ? {} : { updateToken }),
  }
  if (NEEDS_WEBSOCKET.has(command ?? "") && typeof WebSocket !== "function")
    throw new LinkError(
      `needs a global WebSocket, which Node 22 or newer and Bun have; this runtime is ${process.version} and has none. Run the worker with Node 22 or newer, or Bun.`,
    )
  switch (command) {
    case "join": {
      const joinString = await joinInput(positional)
      if (!joinString) throw new LinkError("join needs a join string: pass it with `-` on stdin, or in APEX_MACHINE_JOIN")
      const state = join(dir, joinString, flags.get("url"))
      log(`joined; will dial ${state.urls.join(", ")}`)
      return
    }
    case "up": {
      const joinString = await joinInput(positional)
      // With no join string, `up` is `run`: a restarted host comes back as the machine it already is.
      if (joinString) join(dir, joinString, flags.get("url"))
      return run(dir, runOptions)
    }
    case "run":
      return run(dir, runOptions)
    case "version":
      process.stdout.write(`${WORKER_VERSION}\n`)
      return
    case "stdio":
      return stdio()
    case "status": {
      const state = readState(dir)
      process.stdout.write(
        JSON.stringify(
          state
            ? {
                state: dir,
                machine: state.machine ?? null,
                paired: state.secret === undefined,
                urls: state.urls,
                key: Buffer.from(identityFromSeed(new Uint8Array(Buffer.from(state.seed, "base64url"))).publicKey).toString("base64url"),
              }
            : { state: dir, machine: null, paired: false, urls: [] },
        ) + "\n",
      )
      return
    }
    default:
      process.stderr.write(usage() + "\n")
      process.exitCode = EXIT_USAGE
  }
}

main().catch((cause) => {
  if (cause instanceof HelloRefused) {
    // Exit at once: the stdin of a stdio session would otherwise keep the process alive.
    log(cause.message)
    process.exit(EXIT_REFUSED)
  }
  log(cause instanceof Error ? cause.message : String(cause))
  process.exitCode = cause instanceof LinkError ? EXIT_REFUSED : 1
})
