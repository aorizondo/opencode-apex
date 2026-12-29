// apex-machines: the command line of the machines module (experimental, docs/MACHINES.md). The same manager as the
// plugin's tools, over the same state folder and locks. Built to dist/apex-machines.mjs (scripts/build-machines-cli.mjs).
// Reads the global apex config only, never a project's, and never opens apex's credentials store. Unofficial: not
// affiliated with or supported by OpenCode.
//
//   npx -p opencode-apex apex-machines help
//
// Exit codes: 0 done, 1 failure (or a destroy that was not confirmed), 2 usage.

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline/promises"
import { fileURLToPath } from "node:url"
import { loadApexConfig, withoutConfigWarnings } from "../../core/config.js"
import { machinesStateDir } from "../../core/machines-core.js"
import { doorStatus, stopDoor, type DoorView } from "../../core/machines-door-client.js"
import { configDirectory } from "../../core/server-endpoint.js"
import { createManager, machinesConfigOf, resolveWorkerSource, type ManagerOptions, type ServerSettings, type WorkerUpdate } from "../manager/index.js"

const HERE = dirname(fileURLToPath(import.meta.url))

/** The first of `candidates` that exists, relative to this file: the bundle sits in dist/, the source in machines/cli/. */
const firstExisting = (...candidates: string[]): string => candidates.map((name) => join(HERE, name)).find((file) => existsSync(file)) ?? join(HERE, candidates[0]!)

const bundledWorker = () => firstExisting("apex-machine-worker.mjs", "../../dist/apex-machine-worker.mjs")

const packageVersion = (): string => {
  for (const candidate of ["../package.json", "../../package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(join(HERE, candidate), "utf8")) as { name?: unknown; version?: unknown }
      if (parsed.name === "opencode-apex" && typeof parsed.version === "string") return parsed.version
    } catch {
      // Not this one: try the next place.
    }
  }
  return "0.0.0"
}

/** A failure the person should see as it is: exit 1. */
class CliFailure extends Error {}
/** A usage error: exit 2, with a pointer to help. */
class Usage extends Error {}

const HELP = `apex-machines: the remote machines of opencode-apex (experimental, docs/MACHINES.md).
Run it with: npx -p opencode-apex apex-machines <command>

Commands:
  list [--json]                       the machines and their state; --json is the snapshot (no secret values)
  up <name> [--provider P] [--rejoin] create (the first time) and start a machine; waits until it is online
  suspend <name>                      stop paying for a machine; its disk is kept
  destroy <name> [--yes]              delete a machine and its disk; asks on a terminal, --yes skips the question
  update <name> [--to V] [--force]    update its worker (default: the version OpenCode recommends)
  update --all [--to V] [--force]     update every online machine
  door status                         the provisioning door: state, port, public URL
  door stop                           stop the door
  worker version                      the worker version apex hands out
  worker path                         the path of that worker file
  help                                this text

Not here: door start and door rotate. They need apex's credentials store (the door's token): run them from OpenCode
with the apex_machine_door tool.

Server: --server URL, else machines.server.url in your global apex config (the flag wins). The password: machines.server.password (a
literal, { "env": NAME } or { "file": PATH }), else the OPENCODE_SERVER_PASSWORD environment variable. Never an argument.
The configured login (the password and the username) goes only to the configured server: with machines.server.url set, a
--server URL at another origin (scheme, host, port) does not get it; with no machines.server.url, a --server URL that is not
loopback (localhost, 127.x.x.x, ::1) does not get it. Those URLs get OPENCODE_SERVER_PASSWORD, when set: that variable goes
to whichever URL --server names.
Credentials: a { "cred": NAME } password, or a {{cred.NAME}} step, needs apex's credentials store, which this command
does not open: run it from OpenCode (apex_machine_up, apex_machine_suspend, apex_machine_destroy), or set the value another way.
Config: the global apex config only. A project's files are never read.

Exit codes: 0 done, 1 failure (a destroy not confirmed counts), 2 usage.`

const CRED_NEEDED = "this needs apex's credentials store, which the command line does not open: run it from OpenCode with the apex_machine_* tools, or set the value another way (a literal, or an environment variable in machines.server.password)"

