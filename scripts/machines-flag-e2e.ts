// Proves what happens when apex turns on OpenCode's experimental.machines flag by itself (docs/HOST-FLAGS.md, "The one
// exception: machines"). Scenarios A to F run against real OpenCode servers (2.7.0 or later), each with its own configuration,
// data, state, cache, home and project folders under one throwaway folder, on 127.0.0.1 and a free port. The model is a fake
// one in this process. apex is loaded from the isolated global opencode.json, as a person loads it. It never reads or changes the
// developer's OpenCode. One PASS or FAIL line per check; exit 0 only when every check passes. Unofficial: not affiliated with OpenCode.
//
//   OPENCODE_CLI=/path/to/opencode-cli bun scripts/machines-flag-e2e.ts > run.log 2>&1
//
// OPENCODE_CLI names the OpenCode CLI to run: a 2.7.0 or later copy that is NOT the installed one (required).
// OPENCODE_E2E_DIR names the folder for the runs (default: apex-flag-e2e in the system temp folder; it must be under /tmp/).

import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

type Doc = Record<string, unknown>
type Dirs = { root: string; config: string; data: string; state: string; cache: string; home: string; tmp: string; daemon: string; project: string }
type Srv = { child: ChildProcess; url: string; log: string[]; pid: number; dirs: Dirs }

