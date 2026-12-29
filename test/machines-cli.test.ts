/**
 * The machines command line (machines/cli/main.ts, dist/apex-machines.mjs): the built bundle run with node, against a fake
 * OpenCode server on localhost and exec steps (no provider is called). Checks the commands, the exit codes, that no secret
 * value is printed, the destroy question without a terminal, the update answers, and the configurations it refuses.
 * Run: bun test/machines-cli.test.ts (it builds the bundle first). Unofficial: not affiliated with or supported by OpenCode.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { loginGoesTo } from "../machines/cli/main"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const DIST = join(APEX, "dist", "apex-machines.mjs")

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

const JOIN_CANARY = "JOIN-CANARY-5d1e"
const PASSWORD_CANARY = "PW-CANARY-8c4f"

// The bundle is built from this checkout, so the test never runs a stale one.
const built = Bun.spawnSync(["node", join(APEX, "scripts", "build-machines-cli.mjs")], { cwd: APEX, stdout: "pipe", stderr: "pipe" })
check("the command line bundle builds", built.exitCode === 0 && existsSync(DIST), built.stderr.toString().slice(0, 300))

// -- the fake OpenCode server -----------------------------------------------------------------------------------------

/** Machines the server knows: name -> status. Creating one adds it online, deleting removes it. */
const known = new Map<string, string>([["stuck", "online"], ["gone", "offline"]])
const requests: string[] = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    requests.push(`${request.method} ${url.pathname}`)
    const expected = `Basic ${Buffer.from(`opencode:${PASSWORD_CANARY}`).toString("base64")}`
    if (request.headers.get("authorization") !== expected) return Response.json({ message: "unauthorized" }, { status: 401 })
    const text = await request.text()
    const body = (text ? JSON.parse(text) : {}) as { version?: string; mode?: string }
    if (request.method === "GET" && url.pathname === "/api/experimental/machine")
      return Response.json({ data: [...known].map(([id, type]) => ({ id, status: { type } })) })
    if (request.method === "POST" && url.pathname === "/api/experimental/machine") {
      const name = (JSON.parse(text) as { name: string }).name
      known.set(name, "online")
      return Response.json({ data: { name, join: JOIN_CANARY, expires: Date.now() + 300_000, reach: [] } })
    }
    const machine = /^\/api\/experimental\/machine\/([a-z0-9-]+)(\/update)?$/.exec(url.pathname)
    if (machine && request.method === "DELETE") {
      known.delete(machine[1]!)
      return Response.json({ data: {} })
    }
    if (machine && request.method === "POST" && machine[2]) {
      const name = machine[1]!
      if (body.version !== undefined && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(body.version)) return Response.json({ message: "invalid version" }, { status: 400 })
      if (name === "stuck") return Response.json({ message: "the worker is running a command" }, { status: 409 })
      if (known.get(name) === "offline" || name === "gone") return Response.json({ message: "machine is offline" }, { status: 503 })
      if (body.version === "0.2.0") return Response.json({ data: { machine: name, version: "0.2.0", state: "up-to-date" } })
      return Response.json({ data: { machine: name, version: body.version ?? "0.2.0", state: "downloading", runningProcesses: 0 } })
    }
    return Response.json({ message: "not found" }, { status: 404 })
  },
})
const url = `http://127.0.0.1:${server.port}`

// -- a sandbox: the config folder, the state folder and the daemon's folder are throwaway -------------------------------

const sandbox = mkdtempSync(join(tmpdir(), "apex-machines-cli-"))
const configHome = join(sandbox, "config")
const stateHome = join(sandbox, "state")
const home = join(sandbox, "home")
const daemonHome = join(sandbox, "daemon")
for (const folder of [join(configHome, "opencode"), stateHome, home, daemonHome]) mkdirSync(folder, { recursive: true })
const configFile = join(configHome, "opencode", "opencode-apex.jsonc")

const exec = (command: string) => ({ exec: [command] })
const providers = {
  p: { create: exec("true"), connect: exec("true"), suspend: exec("true"), destroy: exec("true") },
  q: { create: exec("true"), connect: exec("true"), suspend: exec("true"), destroy: exec("true") },
}
const writeConfig = (machines: Record<string, unknown>) => writeFileSync(configFile, JSON.stringify({ machines }, null, 2))
const baseMachines = () => ({
  server: { url },
  providers,
  environments: { build1: { provider: "p" }, stuck: { provider: "p" }, gone: { provider: "p" } },
})
writeConfig(baseMachines())