interface Parsed {
  readonly command: string | undefined
  readonly positional: string[]
  readonly flags: { json: boolean; provider?: string; rejoin: boolean; yes: boolean; all: boolean; to?: string; force: boolean; server?: string; help: boolean }
}

const VALUE_FLAGS = new Set(["--provider", "--to", "--server"])
const BOOL_FLAGS = new Set(["--json", "--rejoin", "--yes", "--all", "--force", "--help", "-h"])

export function parseArgs(argv: readonly string[]): Parsed {
  const flags: Parsed["flags"] = { json: false, rejoin: false, yes: false, all: false, force: false, help: false }
  const positional: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[++index]
      if (value === undefined || value.startsWith("--")) throw new Usage(`${arg} needs a value`)
      if (arg === "--provider") flags.provider = value
      else if (arg === "--to") flags.to = value
      else flags.server = value
    } else if (BOOL_FLAGS.has(arg)) {
      if (arg === "--json") flags.json = true
      else if (arg === "--rejoin") flags.rejoin = true
      else if (arg === "--yes") flags.yes = true
      else if (arg === "--all") flags.all = true
      else if (arg === "--force") flags.force = true
      else flags.help = true
    } else if (arg.startsWith("-")) {
      throw new Usage(`unknown option ${arg}`)
    } else positional.push(arg)
  }
  const [command, ...rest] = positional
  return { command, positional: rest, flags }
}

const need = (value: string | undefined, what: string): string => {
  if (value === undefined || value === "") throw new Usage(`missing ${what}`)
  return value
}

/** The global apex config's machines block. Never a project's (projectless), never the personal file (it needs a project). */
async function machinesBlock(): Promise<ReturnType<typeof machinesConfigOf>> {
  const loaded = await withoutConfigWarnings(() =>
    loadApexConfig({ projectDir: process.cwd(), home: homedir(), projectless: true }),
  )
  return machinesConfigOf(loaded.config.machines)
}

/** Whether two addresses name the same origin (scheme, host and port). An address that does not parse is not the same one. */
const sameOrigin = (a: string, b: string): boolean => {
  try {
    const first = new URL(a)
    return first.origin !== "null" && first.origin === new URL(b).origin
  } catch {
    return false
  }
}

/** Whether a host is this machine's own: `localhost`, an IPv4 address in 127.0.0.0/8, or IPv6 `::1`. An address that does not parse is not. */
const isLoopback = (address: string): boolean => {
  let host: string
  try {
    host = new URL(address).hostname
  } catch {
    return false
  }
  if (host === "localhost" || host === "[::1]") return true
  const parts = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  return parts !== null && [parts[1]!, parts[2]!, parts[3]!].every((part) => Number(part) <= 255)
}

/**
 * Whether the configured login (password and username) may go to the address `--server` names. With a configured
 * `machines.server.url`, only that origin gets it. Without one, the address apex already has is the local server, so
 * only a loopback address gets it.
 */
export const loginGoesTo = (configuredUrl: string | undefined, flagUrl: string): boolean =>
  configuredUrl ? sameOrigin(flagUrl, configuredUrl) : isLoopback(flagUrl)

/** The server without its login (password and username): those belong to the configured server, not to another one. */
const withoutLogin = (server: ServerSettings | undefined): ServerSettings | undefined =>
  server === undefined ? undefined : (Object.fromEntries(Object.entries(server).filter(([key]) => key !== "password" && key !== "username")) as ServerSettings)

/** Where the server is and how it is reached. The password is read here, never printed. */
function serverOf(config: ReturnType<typeof machinesConfigOf>, flags: Parsed["flags"], env: NodeJS.ProcessEnv): ServerSettings {
  const configured = config.server?.password
  if (typeof configured === "object" && configured !== null && "cred" in configured) throw new CliFailure(CRED_NEEDED)
  const url = flags.server ?? config.server?.url
  if (!url) throw new CliFailure("no OpenCode server address: set machines.server.url in your global apex config, or pass --server URL")
  const password = configured === undefined ? env.OPENCODE_SERVER_PASSWORD : undefined
  return { url, ...(password ? { password } : {}) }
}