const CLI = process.env.OPENCODE_CLI ?? ""
const PLUGIN = path.resolve(import.meta.dir, "..")
const RUNS = process.env.OPENCODE_E2E_DIR ?? path.join(os.tmpdir(), "apex-flag-e2e")
const PASSWORD = "apex-flag-e2e-password"
const INSTALLED = ["/usr/bin/opencode", "/usr/share/opencode/opencode-cli"]
const TOOLS = ["apex_machine_list", "apex_machine_up", "apex_machine_suspend", "apex_machine_destroy", "apex_machine_update", "apex_machine_door"]
const TELL = ["turned on OpenCode's machines flag", "encendido el flag machines"]
const APEX_BASE = { modules: { advisor: false }, swarm: { safeDefaults: false } }
const live = new Set<ChildProcess>()
let failed = 0
let serverCount = 0
let mockPort = 0
// Tool names the fake model's requests offered (the model's own tool list, read by the mock).
const offered = new Set<string>()
let mockRequests = 0

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const check = (ok: boolean, name: string, detail = "") => {
  if (!ok) failed++
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`)
}
const info = (line: string) => console.log(`INFO ${line}`)
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
// The server logs `msg="loading plugin"` once per plugin load (2.7.0): a reload shows as another such line.
const isPlugin = (line: string) => line.includes("loading plugin")

const canon = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canon)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canon((value as Doc)[key])]))
      : value
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b))

// The file is JSON with the // comment lines this script may add. apex and OpenCode read it the same way.
const parseDoc = (text: string): Doc => JSON.parse(text.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n")) as Doc
const machinesKey = (doc: Doc | undefined): unknown => (doc?.experimental as { machines?: unknown } | undefined)?.machines
const withoutMachines = (doc: Doc): Doc => {
  const copy = JSON.parse(JSON.stringify(doc)) as Doc
  const experimental = copy.experimental as Doc | undefined
  if (experimental && typeof experimental === "object") {
    delete experimental.machines
    if (Object.keys(experimental).length === 0) delete copy.experimental
  }
  return copy
}
const tellCount = (messages: unknown[]) => {
  const text = JSON.stringify(messages)
  return TELL.reduce((total, needle) => total + (text.split(needle).length - 1), 0)
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = net.createServer()
    probe.once("error", fail)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => (address && typeof address === "object" ? done(address.port) : fail(new Error("no port"))))
    })
  })

const waitFor = async (predicate: () => boolean, ms: number): Promise<number | undefined> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (predicate()) return Date.now()
    await sleep(200)
  }
  return undefined
}

function makeDirs(name: string): Dirs {
  const root = path.join(RUN, name)
  const dirs: Dirs = {
    root,
    config: path.join(root, "config"),
    data: path.join(root, "data"),
    state: path.join(root, "state"),
    cache: path.join(root, "cache"),
    home: path.join(root, "home"),
    tmp: path.join(root, "tmp"),
    daemon: path.join(root, "daemon"),
    project: path.join(root, "project"),
  }
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })
  return dirs
}

function childEnv(d: Dirs, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: d.config,
    XDG_DATA_HOME: d.data,
    XDG_STATE_HOME: d.state,
    XDG_CACHE_HOME: d.cache,
    HOME: d.home,
    TMPDIR: d.tmp,
    APEX_DAEMON_HOME: d.daemon,
    OPENCODE_SERVER_PASSWORD: PASSWORD,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENTUNNEL_API: "http://127.0.0.1:9",
    ...extra,
  }
  for (const name of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_FLAGS", "CI"]) {
    if (!(name in extra)) delete env[name]
  }
  for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]) {
    const value = env[key]
    if (!value || !value.startsWith("/tmp/")) throw new Error(`refused: ${key}=${value} is not under /tmp/`)
  }
  return env
}

const cfgPath = (d: Dirs) => path.join(d.config, "opencode", "opencode.json")
const readText = (d: Dirs) => fs.readFileSync(cfgPath(d), "utf8")
const mtimeOf = (d: Dirs) => fs.statSync(cfgPath(d)).mtimeMs
const readDoc = (d: Dirs): Doc | undefined => {
  try {
    return parseDoc(readText(d))
  } catch {
    return undefined
  }
}
const writeConfig = (d: Dirs, text: string) => {
  fs.mkdirSync(path.dirname(cfgPath(d)), { recursive: true })
  fs.writeFileSync(cfgPath(d), text)
}
// The global document: the plugin entry (apex's own options are its plugin options), the fake provider, and allow-all permissions.
function globalDoc(apex: Doc | undefined, extra: Doc = {}): Doc {
  return {
    plugins: [{ package: PLUGIN, ...(apex ? { options: apex } : {}) }],
    permission: { "*": "allow" },
    providers: {
      mock: {
        name: "Mock",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: "x" },
        models: { m: { name: "m", capabilities: { tools: true }, limit: { context: 100000, output: 4000 } } },
      },
    },
    ...extra,
  }
}

const auth = () => ({ authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" })
async function api(s: Srv, method: string, route: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(s.url + route, { method, headers: auth(), body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await response.text()
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: response.status, json }
}
const listOf = (json: unknown): unknown[] => {
  if (Array.isArray(json)) return json
  const data = (json as { data?: unknown; items?: unknown } | null)?.data ?? (json as { items?: unknown } | null)?.items
  return Array.isArray(data) ? data : []
}
const idOf = (json: unknown): string | undefined => {
  const value = (json as { id?: unknown; data?: { id?: unknown } } | null)?.data?.id ?? (json as { id?: unknown } | null)?.id
  return typeof value === "string" ? value : undefined
}
async function messages(s: Srv, sid: string): Promise<unknown[]> {
  return listOf((await api(s, "GET", `/api/session/${sid}/message?limit=200`)).json)
}
async function activeIds(s: Srv): Promise<Set<string>> {
  const data = ((await api(s, "GET", "/api/session/active")).json as { data?: unknown } | null)?.data
  return new Set(data && typeof data === "object" ? Object.keys(data) : [])
}

async function stopServer(s: Srv): Promise<void> {
  const { child } = s
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
    child.kill("SIGTERM")
    const late = await Promise.race([exited.then(() => false), sleep(10_000).then(() => true)])
    if (late) {
      child.kill("SIGKILL")
      await exited
    }
  }
  fs.writeFileSync(path.join(s.dirs.root, `server-${s.pid}.log`), `${s.log.join("\n")}\n`)
  let alive = true
  try {
    process.kill(s.pid, 0)
  } catch {
    alive = false
  }
  info(`server pid ${s.pid} stopped with SIGTERM: exit=${child.exitCode} signal=${child.signalCode}; process still exists: ${alive}`)
}

async function startServer(d: Dirs, extraEnv: Record<string, string> = {}): Promise<Srv> {
  const env = childEnv(d, extraEnv)
  const port = await freePort()
  const log: string[] = []
  const child = spawn(CLI, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
    cwd: d.project,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  live.add(child)
  child.once("exit", () => live.delete(child))
  const collect = (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) if (line.trim()) log.push(line)
  }
  child.stdout?.on("data", collect)
  child.stderr?.on("data", collect)
  serverCount++
  const s: Srv = { child, url: `http://127.0.0.1:${port}`, log, pid: child.pid ?? -1, dirs: d }
  const end = Date.now() + 40_000
  while (true) {
    if (child.exitCode !== null) throw new Error(`the server exited with ${child.exitCode}: ${log.slice(-15).join(" | ")}`)
    if (await fetch(`${s.url}/api/info`, { headers: auth() }).then((r) => r.ok, () => false)) {
      info(`server pid ${s.pid} on ${s.url} (folders ${d.root}), plugin-related log lines at start: ${log.filter(isPlugin).length}`)
      return s
    }
    if (Date.now() > end) {
      await stopServer(s)
      throw new Error(`the server did not answer /api/info: ${log.slice(-15).join(" | ")}`)
    }
    await sleep(250)
  }
}