/** The environment of a run: the throwaway folders, and the password from the environment (never an argument). */
const childEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^OPENCODE_CONFIG|^OPENCODE_SERVER|^APEX_/.test(key)) env[key] = value
  return {
    ...env,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    HOME: home,
    APEX_DAEMON_HOME: daemonHome,
    OPENCODE_SERVER_PASSWORD: PASSWORD_CANARY,
    ...extra,
  }
}

/** One run of the bundle. stdin is never a terminal: the destroy question is refused unless --yes. */
const cli = async (args: string[], extra: Record<string, string> = {}) => {
  const proc = Bun.spawn(["node", DIST, ...args], { env: childEnv(extra), stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: sandbox })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  const code = await proc.exited
  return { code, out, err, both: out + err }
}

const noSecret = (text: string) => !text.includes(JOIN_CANARY) && !text.includes(PASSWORD_CANARY)

if (built.exitCode === 0) {
  console.log("Usage and help")
  {
    const help = await cli(["help"])
    check("help exits 0 and names the npx form", help.code === 0 && help.out.includes("npx -p opencode-apex apex-machines"), help.code)
    check("help says door start and rotate are not here", help.out.includes("door start") && help.out.includes("apex_machine_door"))
    check("help says the --server flag wins over the config", help.out.includes("--server URL, else machines.server.url") && help.out.includes("the flag wins"))
    check("help names the exit codes", help.out.includes("Exit codes: 0 done, 1 failure") && help.out.includes("2 usage"))
    check("no command prints help and exits 2", (await cli([])).code === 2)
    check("an unknown command exits 2", (await cli(["launch"])).code === 2)
    check("an unknown option exits 2 (a password is never an argument)", (await cli(["list", "--password", PASSWORD_CANARY])).code === 2)
    check("up without a name exits 2", (await cli(["up"])).code === 2)
    check("door start is refused on the command line with exit 2", (await cli(["door", "start"])).code === 2)
    check("update with a name and --all exits 2", (await cli(["update", "build1", "--all"])).code === 2)
  }

  console.log("Server address and password")
  {
    writeConfig({ providers, environments: {} })
    const none = await cli(["list"])
    check("no server address: exit 1, said plainly", none.code === 1 && none.err.includes("no OpenCode server address"), none.err)
    const viaArg = await cli(["list", "--server", url, "--json"])
    check("--server gives the address; the password comes from the environment", viaArg.code === 0, viaArg.err)
    writeConfig({ ...baseMachines(), server: { url: "http://127.0.0.1:1" } })
    // `update stuck` is answered (409) only by the fake server: the reason shows which address was asked.
    const flagWins = await cli(["update", "stuck", "--server", url])
    check("--server wins over machines.server.url in the config: the server it names answers, with the environment's password", flagWins.code === 1 && flagWins.err.includes("refused the update") && noSecret(flagWins.both), flagWins.both.slice(0, 300))
    const configOnly = await cli(["update", "stuck"])
    check("without --server the config address is used: the bogus address does not answer", configOnly.code === 1 && !configOnly.err.includes("refused the update") && noSecret(configOnly.both), configOnly.both.slice(0, 300))
    writeConfig({ ...baseMachines(), server: { url, password: { cred: "machines-server" } } })
    const cred = await cli(["list"])
    check("a { cred } password: exit 1 and the credentials store is named", cred.code === 1 && cred.err.includes("credentials store"), cred.err)
    writeConfig({ ...baseMachines(), providers: { p: { create: { http: { url: "{{cred.api-token}}" } }, connect: exec("true") } } })
    const step = await cli(["up", "build1"])
    check("a {{cred.NAME}} step: exit 1 and the store is named, nothing is started", step.code === 1 && step.err.includes("credentials store") && !requests.some((line) => line.startsWith("POST /api/experimental/machine") && line.endsWith("machine")), step.err)
    writeConfig(baseMachines())
  }

  console.log("list and up")
  {
    const before = await cli(["list"])
    check("list shows the configured machines and exits 0", before.code === 0 && before.out.includes("build1") && before.out.includes("configured"), before.out)
    const json = await cli(["list", "--json"])
    const rows = JSON.parse(json.out) as Array<{ name: string; phase: string; online?: boolean; bindingKeys: string[] }>
    check("list --json is the snapshot: names, phases, no values", json.code === 0 && rows.some((row) => row.name === "build1") && noSecret(json.both), json.out.slice(0, 200))
    const up = await cli(["up", "build1", "--provider", "q"])
    check("up with --provider starts the machine on that provider", up.code === 0 && up.out.includes("build1: connected on q"), up.both)
    check("up prints no join string and no password", noSecret(up.both), up.both)
    const mismatch = await cli(["up", "build1", "--provider", "p"])
    check("up on another provider than the machine's is refused: exit 1", mismatch.code === 1 && mismatch.err.includes("already exists on provider q"), mismatch.err)
    const after = JSON.parse((await cli(["list", "--json"])).out) as Array<{ name: string; phase: string; online?: boolean }>
    const row = after.find((item) => item.name === "build1")
    check("after up: connected and online", row?.phase === "connected" && row?.online === true, row)
  }

  console.log("destroy")
  {
    const refused = await cli(["destroy", "build1"])
    check("destroy without a terminal refuses unless --yes: exit 1", refused.code === 1 && refused.err.includes("--yes"), refused.both)
    check("the refused destroy keeps the machine", known.has("build1"))
    const gone = await cli(["destroy", "nobody", "--yes"])
    check("destroy of a machine that does not exist: exit 1", gone.code === 1 && gone.err.includes("does not exist"), gone.err)
    const done = await cli(["destroy", "build1", "--yes"])
    check("destroy --yes works: exit 0, the machine is forgotten on the server", done.code === 0 && done.out.includes("build1: destroyed") && !known.has("build1"), done.both)
  }

  console.log("update")
  {
    await cli(["up", "build1"])
    const newer = await cli(["update", "build1", "--to", "1.0.0"])
    check("update to a newer version: exit 0, the state is printed", newer.code === 0 && newer.out.includes("updating to 1.0.0 (downloading)"), newer.both)
    const same = await cli(["update", "build1", "--to", "0.2.0"])
    check("update to the version it already runs: already up to date", same.code === 0 && same.out.includes("already up to date"), same.both)
    const badVersion = await cli(["update", "build1", "--to", "not-a-version"])
    check("an invalid version is refused by the server: exit 1, 400 said", badVersion.code === 1 && badVersion.err.includes("invalid version"), badVersion.both)
    const refusing = await cli(["update", "stuck"])
    check("a worker that refuses (409): exit 1 with its reason", refusing.code === 1 && refusing.err.includes("refused the update") && refusing.err.includes("running a command"), refusing.both)
    const offline = await cli(["update", "gone"])
    check("an offline machine (503): exit 1 with the offline message", offline.code === 1 && offline.err.includes("offline or did not answer"), offline.both)
    const all = await cli(["update", "--all"])
    check("update --all: updates the online machines and fails when one refuses", all.code === 1 && all.out.includes("build1") && all.err.includes("1 of 2 machine(s) did not update"), all.both)
    check("update output carries no secret", noSecret(all.both) && noSecret(refusing.both))
  }

  console.log("door and worker")
  {
    const status = await cli(["door", "status"])
    check("door status with no daemon: exit 0, said plainly, nothing started", status.code === 0 && status.out.includes("not running"), status.both)
    const stop = await cli(["door", "stop"])
    check("door stop with no daemon: exit 1 with the daemon named", stop.code === 1 && stop.err.includes("daemon"), stop.both)
    const version = await cli(["worker", "version"])
    check("worker version prints a version", version.code === 0 && /^\d+\.\d+\.\d+/.test(version.out.trim()), version.both)
    const path = await cli(["worker", "path"])
    check("worker path prints an existing file", path.code === 0 && existsSync(path.out.trim()), path.both)
  }

  console.log("the configured login and another server")
  {
    // Two fake servers that only record the Authorization header they receive: the configured one and another origin.
    const CONFIGURED_PASSWORD = "CONFIGURED-PW-7a2b"
    const seen: Record<"configured" | "other", Array<string | null>> = { configured: [], other: [] }
    const recorder = (name: "configured" | "other") =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          seen[name].push(request.headers.get("authorization"))
          return Response.json({ data: [] })
        },
      })
    const configuredServer = recorder("configured")
    const otherServer = recorder("other")
    const configuredUrl = `http://127.0.0.1:${configuredServer.port}`
    const otherUrl = `http://127.0.0.1:${otherServer.port}`
    const basic = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
    try {
      writeConfig({ ...baseMachines(), server: { url: configuredUrl, password: CONFIGURED_PASSWORD } })
      const foreign = await cli(["list", "--server", otherUrl, "--json"])
      check("--server at another origin: the configured password is not sent to it", seen.other.length > 0 && !seen.other.includes(basic(CONFIGURED_PASSWORD)), seen.other)
      check("--server at another origin: the environment's password is sent instead", seen.other.length > 0 && seen.other.every((header) => header === basic(PASSWORD_CANARY)), seen.other)
      check("--server at another origin: the configured server is not asked", seen.configured.length === 0, seen.configured.length)
      check("--server at another origin: the configured password is not printed", !foreign.both.includes(CONFIGURED_PASSWORD), foreign.both.slice(0, 200))
      seen.other.length = 0
      await cli(["list", "--server", otherUrl, "--json"], { OPENCODE_SERVER_PASSWORD: "" })
      check("--server at another origin with no environment password: no Authorization is sent", seen.other.length > 0 && seen.other.every((header) => header === null), seen.other)
      seen.configured.length = 0
      await cli(["list", "--server", configuredUrl, "--json"])
      check("--server at the configured origin: the configured password is sent", seen.configured.length > 0 && seen.configured.every((header) => header === basic(CONFIGURED_PASSWORD)), seen.configured)
    } finally {
      configuredServer.stop(true)
      otherServer.stop(true)
      writeConfig(baseMachines())
    }
  }

  console.log("the login with no configured address")
  {
    // With no machines.server.url, the address apex already has is the local server: the configured login goes to a loopback --server only.
    const pure: Array<[string | undefined, string, boolean]> = [
      [undefined, "http://127.0.0.1:9", true],
      [undefined, "http://127.200.0.1:9", true],
      [undefined, "http://localhost:9", true],
      [undefined, "http://[::1]:9", true],
      [undefined, "http://192.168.1.10:9", false],
      [undefined, "https://example.com", false],
      [undefined, "not a url", false],
      ["http://127.0.0.1:1", "http://127.0.0.1:1", true],
      ["http://127.0.0.1:1", "http://127.0.0.1:2", false],
      ["http://127.0.0.1:1", "http://localhost:1", false],
    ]
    const wrong = pure.filter(([configured, flag, expected]) => loginGoesTo(configured, flag) !== expected)
    check("loginGoesTo: the loopback, other-host and other-origin cases", wrong.length === 0, wrong)

    const CONFIGURED_PASSWORD = "UNSET-URL-PW-1c9d"
    const basic = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
    const loopbackSeen: Array<string | null> = []
    const loopback = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        loopbackSeen.push(request.headers.get("authorization"))
        return Response.json({ data: [] })
      },
    })
    // Another address of this machine, when it has one: the test never reaches beyond it.
    const lanAddress = Object.values(networkInterfaces()).flat().find((item) => item?.family === "IPv4" && !item.internal)?.address
    const lanSeen: Array<string | null> = []
    const lan =
      lanAddress === undefined
        ? undefined
        : Bun.serve({
            hostname: "0.0.0.0",
            port: 0,
            fetch(request) {
              lanSeen.push(request.headers.get("authorization"))
              return Response.json({ data: [] })
            },
          })
    try {
      writeConfig({ providers, environments: {}, server: { password: CONFIGURED_PASSWORD } })
      const local = await cli(["list", "--server", `http://127.0.0.1:${loopback.port}`, "--json"])
      check("no configured URL, --server loopback: the configured password is sent", local.code === 0 && loopbackSeen.length > 0 && loopbackSeen.every((header) => header === basic(CONFIGURED_PASSWORD)), loopbackSeen)
      if (lan === undefined || lanAddress === undefined) {
        console.log("  - no non-loopback IPv4 address on this machine: the other-host case is checked through loginGoesTo only")
      } else {
        const other = await cli(["list", "--server", `http://${lanAddress}:${lan.port}`, "--json"])
        check("no configured URL, --server another host: the configured password is not sent", other.code === 0 && lanSeen.length > 0 && !lanSeen.includes(basic(CONFIGURED_PASSWORD)), lanSeen)
        check("no configured URL, --server another host: the environment's password is sent instead", lanSeen.length > 0 && lanSeen.every((header) => header === basic(PASSWORD_CANARY)), lanSeen)
        check("no configured URL, --server another host: the configured password is not printed", !other.both.includes(CONFIGURED_PASSWORD), other.both.slice(0, 200))
        lanSeen.length = 0
        await cli(["list", "--server", `http://${lanAddress}:${lan.port}`, "--json"], { OPENCODE_SERVER_PASSWORD: "" })
        check("no configured URL, --server another host, no environment password: no Authorization is sent", lanSeen.length > 0 && lanSeen.every((header) => header === null), lanSeen)
      }
    } finally {
      loopback.stop(true)
      lan?.stop(true)
      writeConfig(baseMachines())
    }
  }
}

rmSync(sandbox, { recursive: true, force: true })
server.stop(true)
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