/** Steps that read a stored credential need the store, which this command never opens. */
function needsStepStore(config: ReturnType<typeof machinesConfigOf>): void {
  if (/\{\{\s*cred\./.test(JSON.stringify({ providers: config.providers, environments: config.environments }))) throw new CliFailure(CRED_NEEDED)
}

interface Built {
  readonly manager: ReturnType<typeof createManager>
  readonly config: ReturnType<typeof machinesConfigOf>
  readonly configDir: string
  readonly stateDir: string
  readonly worker: () => Promise<{ path: string; version?: string }>
}

async function build(flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<Built> {
  const loaded = await machinesBlock()
  // --server wins: the manager merges the config's server over its options, so the flag goes into the config it gets too.
  // Where the configured login may not go (see loginGoesTo), it is left out: only the environment's password is used.
  const keepLogin = flags.server === undefined || loginGoesTo(loaded.server?.url, flags.server)
  const config = flags.server ? { ...loaded, server: { ...(keepLogin ? loaded.server : withoutLogin(loaded.server)), url: flags.server } } : loaded
  const server = serverOf(config, flags, env)
  const configDir = configDirectory(env)
  const stateDir = machinesStateDir(env)
  // The server password, whichever way it came (a literal in the config, or the environment): never printed.
  const secrets = [env.OPENCODE_SERVER_PASSWORD, typeof loaded.server?.password === "string" ? loaded.server.password : undefined].filter((value): value is string => !!value)
  const redact = (text: string) => secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text)
  const worker = () => resolveWorkerSource(config.worker, { bundled: bundledWorker(), root: configDir, stateDir })
  const options: ManagerOptions = {
    config,
    root: configDir,
    workerPath: bundledWorker(),
    server,
    stateDir,
    redact,
    // Never a stored credential: the store is not opened here, so no reader is passed.
    credential: () => undefined,
    logger: (message) => process.stderr.write(`${redact(message)}\n`),
  }
  const resolved = await worker()
  return { manager: createManager({ ...options, workerPath: resolved.path }), config, configDir, stateDir, worker }
}

const pad = (text: string, width: number) => (text.length >= width ? text : text + " ".repeat(width - text.length))

async function runList(flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<void> {
  const { manager } = await build(flags, env)
  const rows = await manager.snapshot()
  if (flags.json) return void process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
  if (rows.length === 0) return void process.stdout.write("no machines configured: add environments under machines in your global apex config\n")
  const online = (row: (typeof rows)[number]) => (row.online === undefined ? "unknown" : row.online ? "online" : "offline")
  const table = [["NAME", "PROVIDER", "PHASE", "SERVER"], ...rows.map((row) => [row.name, row.provider, row.phase, online(row)])]
  const widths = table[0]!.map((_, column) => Math.max(...table.map((line) => line[column]!.length)))
  for (const line of table) process.stdout.write(`${line.map((cell, column) => pad(cell, widths[column]!)).join("  ").trimEnd()}\n`)
}

async function runUp(name: string, flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<void> {
  const { manager, config } = await build(flags, env)
  needsStepStore(config)
  const result = await manager.up(name, { ...(flags.provider === undefined ? {} : { provider: flags.provider }), rejoin: flags.rejoin })
  process.stdout.write(`${result.name}: ${result.phase} on ${result.provider}\n`)
}

async function runSuspend(name: string, flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<void> {
  const { manager, config } = await build(flags, env)
  needsStepStore(config)
  await manager.suspend(name)
  process.stdout.write(`${name}: suspended\n`)
}

async function runDestroy(name: string, flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<void> {
  const { manager, config } = await build(flags, env)
  needsStepStore(config)
  if (!flags.yes) {
    if (!process.stdin.isTTY) throw new CliFailure(`destroying ${name} needs a terminal to ask you, or --yes to confirm it`)
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const answer = await rl.question(`Destroy ${name}? Its disk is deleted and cannot be undone. [y/N] `)
      if (!/^y(es)?$/i.test(answer.trim())) throw new CliFailure(`${name} is kept: it was not destroyed`)
    } finally {
      rl.close()
    }
  }
  await manager.destroy(name)
  process.stdout.write(`${name}: destroyed\n`)
}

const updateLine = (answer: WorkerUpdate): string =>
  answer.state === "up-to-date"
    ? `${answer.machine}: already up to date (version ${answer.version}), nothing to do`
    : `${answer.machine}: updating to ${answer.version} (${answer.state})`

async function runUpdate(name: string | undefined, flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<void> {
  if (flags.all && name !== undefined) throw new Usage("give a machine name or --all, not both")
  if (!flags.all && name === undefined) throw new Usage("update needs a machine name, or --all")
  const { manager, config } = await build(flags, env)
  needsStepStore(config)
  const options = { ...(flags.to === undefined ? {} : { version: flags.to }), mode: flags.force ? ("force" as const) : ("drain" as const) }
  if (name !== undefined) return void process.stdout.write(`${updateLine(await manager.updateWorker(name, options))}\n`)
  const online = (await manager.snapshot()).filter((row) => row.online === true)
  if (online.length === 0) return void process.stdout.write("no online machine to update\n")
  let failed = 0
  for (const row of online) {
    try {
      process.stdout.write(`${updateLine(await manager.updateWorker(row.name, options))}\n`)
    } catch (error) {
      failed++
      process.stdout.write(`${row.name}: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  if (failed > 0) throw new CliFailure(`${failed} of ${online.length} machine(s) did not update`)
}

const doorLines = (view: DoorView) => [
  `state: ${view.state}`,
  `port: ${view.port ?? "-"}`,
  `public URL: ${view.publicUrl ?? view.route ?? "-"}`,
  `restarts: ${view.restarts}`,
  ...(view.lastError ? [`last error: ${view.lastError}`] : []),
]

async function runDoor(action: string | undefined, flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<void> {
  if (action === "start" || action === "rotate")
    throw new Usage(`door ${action} is not a command-line command: it needs apex's credentials store (the door's token). Run it from OpenCode with apex_machine_door.`)
  if (action !== "status" && action !== "stop") throw new Usage("door needs status or stop")
  const options = { version: packageVersion() }
  if (action === "status") {
    const view = await doorStatus(options)
    if (view.state === "daemon-down") return void process.stdout.write("the apex daemon is not running: the door lives in it, so nothing is started or shown\n")
    return void process.stdout.write(`${doorLines(view).join("\n")}\n`)
  }
  const view = await stopDoor(options)
  process.stdout.write(`${doorLines(view).join("\n")}\n`)
}

async function runWorker(action: string | undefined, flags: Parsed["flags"], env: NodeJS.ProcessEnv): Promise<void> {
  if (action !== "version" && action !== "path") throw new Usage("worker needs version or path")
  // The worker needs no server: only the configuration and the worker file.
  const config = await machinesBlock()
  const source = await resolveWorkerSource(config.worker, { bundled: bundledWorker(), root: configDirectory(env), stateDir: machinesStateDir(env) })
  process.stdout.write(`${action === "path" ? source.path : source.version ?? "unknown"}\n`)
}

/** Runs one command; returns the exit code. Every text it writes is free of secret values. */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const parsed = parseArgs(argv)
    const { command, positional, flags } = parsed
    if (flags.help || command === undefined || command === "help") {
      process.stdout.write(`${HELP}\n`)
      return command === undefined && !flags.help ? 2 : 0
    }
    switch (command) {
      case "list":
        if (positional.length > 0) throw new Usage("list takes no name")
        await runList(flags, env)
        return 0
      case "up":
        await runUp(need(positional[0], "machine name"), flags, env)
        return 0
      case "suspend":
        await runSuspend(need(positional[0], "machine name"), flags, env)
        return 0
      case "destroy":
        await runDestroy(need(positional[0], "machine name"), flags, env)
        return 0
      case "update":
        await runUpdate(positional[0], flags, env)
        return 0
      case "door":
        await runDoor(positional[0], flags, env)
        return 0
      case "worker":
        await runWorker(positional[0], flags, env)
        return 0
      default:
        throw new Usage(`unknown command ${command}`)
    }
  } catch (error) {
    if (error instanceof Usage) {
      process.stderr.write(`apex-machines: ${error.message}. Run apex-machines help.\n`)
      return 2
    }
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`apex-machines: ${message}\n`)
    return 1
  }
}

if (process.argv[1] && (process.argv[1] === fileURLToPath(import.meta.url) || /apex-machines(\.mjs)?$/.test(process.argv[1]))) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