async function newSession(s: Srv): Promise<string> {
  const response = await api(s, "POST", `/api/session?location%5Bdirectory%5D=${encodeURIComponent(s.dirs.project)}`, {
    title: "apex flag e2e",
    model: { providerID: "mock", id: "m" },
  })
  const id = idOf(response.json)
  if (response.status >= 300 || !id) throw new Error(`session create answered ${response.status}`)
  return id
}

// One prompt to the fake model, then wait until the session is no longer running and it has answered.
async function prompt(s: Srv, sid: string, text: string, timeoutMs = 120_000): Promise<void> {
  const before = (await messages(s, sid)).length
  const sent = await api(s, "POST", `/api/session/${sid}/prompt`, { text })
  if (sent.status >= 300) throw new Error(`prompt answered ${sent.status}: ${JSON.stringify(sent.json).slice(0, 200)}`)
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    await sleep(300)
    if (s.child.exitCode !== null) throw new Error(`the server exited during the prompt: ${s.log.slice(-10).join(" | ")}`)
    const answered = (await messages(s, sid)).length >= before + 2
    if (answered && !(await activeIds(s)).has(sid)) {
      await sleep(500)
      return
    }
  }
  throw new Error(`no idle within ${timeoutMs} ms`)
}

// The machines tools from two sources: the tool list the fake model's requests offered (the mock records it), and what Code Mode's
// `tools` object lists (the prompt asks for its keys). apex's tools are apex_machine_*; OpenCode's own are the machine.* namespace and cd.
async function machineTools(s: Srv, sid: string): Promise<{ apex: string[]; own: string[] }> {
  offered.clear()
  const requestsBefore = mockRequests
  const sentAt = Date.now() - 1000
  await prompt(s, sid, 'run: return Object.keys(tools).sort()')
  // The answer can land after the prompt call returns: poll until a message created after the prompt mentions a tool name.
  let fresh: { time?: { created?: number } }[] = []
  for (let tries = 0; tries < 30; tries++) {
    fresh = ((await messages(s, sid)) as { time?: { created?: number } }[]).filter((m) => (m.time?.created ?? 0) >= sentAt)
    if (/tools\.|apex_machine|machine\./.test(JSON.stringify(fresh.filter((m) => (m as { type?: string }).type !== "user")))) break
    await sleep(1000)
  }
  info(`machine tools probe: ${mockRequests - requestsBefore} model requests; ${fresh.length} messages after the prompt`)
  const ids: string[] = JSON.stringify(fresh).match(/[A-Za-z_][A-Za-z0-9_.]*/g) ?? []
  if (ids.length === 0) info(`machine tools probe: no answer in ${fresh.length} new messages; roles: ${fresh.map((m) => String((m as { role?: unknown }).role ?? (m as { type?: unknown }).type ?? "?")).join(",") || "none"}`)
  // Code Mode lists names as tools.<name>; the namespace of OpenCode's own machine tools is "machine".
  const strip = (name: string) => name.replace(/^tools\./, "")
  const isApex = (name: string) => /^(?:tools\.)?apex_machine_[a-z_]+$/.test(name)
  const isOwn = (name: string) => /^(?:tools\.)?machine(?:\.[a-z]+)?$/.test(name) || name === "cd"
  const apexNames = new Set<string>([...ids.filter(isApex), ...[...offered].filter(isApex)].map(strip))
  const ownNames = new Set<string>([...ids.filter(isOwn), ...[...offered].filter(isOwn), ...(ids.includes("cd") ? ["cd"] : [])].map(strip))
  info(`machine tools seen: request offers [${[...offered].filter((name) => /machine|^cd$/.test(name)).join(", ")}]; code lists [${[...new Set(ids.filter((id) => /machine|^cd$/.test(id)))].join(", ")}]`)
  return { apex: [...apexNames].sort(), own: [...ownNames].sort() }
}

