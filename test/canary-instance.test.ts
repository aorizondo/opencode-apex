/**
 * Canary instance driver (core/canary-instance.ts): spawn arguments and env, basic auth, readiness,
 * the run protocol (session, prompt, idle polling, tokens, done-when), failure paths that clean up,
 * the live-server refusal and closeAllInstances. All deps are fakes: nothing is spawned.
 * Run: bun test/canary-instance.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const I = await import(`${APEX}/core/canary-instance.ts`)
const C = await import(`${APEX}/core/canary.ts`)
const L = await import(`${APEX}/core/metrics-ledger.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const task = { id: "fix-typo", prompt: "Fix the typo.", doneWhen: "true", expected: "fixed" }

interface Options {
  port?: number
  readyAfter?: number
  idleAfter?: number
  doneWhenCode?: number
  dieOnKill?: boolean
  exitAtSpawn?: number
  /** Parent files the fake disk holds (path → text). */
  parentFiles?: Record<string, string>
}

/** Fake deps: a fake clock, a fake server answering the routes of the brief, recorded calls. */
function fakeDeps(options: Options = {}) {
  const rec = {
    spawned: [] as { command: string; args: readonly string[]; env: Record<string, string> }[],
    requests: [] as { method: string; url: string; headers: Record<string, string>; body?: string }[],
    killed: [] as string[],
    removed: [] as string[],
    made: [] as string[],
    execs: [] as { command: string; cwd: string }[],
    written: [] as { path: string; content: string; mode: number }[],
  }
  let clock = 1_000_000
  let exitCode: number | null = null
  let seq = 0
  let infoCalls = 0
  let idlePolls = 0
  const deps = {
    spawn(command: string, args: readonly string[], spawnOptions: { env: Record<string, string> }) {
      rec.spawned.push({ command, args, env: spawnOptions.env })
      if (options.exitAtSpawn !== undefined) exitCode = options.exitAtSpawn
      return {
        kill(signal?: string) {
          rec.killed.push(signal ?? "SIGTERM")
          if (options.dieOnKill !== false) exitCode = 0
          return true
        },
        exitCode: () => exitCode,
      }
    },
    async fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
      rec.requests.push({ method: init.method, url, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) })
      const path = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "")
      const json = (value: unknown, status = 200) => ({ status, json: async () => value })
      if (path === "/api/info") return json({}, ++infoCalls > (options.readyAfter ?? 0) ? 200 : 503)
      if (path === "/api/session" && init.method === "POST") return json({ id: "ses_1" })
      if (path === "/api/session/ses_1/prompt") return json({})
      if (path.startsWith("/api/session/ses_1/message?limit=1")) return json([{ type: ++idlePolls >= (options.idleAfter ?? 1) ? "idle" : "user" }])
      if (path.startsWith("/api/session/ses_1/message?limit=500"))
        return json([{ type: "assistant", tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 5, write: 0 } }, cost: 0.02 }])
      return json({}, 404)
    },
    async exec(command: string, cwd: string) {
      rec.execs.push({ command, cwd })
      return { code: options.doneWhenCode ?? 0 }
    },
    freePort: async () => options.port ?? 45123,
    makeDir(prefix: string) {
      const dir = `/fake/${prefix}${++seq}`
      rec.made.push(dir)
      return dir
    },
    removeDir: (dir: string) => void rec.removed.push(dir),
    readFile: (path: string) => options.parentFiles?.[path],
    writeFile: (path: string, content: string, mode: number) => void rec.written.push({ path, content, mode }),
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
    env: {
      PATH: "/bin",
      XDG_CONFIG_HOME: "/cfg",
      OPENCODE_PASSWORD: "stale",
      OPENCODE_PORT: "5000",
      OPENCODE_SERVER_PORT: "5001",
      OPENCODE_SERVER_PASSWORD: "parent-server-pw",
      OPENCODE_CONFIG: "/parent/opencode.json",
      HOME: "/home/x",
    } as Record<string, string | undefined>,
    password: () => "pw-test",
  }
  return { deps, rec }
}

