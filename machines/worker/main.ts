// apex-machine-worker: makes this host a machine of an OpenCode server, so its agents run their file and shell tools here.
// Unofficial: not affiliated with or supported by OpenCode. Implements the machine link protocol 3 of OpenCode 2.6.
//
//   apex-machine-worker join <ocjoin_...|->   remember a join string from `opencode machine add <name>`
//   apex-machine-worker run                   connect to the home and serve it until stopped, reconnecting as needed
//   apex-machine-worker up <ocjoin_...|->     join, then run
//   apex-machine-worker stdio                 serve one home over stdin/stdout (ssh, container exec), with no state
//   apex-machine-worker status                print what this worker knows about its home
//
// A join string is read from stdin when the argument is "-", or from APEX_MACHINE_JOIN. A join string given as an
// argument is visible to other users in the process list. The worker removes APEX_MACHINE_JOIN from its own
// environment as soon as it has read it, so the commands it starts do not inherit it.

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { dial, generateSeed, identityFromSeed, LinkError, parseJoin, stdioSession, webSocketCarrier } from "./link"
import { ProcessTable } from "./processes"
import { HelloRefused, serve } from "./serve"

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
const REFUSALS_BEFORE_EXIT = 5
const NOTICE = "Unofficial: not affiliated with or supported by OpenCode. Implements the machine link protocol 3 of OpenCode 2.6."

// Read once, then removed from this process's environment: nothing the worker starts inherits it.
const ENVIRONMENT_JOIN = process.env.APEX_MACHINE_JOIN
delete process.env.APEX_MACHINE_JOIN

const log = (message: string) => process.stderr.write(`apex-machine-worker: ${message}\n`)

const stateDir = (flags: Map<string, string>) =>
  flags.get("state") ??
  process.env.APEX_MACHINE_STATE ??
  path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"), "apex-machine-worker")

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

const run = async (dir: string, once: boolean, idleExitMs?: number) => {
  let state = readState(dir)
  if (!state) throw new LinkError(`no home in ${dir}; run \`apex-machine-worker join -\` with a join string on stdin first`)
  const identity = identityFromSeed(new Uint8Array(Buffer.from(state.seed, "base64url")))
  const home = new Uint8Array(Buffer.from(state.home, "base64url"))
  const table = new ProcessTable({
    ...(process.env.APEX_MACHINE_OUTPUT_BUFFER ? { outputBuffer: Number(process.env.APEX_MACHINE_OUTPUT_BUFFER) } : {}),
  })
  // One value for this process's whole life: a new one tells the home every process the old one held is gone.
  const instance = randomUUID()
  const shell = process.env.APEX_MACHINE_SHELL

  let stopping = false
  let current: { close(): void } | undefined
  const stop = () => {
    if (stopping) return
    stopping = true
    log("stopping")
    table.killAll()
    current?.close()
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  // Drops the connection and nothing else, to see a reconnect pick its processes up again.
  process.on("SIGUSR2", () => current?.close())

  // A host billed by the minute stops itself once nothing has used it for a while: its supervisor (a systemd unit
  // that powers the VM off, a container that exits) turns this exit into a suspend, and `connect` brings it back.
  let lastActivity = Date.now()
  const activity = () => {
    lastActivity = Date.now()
  }
  if (idleExitMs !== undefined)
    setInterval(() => {
      if (table.running() > 0) return activity()
      if (Date.now() - lastActivity < idleExitMs) return
      log(`idle for ${Math.round(idleExitMs / 1000)} s`)
      stop()
    }, Math.min(idleExitMs, 5_000)).unref()

  let delay = 1_000
  let refusals = 0
  while (!stopping) {
    let served = false
    for (const url of state.urls) {
      if (stopping) break
      try {
        const carrier = await webSocketCarrier(url)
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
        activity()
        await serve(linked.session, { instance, table, ...(shell === undefined ? {} : { shell }), log, activity })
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
    await sleep(delay / 2 + Math.random() * (delay / 2))
  }
}

const stdio = async () => {
  const table = new ProcessTable()
  const session = stdioSession(process.stdin, process.stdout)
  const shell = process.env.APEX_MACHINE_SHELL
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
    "  apex-machine-worker run [--state DIR] [--once] [--idle-exit SECONDS]",
    "  apex-machine-worker up <ocjoin_...|-> [--state DIR] [--url WS_URL] [--idle-exit SECONDS]",
    "  apex-machine-worker stdio",
    "  apex-machine-worker status [--state DIR]",
    "",
    "A join string is read from stdin with `-`, or from APEX_MACHINE_JOIN. An argument is visible in the process list.",
    "--state defaults to $APEX_MACHINE_STATE, then $XDG_STATE_HOME/apex-machine-worker.",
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
    else if (argument === "--once") flags.set("once", "true")
    else if (argument.startsWith("--") && argument.includes("=")) flags.set(argument.slice(2, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1))
    else flags.set(argument.slice(2), rest[++index] ?? "")
  }
  const dir = stateDir(flags)
  const idleSeconds = flags.has("idle-exit") ? Number(flags.get("idle-exit")) : undefined
  if (idleSeconds !== undefined && !(idleSeconds > 0)) throw new LinkError("--idle-exit takes a number of seconds")
  const idleExitMs = idleSeconds === undefined ? undefined : idleSeconds * 1000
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
      return run(dir, flags.has("once"), idleExitMs)
    }
    case "run":
      return run(dir, flags.has("once"), idleExitMs)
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