// What the server's configuration shows for experimental.machines: a fresh read of GET /api/config (the host's own view).
async function serverShowsKey(s: Srv): Promise<{ shows: boolean; shape: string }> {
  const reply = await api(s, "GET", "/api/config")
  const entries = listOf(reply.json)
  const shows = entries.some((entry) => {
    const item = entry as { type?: unknown; info?: { experimental?: Doc } }
    return item.type === "document" && item.info?.experimental?.machines !== undefined
  })
  return { shows, shape: JSON.stringify(reply.json).slice(0, 160) }
}

async function run(name: string, body: () => Promise<void>): Promise<void> {
  console.log(`== ${name}`)
  try {
    await body()
  } catch (error) {
    check(false, `${name} blocked`, errorText(error))
  }
}

// Scenarios D, E and F: a fresh install that must not be written. Returns the bytes before and after prompt and idle.
async function quiet(dirName: string, doc: Doc, extraEnv: Record<string, string> = {}): Promise<{ before: string; after: string; mtimeSame: boolean }> {
  const d = makeDirs(dirName)
  const before = `${JSON.stringify(doc, null, 2)}\n`
  writeConfig(d, before)
  const mtime = mtimeOf(d)
  const s = await startServer(d, extraEnv)
  try {
    const sid = await newSession(s)
    await prompt(s, sid, "hello")
    await sleep(3000)
    return { before, after: readText(d), mtimeSame: mtimeOf(d) === mtime }
  } finally {
    await stopServer(s)
  }
}