const options = { binary: "opencode", live: { ports: [4096], dirs: ["/home/x/.local/share/opencode"] }, readyTimeoutMs: 5_000, runTimeoutMs: 60_000, pollMs: 2_000, doneWhenTimeoutMs: 1_000 }

// --- Spawn, env and auth ----------------------------------------------------

{
  const { deps, rec } = fakeDeps({ idleAfter: 1 })
  const factory = I.instanceFactory(deps, options)
  const instance = await factory("p/m1")
  const spawn = rec.spawned[0]!
  check("spawns opencode serve on the chosen host and port", spawn.command === "opencode" && spawn.args.join(" ") === "serve --hostname 127.0.0.1 --port 45123", spawn)
  check("temp XDG dirs for data, state and cache", spawn.env.XDG_DATA_HOME === rec.made[0] && spawn.env.XDG_STATE_HOME === rec.made[1] && spawn.env.XDG_CACHE_HOME === rec.made[2], spawn.env)
  check("server password is set for the instance", spawn.env.OPENCODE_SERVER_PASSWORD === "pw-test")
  check("parent OPENCODE_PASSWORD does not leak in", spawn.env.OPENCODE_PASSWORD === undefined)
  check("XDG_CONFIG_HOME is a temp dir, not the parent's", spawn.env.XDG_CONFIG_HOME === rec.made[3] && spawn.env.XDG_CONFIG_HOME !== "/cfg", spawn.env)
  check("parent OPENCODE_PORT and OPENCODE_SERVER_* do not leak in", spawn.env.OPENCODE_PORT === undefined && spawn.env.OPENCODE_SERVER_PORT === undefined && spawn.env.OPENCODE_SERVER_PASSWORD === "pw-test")
  check("parent OPENCODE_CONFIG does not leak in", spawn.env.OPENCODE_CONFIG === undefined)
  check("other parent env (PATH, HOME) is inherited", spawn.env.PATH === "/bin" && spawn.env.HOME === "/home/x")
  const auth = rec.requests[0]!.headers.Authorization
  check("readiness uses basic auth as user opencode", auth === `Basic ${Buffer.from("opencode:pw-test").toString("base64")}`, auth)
  await instance.close()
}

// --- Full run protocol ------------------------------------------------------

{
  const { deps, rec } = fakeDeps({ idleAfter: 2 })
  const ledger = (await import("node:fs")).mkdtempSync((await import("node:os")).tmpdir() + "/apex-canary-driver-")
  const out = await C.runCanary({ tasks: [task], models: ["p/m1"], factory: I.instanceFactory(deps, options), ledgerDir: ledger, confirm: true, liveServer: false, now: () => 1 })
  const row = out.rows[0]
  check("a passing run is recorded as passed", row?.passed === true, out.rows)
  const create = rec.requests.find((r) => r.method === "POST" && r.url.endsWith("/api/session"))
  const body = JSON.parse(create?.body ?? "{}")
  check("session is a build session with the model and a fresh workdir", body.agent === "build" && body.model.providerID === "p" && body.model.id === "m1" && body.location.directory === rec.execs[0]?.cwd, body)
  const prompt = rec.requests.find((r) => r.url.endsWith("/prompt"))
  check("the task prompt is sent verbatim", JSON.parse(prompt?.body ?? "{}").text === "Fix the typo.")
  check("done-when runs in the session workdir", rec.execs[0]?.command === "true" && rec.execs[0]?.cwd.includes("apex-canary-work-"), rec.execs)
  check("minutes come from the fake clock", (row?.minutes ?? 0) > 0, row)
  const line = L.readLedger(ledger).find((l: { t: string }) => l.t === "canary")
  check("tokens and cost reach the canary line", line?.tokens?.input === 100 && line?.costUSD === 0.02, line)
  check("instance and workdir dirs are removed on close", rec.removed.includes(rec.made[0]!) && rec.removed.some((d) => d.includes("apex-canary-work-")), rec.removed)
  check("close stops the server with SIGTERM", rec.killed[0] === "SIGTERM", rec.killed)
}

{
  const { deps } = fakeDeps({ doneWhenCode: 1, idleAfter: 1 })
  const out = await C.runCanary({ tasks: [task], models: ["p/m1"], factory: I.instanceFactory(deps, options), ledgerDir: (await import("node:fs")).mkdtempSync((await import("node:os")).tmpdir() + "/apex-canary-driver-"), confirm: true, liveServer: false, now: () => 1 })
  check("a failing done-when is recorded as not passed", out.rows[0]?.passed === false, out.rows)
}

// --- Failure paths clean up ------------------------------------------------

{
  const { deps, rec } = fakeDeps({ readyAfter: Number.POSITIVE_INFINITY })
  let error = ""
  try {
    await I.instanceFactory(deps, options)("p/m1")
  } catch (e) {
    error = String(e)
  }
  check("a server that never answers fails readiness", error.includes("not ready in time"), error)
  check("failed readiness kills the server and removes the dirs", rec.killed.includes("SIGTERM") && rec.removed.length === 4, { killed: rec.killed, removed: rec.removed })
}

{
  const { deps, rec } = fakeDeps({ exitAtSpawn: 1 })
  let error = ""
  try {
    await I.instanceFactory(deps, options)("p/m1")
  } catch (e) {
    error = String(e)
  }
  check("an instance that exits before ready is reported", error.includes("exited (1)"), error)
  check("early exit removes the dirs", rec.removed.length === 4, rec.removed)
}

{
  const { deps, rec } = fakeDeps({ idleAfter: Number.POSITIVE_INFINITY })
  const out = await C.runCanary({ tasks: [task], models: ["p/m1"], factory: I.instanceFactory(deps, { ...options, runTimeoutMs: 5_000 }), ledgerDir: (await import("node:fs")).mkdtempSync((await import("node:os")).tmpdir() + "/apex-canary-driver-"), confirm: true, liveServer: false, now: () => 1 })
  check("a run that never goes idle is recorded as not passed", out.rows[0]?.passed === false, out.rows)
  check("and the instance is still cleaned up", rec.killed.length === 1 && rec.removed.length >= 4, { killed: rec.killed, removed: rec.removed })
}

{
  const { deps, rec } = fakeDeps({ port: 4096 })
  let error = ""
  try {
    await I.instanceFactory(deps, options)("p/m1")
  } catch (e) {
    error = String(e)
  }
  check("refuses the live server's port", error.includes("live server's") && rec.spawned.length === 0, error)
  check("refusal leaves no dirs behind", rec.removed.length === 4, rec.removed)
}

// --- Isolated config and auth (fake parent files) -----------------------------

{
  const parentFiles = {
    "/cfg/opencode/opencode.json": JSON.stringify({ plugin: ["evil-plugin"], mcp: { x: { type: "local" } }, provider: { p: { models: { m1: {} } } } }),
    "/home/x/.local/share/opencode/auth.json": JSON.stringify({ p: { type: "api", key: "fake-key-for-test" } }),
  }
  const { deps, rec } = fakeDeps({ idleAfter: 1, parentFiles })
  const instance = await I.instanceFactory(deps, { ...options, live: { ports: [4096], dirs: ["/data/opencode"] } })("p/m1")
  const spawn = rec.spawned[0]!
  const configWrite = rec.written.find((w) => w.path === `${rec.made[3]}/opencode/opencode.json`)
  const config = JSON.parse(configWrite?.content ?? "null")
  check("instance config is written into the temp config dir, 0600", configWrite !== undefined && configWrite.mode === 0o600, rec.written)
  check("instance config keeps the parent provider section only", config !== null && JSON.stringify(config.provider) === JSON.stringify({ p: { models: { m1: {} } } }) && Object.keys(config).join() === "provider", config)
  check("instance config has no plugins and no MCP servers", !configWrite?.content.includes("evil-plugin") && !configWrite?.content.includes("mcp"), configWrite?.content)
  const authWrite = rec.written.find((w) => w.path === `${rec.made[0]}/opencode/auth.json`)
  check("parent auth copied into the instance data dir, 0600", authWrite?.content === parentFiles["/home/x/.local/share/opencode/auth.json"] && authWrite.mode === 0o600, rec.written)
  check("instance XDG_DATA_HOME points at that data dir", spawn.env.XDG_DATA_HOME === rec.made[0], spawn.env)
  check("auth copy is not removed before close", !rec.removed.some((d) => d.endsWith("auth.json")), rec.removed)
  await instance.close()
  check("auth copy is deleted on close", rec.removed.includes(`${rec.made[0]}/opencode/auth.json`), rec.removed)
}