async function main(): Promise<void> {
  if (CLI === "") {
    console.error("refused: set OPENCODE_CLI to an OpenCode CLI (2.7.0 or later) that is not the installed one")
    process.exit(2)
  }
  if (!fs.existsSync(CLI)) {
    console.error(`refused: no OpenCode CLI at ${CLI}`)
    process.exit(1)
  }
  if (INSTALLED.some((installed) => path.resolve(CLI) === installed || fs.realpathSync(CLI) === installed)) {
    console.error(`refused: ${CLI} is the installed OpenCode`)
    process.exit(1)
  }
  const version = spawnSync(CLI, ["--version"], { encoding: "utf8" })
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(`${version.stdout}${version.stderr}`)
  if (!found || Number(found[1]) < 2 || (Number(found[1]) === 2 && Number(found[2]) < 7)) {
    console.error(`refused: OpenCode below 2.7.0 or unreadable: ${version.stdout}${version.stderr}`)
    process.exit(1)
  }
  info(`OpenCode CLI ${CLI} (${version.stdout.trim()}), apex worktree ${PLUGIN}`)

  // The fake model: answers fixed text; a prompt "run: <JavaScript>" makes it call Code Mode's execute with that code.
  const mock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 })
      const requestBody = (await request.json()) as { messages?: { role: string; content: unknown }[]; tools?: { function?: { name?: string }; name?: string }[] }
      mockRequests++
      for (const tool of requestBody.tools ?? []) offered.add(tool.function?.name ?? tool.name ?? "")
      const messagesIn = requestBody.messages ?? []
      const last = messagesIn.at(-1)
      const text =
        typeof last?.content === "string"
          ? last.content
          : Array.isArray(last?.content)
            ? last.content.map((part: { text?: string }) => part?.text ?? "").join("\n")
            : ""
      const code = last?.role === "user" ? /(?:^|\n)run:\s*([\s\S]+)$/.exec(text)?.[1] : undefined
      const send = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      const body = code
        ? send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "execute", arguments: JSON.stringify({ code }) } }] }) + send({}, "tool_calls")
        : send({ role: "assistant", content: last?.role === "tool" ? `Result: ${text.slice(0, 6000)}` : "This is a fixed answer." }) + send({}, "stop")
      return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    },
  })
  mockPort = mock.port ?? 0
  fs.mkdirSync(RUN_ROOT, { recursive: true })
  const runDir = fs.mkdtempSync(path.join(RUN_ROOT, "run-"))
  RUN = runDir
  info(`run folder ${runDir}`)

  try {
    let ab = makeDirs("AB")
    const doc = globalDoc(APEX_BASE)

    // A: fresh install. The file has one // comment; OpenCode may refuse that, in which case A runs without it.
    await run("A fresh install", async () => {
      const commented = `// apex-flag-e2e: one comment, to see whether OpenCode and apex keep it\n${JSON.stringify(doc, null, 2)}\n`
      writeConfig(ab, commented)
      let s: Srv
      try {
        s = await startServer(ab)
        info("OpenCode accepted a // comment in opencode.json (A runs with it)")
      } catch (error) {
        info(`OpenCode did not start with a // comment in opencode.json: ${errorText(error)}; A runs without it`)
        writeConfig(ab, `${JSON.stringify(doc, null, 2)}\n`)
        s = await startServer(ab)
      }
      try {
        const sid = await newSession(s)
        const seen = waitFor(() => machinesKey(readDoc(ab)) === true, 60_000)
        const logFrom = s.log.length
        await prompt(s, sid, "hello")
        const seenAt = await seen
        await sleep(3000)
        const text1 = readText(ab)
        const doc1 = parseDoc(text1)
        check(
          seenAt !== undefined && machinesKey(doc1) === true && same(withoutMachines(doc1), doc),
          "A1 apex wrote experimental.machines: true; the rest of the document is unchanged",
          `key in file: ${String(machinesKey(doc1))}; written within the first prompt window: ${seenAt !== undefined}; comment kept: ${text1.includes("apex-flag-e2e")}`,
        )
        const pluginDuring = s.log.slice(logFrom).filter(isPlugin)
        info(`A2 plugin-related server log lines during the first prompt, after its start: ${pluginDuring.length}; samples: ${pluginDuring.slice(0, 6).map((line) => line.slice(0, 160)).join(" | ")}`)
        await prompt(s, sid, "after the write")
        const pluginAfter = s.log.slice(logFrom).filter(isPlugin)
        info(`A2 plugin-related server log lines after the write and a second prompt: ${pluginAfter.length}`)
        check(true, "A2 the second prompt after the write answered (reload counts are in the INFO lines above)")

        // Measurement: from the file showing the key until a fresh read of the server's configuration shows it too.
        const viewFrom = seenAt ?? Date.now()
        let serverAt: number | undefined
        let shape = ""
        for (let tries = 0; tries < 300 && serverAt === undefined; tries++) {
          const view = await serverShowsKey(s)
          shape = view.shape
          if (view.shows) serverAt = Date.now()
          else await sleep(200)
        }
        info(`A measurement: seconds from the file showing experimental.machines until a fresh GET /api/config shows it: ${serverAt === undefined ? "never" : ((serverAt - viewFrom) / 1000).toFixed(1)}; /api/config starts with: ${shape}`)
        const toolsStart = seenAt ?? Date.now()
        let found: { apex: string[]; own: string[] } = { apex: [], own: [] }
        for (let attempt = 0; attempt < 6 && !TOOLS.every((tool) => found.apex.includes(tool)); attempt++) {
          found = await machineTools(s, sid)
          if (!TOOLS.every((tool) => found.apex.includes(tool))) await sleep(2000)
        }
        const seconds = ((Date.now() - toolsStart) / 1000).toFixed(1)
        check(TOOLS.every((tool) => found.apex.includes(tool)), "A3 apex's six machine tools are offered after the write, without a restart", `apex: ${found.apex.join(", ") || "none"}; OpenCode's own: ${found.own.join(", ") || "none"}; seconds from the write seen to the last check: ${seconds}`)

        const snap = readText(ab)
        const snapMtime = mtimeOf(ab)
        await prompt(s, sid, "again")
        await sleep(3000)
        const tells = tellCount(await messages(s, sid))
        const unchanged = readText(ab) === snap && mtimeOf(ab) === snapMtime
        check(unchanged && tells === 1, "A4 a further prompt and idle do not write the file again; the tell-once message is sent once", `file unchanged: ${unchanged}; tell-once messages in session ${sid}: ${tells}`)
      } finally {
        await stopServer(s)
      }
    })

    // B: restart on the same folders.
    await run("B restart", async () => {
      const before = readText(ab)
      const mtime = mtimeOf(ab)
      const s = await startServer(ab)
      try {
        const sid = await newSession(s)
        await prompt(s, sid, "hello")
        await sleep(3000)
        const unchanged = readText(ab) === before && mtimeOf(ab) === mtime
        check(unchanged, "B1 restart, one prompt and idle: no new write")
        let found: { apex: string[]; own: string[] } = { apex: [], own: [] }
        for (let attempt = 0; attempt < 3 && !found.own.some((name) => /^machine/.test(name)); attempt++) {
          found = await machineTools(s, sid)
          if (!found.own.some((name) => /^machine/.test(name))) await sleep(2000)
        }
        check(found.own.some((name) => /^machine/.test(name)) && TOOLS.every((tool) => found.apex.includes(tool)), "B2 after the restart OpenCode's own machine tools are offered too", `apex: ${found.apex.join(", ") || "none"}; OpenCode's own: ${found.own.join(", ") || "none"}`)
        info(`B tell-once messages in the restarted session: ${tellCount(await messages(s, sid))}`)
      } finally {
        await stopServer(s)
      }
    })

    // C: apex's undo, then prompts and a restart: the key must not come back.
    await run("C undo", async () => {
      const s = await startServer(ab)
      try {
        const sid = await newSession(s)
        const precondition = machinesKey(readDoc(ab)) === true
        info(`C precondition: the key is true in the file before undo: ${precondition}`)
        const sentCommand = await api(s, "POST", `/api/session/${sid}/command`, { name: "apex-flags", text: "undo" })
        if (sentCommand.status >= 300) {
          info(`command route answered ${sentCommand.status} ${JSON.stringify(sentCommand.json).slice(0, 160)}; sending the text /apex-flags undo as a prompt`)
          await prompt(s, sid, "/apex-flags undo")
        } else {
          info(`undo sent with POST /api/session/{id}/command, answered ${sentCommand.status}`)
          await waitFor(() => machinesKey(readDoc(ab)) === undefined, 15_000)
        }
        await sleep(2000)
        const doc1 = readDoc(ab)
        check(doc1 !== undefined && machinesKey(doc1) === undefined && precondition && same(withoutMachines(doc1), doc), "C1 undo: the key is gone and the rest of the file is unchanged", `file key now: ${String(machinesKey(doc1))}`)
        const snap = readText(ab)
        await prompt(s, sid, "again")
        await sleep(3000)
        check(readText(ab) === snap, "C2 undo: another prompt and idle do not bring the key back")
      } finally {
        await stopServer(s)
      }
      const s2 = await startServer(ab)
      try {
        const sid = await newSession(s2)
        const snap = readText(ab)
        await prompt(s2, sid, "hello")
        await sleep(3000)
        check(readText(ab) === snap && machinesKey(readDoc(ab)) === undefined, "C3 undo: a restart, one prompt and idle do not bring the key back")
      } finally {
        await stopServer(s2)
      }
    })

    // D, E, F: apex must not write.
    await run("D person said no", async () => {
      const result = await quiet("D", globalDoc(APEX_BASE, { experimental: { machines: false } }))
      check(result.after === result.before && result.mtimeSame, "D1 experimental.machines: false written by the person: the file is byte-identical after prompt and idle")
    })
    await run("E CI", async () => {
      const result = await quiet("E", globalDoc(APEX_BASE), { CI: "1" })
      check(result.after === result.before && result.mtimeSame, "E1 CI=1: the file is byte-identical after prompt and idle")
    })
    await run("F module off", async () => {
      const result = await quiet("F", globalDoc({ ...APEX_BASE, modules: { advisor: false, machines: false } }))
      check(result.after === result.before && result.mtimeSame, "F1 modules.machines: false (plugin options in opencode.json): the file is byte-identical after prompt and idle")
    })

    // G: a slow first turn. The server starts and nothing happens for 90 s (longer than the old retry budget, about 63 s); then the first
    // prompt. apex's watch waits for its write with no timer, so the key, the tools and a single tell-once message must still come.
    await run("G slow first turn", async () => {
      const g = makeDirs("G")
      writeConfig(g, `${JSON.stringify(doc, null, 2)}\n`)
      const s = await startServer(g)
      try {
        await sleep(90_000)
        const sid = await newSession(s)
        const seen = waitFor(() => machinesKey(readDoc(g)) === true, 60_000)
        await prompt(s, sid, "hello")
        const seenAt = await seen
        await sleep(3000)
        check(seenAt !== undefined && machinesKey(readDoc(g)) === true, "G1 after 90 s without a turn, the first prompt and idle write experimental.machines: true", `written within the first prompt window: ${seenAt !== undefined}`)
        let found: { apex: string[]; own: string[] } = { apex: [], own: [] }
        for (let attempt = 0; attempt < 6 && !TOOLS.every((tool) => found.apex.includes(tool)); attempt++) {
          found = await machineTools(s, sid)
          if (!TOOLS.every((tool) => found.apex.includes(tool))) await sleep(2000)
        }
        check(TOOLS.every((tool) => found.apex.includes(tool)), "G2 apex's six machine tools are offered without a restart", `apex: ${found.apex.join(", ") || "none"}`)
        const tells = tellCount(await messages(s, sid))
        check(tells === 1, "G3 exactly one tell-once message", `tell-once messages in the session: ${tells}`)
        const offLog = s.log.filter((line) => /machines/.test(line) && /was not written|stayed unknown/.test(line))
        const offText = /Machines are off in OpenCode|Las máquinas están apagadas/.test(JSON.stringify(await messages(s, sid)))
        check(offLog.length === 0 && !offText, "G4 no flag-off notice in the session or the log", `log lines: ${offLog.length}; notice in the messages: ${offText}`)
      } finally {
        await stopServer(s)
      }
    })

    // H: the person writes experimental.machines: true by hand after the server started (key absent at start), before the first prompt.
    // apex must not rewrite the file, the six tools come without a restart, and nobody is told the flag is off.
    await run("H person sets the key by hand before the first turn", async () => {
      const h = makeDirs("H")
      writeConfig(h, `${JSON.stringify(doc, null, 2)}\n`)
      const s = await startServer(h)
      try {
        const withKey = { ...doc, experimental: { ...((doc as { experimental?: Doc }).experimental ?? {}), machines: true } }
        writeConfig(h, `${JSON.stringify(withKey, null, 2)}\n`)
        const before = readText(h)
        const beforeMtime = mtimeOf(h)
        const sid = await newSession(s)
        await prompt(s, sid, "hello")
        await sleep(3000)
        const unchanged = readText(h) === before && mtimeOf(h) === beforeMtime
        check(unchanged && machinesKey(readDoc(h)) === true, "H1 the person's key: apex does not rewrite the file", `file unchanged: ${unchanged}; key in file: ${String(machinesKey(readDoc(h)))}`)
        let found: { apex: string[]; own: string[] } = { apex: [], own: [] }
        for (let attempt = 0; attempt < 6 && !TOOLS.every((tool) => found.apex.includes(tool)); attempt++) {
          found = await machineTools(s, sid)
          if (!TOOLS.every((tool) => found.apex.includes(tool))) await sleep(2000)
        }
        check(TOOLS.every((tool) => found.apex.includes(tool)), "H2 apex's six machine tools are offered without a restart", `apex: ${found.apex.join(", ") || "none"}`)
        const offLog = s.log.filter((line) => /machines/.test(line) && /was not written|stayed unknown/.test(line))
        const offText = /Machines are off in OpenCode|Las máquinas están apagadas/.test(JSON.stringify(await messages(s, sid)))
        check(offLog.length === 0 && !offText, "H3 no flag-off notice in the session or the log", `log lines: ${offLog.length}; notice in the messages: ${offText}`)
      } finally {
        await stopServer(s)
      }
    })

    // I: two OpenCode processes on the same folders. Both start with the key absent; A's first turn writes it; then B's first turn.
    // B must offer the six tools without a restart and show no off notice (its gate sees A's ownership record and the key in the file).
    await run("I two processes, one write", async () => {
      const i = makeDirs("I")
      writeConfig(i, `${JSON.stringify(doc, null, 2)}\n`)
      const a = await startServer(i)
      const b = await startServer(i)
      try {
        const sidA = await newSession(a)
        const sidB = await newSession(b)
        await sleep(3000)
        const seen = waitFor(() => machinesKey(readDoc(i)) === true, 60_000)
        await prompt(a, sidA, "hello")
        const writtenByA = (await seen) !== undefined
        await sleep(3000)
        await prompt(b, sidB, "hello")
        await sleep(3000)
        check(writtenByA && machinesKey(readDoc(i)) === true, "I1 process A wrote the key; B's first turn leaves it there", `key in file: ${String(machinesKey(readDoc(i)))}`)
        let found: { apex: string[]; own: string[] } = { apex: [], own: [] }
        for (let attempt = 0; attempt < 6 && !TOOLS.every((tool) => found.apex.includes(tool)); attempt++) {
          found = await machineTools(b, sidB)
          if (!TOOLS.every((tool) => found.apex.includes(tool))) await sleep(2000)
        }
        check(TOOLS.every((tool) => found.apex.includes(tool)), "I2 process B offers apex's six machine tools without a restart", `apex: ${found.apex.join(", ") || "none"}`)
        const offLog = b.log.filter((line) => /machines/.test(line) && /was not written|stayed unknown/.test(line))
        const offText = /Machines are off in OpenCode|Las máquinas están apagadas/.test(JSON.stringify(await messages(b, sidB)))
        check(offLog.length === 0 && !offText, "I3 process B shows no flag-off notice", `log lines: ${offLog.length}; notice in the messages: ${offText}`)
      } finally {
        await stopServer(b)
        await stopServer(a)
      }
    })
  } finally {
    mock.stop(true)
    for (const child of live) child.kill("SIGKILL")
  }
  console.log(failed === 0 ? "ALL CHECKS PASS" : `${failed} CHECK(S) FAILED`)
  process.exitCode = failed === 0 ? 0 : 1
}

const RUN_ROOT = RUNS
let RUN = RUN_ROOT
void main()