{
  // No parent config and no auth file: the instance config has no provider, and no auth copy is written.
  const { deps, rec } = fakeDeps({ idleAfter: 1 })
  const instance = await I.instanceFactory(deps, options)("p/m1")
  const config = rec.written.find((w) => w.path.endsWith("opencode.json"))
  check("no parent config: instance config is empty", config?.content.trim() === "{}", config)
  check("no parent auth: nothing copied", !rec.written.some((w) => w.path.endsWith("auth.json")), rec.written)
  await instance.close()
}

check("instanceConfigOf: unparsable parent config gives no provider", I.instanceConfigOf("{ not json") === "{}\n")
check("instanceEnvOf: drops OPENCODE_CONFIG_* and server vars, keeps the rest", (() => {
  const out = I.instanceEnvOf({ OPENCODE_CONFIG_DIR: "/x", OPENCODE_CONFIG_CONTENT: "{}", OPENCODE_SERVER_HOST: "h", OPENCODE_PORT: "1", OPENCODE_PASSWORD: "p", PATH: "/bin", UNSET: undefined })
  return Object.keys(out).join() === "PATH"
})())
check("parentFileOf follows XDG_CONFIG_HOME, else ~/.config", I.parentFileOf({ XDG_CONFIG_HOME: "/c" }, "XDG_CONFIG_HOME", ".config", "opencode.json", "/h") === "/c/opencode/opencode.json" && I.parentFileOf({}, "XDG_CONFIG_HOME", ".config", "opencode.json", "/h") === "/h/.config/opencode/opencode.json")

{
  const { deps, rec } = fakeDeps()
  let error = ""
  try {
    await I.instanceFactory(deps, options)("not-a-model")
  } catch (e) {
    error = String(e)
  }
  check("a model without provider is refused before spawning", error.includes("provider/model") && rec.spawned.length === 0, error)
}

// --- Live-server guard ------------------------------------------------------

const live = { ports: [4096], dirs: ["/home/x/.local/share/opencode"] }
let overlap = ""
try {
  I.assertIsolated(45000, ["/home/x/.local/share/opencode/storage"], live)
} catch (e) {
  overlap = String(e)
}
check("a dir inside the live data dir is refused", overlap.includes("overlaps"), overlap)
check("a fresh temp dir passes the guard", (() => {
  try {
    I.assertIsolated(45000, ["/tmp/apex-canary-data-1"], live)
    return true
  } catch {
    return false
  }
})())
check("a parent of the live dir is refused too", (() => {
  try {
    I.assertIsolated(45000, ["/home/x/.local"], live)
    return false
  } catch {
    return true
  }
})())

const env = I.liveServerOf({ OPENCODE_SERVER_PORT: "5000", XDG_DATA_HOME: "/data" }, "/home/x")
check("live ports include the env port and the default", env.ports.includes(5000) && env.ports.includes(4096), env)
check("live dirs follow XDG_DATA_HOME and the defaults", env.dirs.includes("/data/opencode") && env.dirs.includes("/home/x/.local/state/opencode") && env.dirs.includes("/home/x/.cache/opencode"), env)

// --- closeAllInstances ------------------------------------------------------

{
  const { deps, rec } = fakeDeps({ idleAfter: 1 })
  await I.instanceFactory(deps, options)("p/m1")
  await I.closeAllInstances()
  check("closeAllInstances stops the running instances", rec.killed.length === 1 && rec.removed.length === 4, { killed: rec.killed, removed: rec.removed })
}

console.log(`\n${passed} ✓  ${failed} ✗`)
if (failed) process.exit(1)
