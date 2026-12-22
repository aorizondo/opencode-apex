/**
 * Usage store wiring (WORKBENCH W1): daemon routes and shapes, the stale-or-fresh rollup trigger, the timer, the
 * worker and its time limit, daemon responsiveness during a rollup, the plugin client's error mapping, the handlers
 * end to end, and the default paths. The rollup runs in the real worker (daemon/usage-worker.ts). The "daemon" is a
 * loopback server in this process with the same route table as daemon/main.ts. Fixture DBs live in a temp folder;
 * the real OpenCode DB is never opened.
 * Run: bun test/wb-usage-wiring.test.ts
 */

import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const S = (await import(`${APEX}/daemon/usage.ts`)) as typeof import("../daemon/usage")
const W = (await import(`${APEX}/daemon/usage-worker.ts`)) as typeof import("../daemon/usage-worker")
const RT = (await import(`${APEX}/daemon/routes.ts`)) as typeof import("../daemon/routes")
const C = (await import(`${APEX}/core/usage-client.ts`)) as typeof import("../core/usage-client")
const H = (await import(`${APEX}/core/wb-usage-rpc.ts`)) as typeof import("../core/wb-usage-rpc")
const Q = (await import(`${APEX}/core/usage-query.ts`)) as typeof import("../core/usage-query")
const V = (await import(`${APEX}/core/version.ts`)) as typeof import("../core/version")
const SE = (await import(`${APEX}/core/server-endpoint.ts`)) as typeof import("../core/server-endpoint")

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
const keys = (value: unknown): string => (value && typeof value === "object" ? Object.keys(value).sort().join(",") : "(none)")

const DAY = 86_400_000
const NOW = Date.now()
const START = NOW - 3 * DAY
const HIGH = { id: "claude/haiku", providerID: "acp", variant: "high" }
const HAIKU = { id: "haiku", providerID: "acp" }
const root = mkdtempSync(join(tmpdir(), "wb-usage-wiring-"))
const ledgerDir = join(root, "ledger")
mkdirSync(ledgerDir, { recursive: true })

/** A fixture OpenCode DB: `steps` assistant messages from two sessions, one tool part every tenth step. */
function makeSource(path: string, steps: number, start: number): string {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, agent TEXT, model TEXT, time_created INTEGER NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
  `)
  const session = db.prepare("INSERT INTO session_v2 (id, project_id, parent_id, directory, agent, model, time_created) VALUES (?, ?, ?, ?, ?, ?, ?)")
  session.run("s1", "P1", null, "/work/p1", "fixer", JSON.stringify(HIGH), start)
  session.run("s2", "P2", null, "/work/p2", "explore", JSON.stringify(HAIKU), start)
  const message = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  const part = db.prepare("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  db.transaction(() => {
    for (let i = 0; i < steps; i++) {
      const even = i % 2 === 0
      const sid = even ? "s1" : "s2"
      const created = start + i * 1000
      const data = {
        agent: even ? "fixer" : "explore",
        model: even ? HIGH : HAIKU,
        time: { created, completed: created + 2000 + (i % 7) * 100 },
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0.001,
      }
      message.run(`m${i}`, sid, "assistant", i, created, created, JSON.stringify(data))
      if (i % 10 === 0) {
        const isError = i % 30 === 0
        const state = isError ? { status: "error", error: { type: "tool.execution", message: "File not found: /x" } } : { status: "completed" }
        part.run(`m${i}`, sid, 0, "tool", `c${i}`, created + 1, created + 1, JSON.stringify({ name: i % 20 === 0 ? "shell" : "read", state, time: { created: created + 1, ran: created + 1, completed: created + 50 } }))
      }
    }
  })()
  db.close()
  return path
}

const layout = (name: string, sourceDb: string) => ({ sourceDb, rollupDb: join(root, name, "rollup.sqlite"), ledgerDir })

// --- 1. Paths ---------------------------------------------------------------------------

console.log("paths")
check("auto: XDG_DATA_HOME/opencode/opencode.db", S.resolveSourceDb("auto", { XDG_DATA_HOME: "/d" }, "/h") === "/d/opencode/opencode.db")
check("auto without XDG_DATA_HOME: ~/.local/share", S.resolveSourceDb("auto", {}, "/h") === "/h/.local/share/opencode/opencode.db")
check("explicit path with ~", S.resolveSourceDb("~/x.db", {}, "/h") === "/h/x.db")
const defaults = S.usagePaths(S.DEFAULT_USAGE_CONFIG, { XDG_STATE_HOME: "/s", XDG_DATA_HOME: "/d" }, "/h")
check("rollup under <state>/apex/usage, ledger under <state>/apex/swarm", defaults.rollupDb === "/s/opencode/apex/usage/rollup.sqlite" && defaults.ledgerDir === "/s/opencode/apex/swarm", defaults)

// --- 2. Routes: dispatch and shapes -----------------------------------------------------

console.log("routes")
const fx = makeSource(join(root, "fixture", "opencode.db"), 60, START)
const store = S.createUsageStore({ paths: layout("fx", fx), tickMs: 0 })
const q = (name: string, body: Record<string, unknown>) => store.route("POST", `/workbench/usage/${name}`, body)

const summary = await q("summary", { days: 14 })
const sb = summary?.body as any
check("summary: 200 and the RPC keys", summary?.status === 200 && keys(sb) === "freshness,totals,window", keys(sb))
check("summary: 60 steps, 2 sessions, 900 tokens, 6 tool calls, 2 errors", sb?.totals?.steps === 60 && sb?.totals?.sessions === 2 && sb?.totals?.tokens === 900 && sb?.totals?.toolCalls === 6 && sb?.totals?.toolErrors === 2, sb?.totals)

const models = await q("models", { days: 14, by: ["model", "variant"] })
const mb = models?.body as any
check("models: 200 and rows", models?.status === 200 && Array.isArray(mb?.rows) && mb.rows.length === 2, mb)
const tools = await q("tools", { days: 14 })
check("tools: 200 and rows", tools?.status === 200 && Array.isArray((tools?.body as any)?.rows), tools?.body)
const series = await q("timeseries", { metric: "steps", days: 14, bucket: "day", by: "model" })
check("timeseries: 200 and series by model", series?.status === 200 && Array.isArray((series?.body as any)?.series), series?.body)
const audit = await q("audit", { days: 14 })
check("audit: 200 and the RPC keys", audit?.status === 200 && keys(audit?.body) === "dupes,ledgerAttempts,linkedChildren,orphans", keys(audit?.body))

const fails = await store.route("POST", "/workbench/usage/failures", { days: 14, by: "tool" })
check("failures: 200 with clusters from the daemon", fails?.status === 200 && Array.isArray((fails?.body as any)?.clusters), fails?.body)
check("failures: by is required (400 bad-input)", (await store.route("POST", "/workbench/usage/failures", { days: 14 }))?.status === 400)
check("unknown usage path: null", (await store.route("POST", "/workbench/usage/nope", {})) === null)
check("other prefix: null", (await store.route("POST", "/workbench/voice/status", {})) === null)
const get = await store.route("GET", "/workbench/usage/summary", {})
check("GET: 405 with code method", get?.status === 405 && (get?.body as any).code === "method", get)
const badDays = await q("summary", { days: 0 })
check("days 0: 400 bad-input with error text", badDays?.status === 400 && (badDays.body as any).code === "bad-input" && typeof (badDays.body as any).error === "string", badDays)
const badBy = await q("models", { days: 14, by: "model" })
check("by as a string: 400 bad-input", badBy?.status === 400 && (badBy.body as any).code === "bad-input", badBy)
const badConfig = await q("summary", { days: 14, config: { rollupMinutes: 0 } })
check("rollupMinutes 0: 400 bad-input", badConfig?.status === 400 && (badConfig.body as any).code === "bad-input", badConfig)
const badDb = await q("summary", { days: 14, config: { dbPath: 5 } })
check("dbPath not a string: 400 bad-input", badDb?.status === 400 && (badDb.body as any).code === "bad-input", badDb)

const missing = S.createUsageStore({ paths: layout("missing", join(root, "nope.db")), tickMs: 0 })
const noSource = await missing.route("POST", "/workbench/usage/summary", { days: 14 })
check("no OpenCode DB: 404 no-source", noSource?.status === 404 && (noSource.body as any).code === "no-source", noSource)
missing.stop()

// --- 3. Stale-or-fresh trigger ----------------------------------------------------------

console.log("trigger")
const fxPaths = layout("fx", fx)
const rolled1 = W.ensureFresh(fxPaths, 10 * 60_000, Date.now())
check("ensureFresh: a fresh rollup is not rebuilt", rolled1 === null)
const writer = new Database(fx)
writer.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m-late', 's2', 'assistant', 999, ?, ?, ?)", [
  NOW - 60_000,
  NOW - 60_000,
  JSON.stringify({ agent: "explore", model: HAIKU, time: { created: NOW - 60_000, completed: NOW - 50_000 }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
])
writer.close()
const again = await q("summary", { days: 14 })
check("fresh rollup: a new row waits for the next rollup (60 steps)", (again?.body as any)?.totals?.steps === 60, again?.body)
const stale = await q("summary", { days: 14, config: { dbPath: "auto", rollupMinutes: 0.00001 } })
check("stale rollup (1 ms): the request rolls up first (61 steps)", (stale?.body as any)?.totals?.steps === 61, stale?.body)

// --- 4. Timer ---------------------------------------------------------------------------

console.log("timer")
const tickPaths = layout("tick", makeSource(join(root, "tick", "opencode.db"), 10, START))
const ticking = S.createUsageStore({ paths: tickPaths, tickMs: 30, leaseMs: 1000 })
await Bun.sleep(120)
check("timer: off with no request (no rollup, not running)", !ticking.running() && !(await Bun.file(tickPaths.rollupDb).exists()))
const armed = await ticking.route("POST", "/workbench/usage/summary", { days: 14, workbench: true, config: { dbPath: "auto", rollupMinutes: 0.00001 } })
check("timer: a plugin request with the switch on starts it", armed?.status === 200 && ticking.running())
const tickWriter = new Database(tickPaths.sourceDb)
// The timer reads this file every 30 ms: wait for its read lock instead of failing with SQLITE_BUSY.
tickWriter.run("PRAGMA busy_timeout = 2000")
tickWriter.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m-tick', 's2', 'assistant', 998, ?, ?, ?)", [
  NOW - 30_000,
  NOW - 30_000,
  JSON.stringify({ agent: "explore", model: HAIKU, time: { created: NOW - 30_000, completed: NOW - 20_000 }, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
])
tickWriter.close()
await Bun.sleep(150)
check("timer: rolls up on its own while the lease runs (11 steps, no request)", Q.usageSummary({ rollupDb: tickPaths.rollupDb, days: 14 }).totals.steps === 11)
await Bun.sleep(1100)
check("timer: stops when the lease runs out (no request renewed it)", !ticking.running())
ticking.stop()

// --- 5. Worker time limit -------------------------------------------------------------

console.log("time limit")
const slowPaths = layout("slow", fx)
const hurried = S.createUsageStore({ paths: slowPaths, tickMs: 0, limitMs: 1 })
const timedOut = await hurried.route("POST", "/workbench/usage/summary", { days: 14 })
check("limit 1 ms: 504 timeout", timedOut?.status === 504 && (timedOut.body as any).code === "timeout", timedOut)
hurried.stop()
const after = S.createUsageStore({ paths: slowPaths, tickMs: 0 })
const recovered = await after.route("POST", "/workbench/usage/summary", { days: 14 })
check("after a timeout the next request answers from a clean rollup (61 steps, no double count)", (recovered?.body as any)?.totals?.steps === 61, recovered?.body)
after.stop()

// --- 6. Responsiveness during a rollup -----------------------------------------------

console.log("responsiveness")
const big = makeSource(join(root, "big", "opencode.db"), 20_000, START)
const bigStore = S.createUsageStore({ paths: layout("big", big), tickMs: 0 })
const health = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") })
let rollingDone = false
let maxGap = 0
let ticks = 0
let lastTick = performance.now()
const ticker = setInterval(() => {
  const now = performance.now()
  maxGap = Math.max(maxGap, now - lastTick)
  lastTick = now
  ticks++
}, 5)
const probes: number[] = []
const prober = (async () => {
  while (!rollingDone) {
    const t0 = performance.now()
    await fetch(`http://127.0.0.1:${health.port}/v1/health`)
    probes.push(performance.now() - t0)
    await Bun.sleep(10)
  }
})()
const t0 = performance.now()
const bigReply = await bigStore.route("POST", "/workbench/usage/summary", { days: 14 })
const rollMs = performance.now() - t0
rollingDone = true
await prober
clearInterval(ticker)
health.stop(true)
const maxProbe = Math.max(0, ...probes)
console.log(`  rollup of 20k steps: ${Math.round(rollMs)} ms; max event-loop gap ${Math.round(maxGap)} ms; max /v1/health round trip ${Math.round(maxProbe)} ms over ${probes.length} probes`)
check("big rollup answered 200 with 20k steps", bigReply?.status === 200 && (bigReply.body as any)?.totals?.steps === 20_000, bigReply?.body)
check("the event loop ticked during the rollup", ticks >= 10, ticks)
check("no event-loop gap above 100 ms during the rollup", maxGap < 100, maxGap)
check("other routes answer within 100 ms during the rollup", maxProbe < 100, maxProbe)
bigStore.stop()

// --- 7. Client: daemon found, error mapping -------------------------------------------

console.log("client")
const TOKEN = `test-${crypto.randomUUID()}`
const seen: { config?: unknown }[] = []
const daemon = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ error: "unauthorized" }, { status: 401 })
    if (url.pathname === "/v1/health") return Response.json({ ok: true, version: V.APEX_VERSION })
    const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {}
    seen.push({ config: body.config })
    if (body.days === 999) await Bun.sleep(300)
    const reply = await store.route(request.method, url.pathname, body)
    if (!reply) return Response.json({ error: `no route ${request.method} ${url.pathname}` }, { status: 404 })
    return Response.json(reply.body, { status: reply.status })
  },
})
const daemonPort = daemon.port ?? 0
const info = (port: number, token = TOKEN) => ({ pid: 1, port, token, version: V.APEX_VERSION, startedAt: 0 })
const live = { info: info(daemonPort) }
const alive = C.usageClient({ version: V.APEX_VERSION, ensure: async () => live, settings: () => ({ dbPath: "auto", rollupMinutes: 7 }) })

const direct = await alive.call("summary", { days: 14 })
check("client: answers the RPC shape through the daemon", keys(direct) === "freshness,totals,window" && (direct as any).totals.steps === 61, direct)
check("client: sends the usage config with each request", (seen.at(-1)?.config as any)?.rollupMinutes === 7, seen.at(-1))

const expectCode = async (name: string, code: string, run: () => Promise<unknown>) => {
  try {
    await run()
    check(name, false, "no error")
  } catch (error) {
    check(name, error instanceof C.UsageClientError && error.code === code, error instanceof Error ? `${error.name}: ${error.message} (${(error as { code?: unknown }).code})` : error)
  }
}
await expectCode("client: daemon's bad-input keeps its code", "bad-input", () => alive.call("summary", { days: 0 }))
await expectCode("client: failures without by → bad-input", "bad-input", () => alive.call("failures", { days: 1 }))
const wrongToken = C.usageClient({ version: V.APEX_VERSION, ensure: async () => ({ info: info(daemonPort, "wrong") }) })
await expectCode("client: refused token → daemon-error", "daemon-error", () => wrongToken.call("summary", { days: 14 }))
const slow = C.usageClient({ version: V.APEX_VERSION, ensure: async () => live, timeoutMs: 50 })
await expectCode("client: slow daemon → timeout", "timeout", () => slow.call("summary", { days: 999 }))
const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") })
const deadPort = closed.port ?? 0
closed.stop(true)
const unreachable = C.usageClient({ version: V.APEX_VERSION, ensure: async () => ({ info: info(deadPort) }) })
await expectCode("client: nothing listening → daemon-unreachable", "daemon-unreachable", () => unreachable.call("summary", { days: 14 }))
const notRunning = C.usageClient({ version: V.APEX_VERSION, ensure: async () => null })
await expectCode("client: no daemon → daemon-not-running", "daemon-not-running", () => notRunning.call("summary", { days: 14 }))
const broken = C.usageClient({ version: V.APEX_VERSION, ensure: async () => { throw new Error("spawn failed") } })
await expectCode("client: daemon did not start → daemon-unavailable", "daemon-unavailable", () => broken.call("summary", { days: 14 }))

// --- 8. Handlers end to end -----------------------------------------------------------

console.log("handlers")
const handlers = H.usageHandlers({ client: alive })
const hs = (await handlers["usage.summary"]!({ days: 14 })) as any
const ds = Q.usageSummary({ rollupDb: fxPaths.rollupDb, days: 14 })
check("usage.summary: the handler returns the query's own totals", hs.totals?.steps === ds.totals.steps && hs.totals?.steps === 61, hs)
const hm = (await handlers["usage.models"]!({ days: 14, by: ["model", "variant"] })) as any
check("usage.models: rows from the daemon", Array.isArray(hm.rows) && hm.rows.length === 2, hm)
const ht = (await handlers["usage.tools"]!({ days: 14 })) as any
check("usage.tools: rows from the daemon", Array.isArray(ht.rows), ht)
const hts = (await handlers["usage.timeseries"]!({ metric: "steps", days: 14, bucket: "day", by: "model" })) as any
check("usage.timeseries: series from the daemon", Array.isArray(hts.series), hts)
const ha = (await handlers["usage.audit"]!({ days: 14 })) as any
check("usage.audit: the audit shape from the daemon", keys(ha) === "dupes,ledgerAttempts,linkedChildren,orphans", ha)
const hf = (await handlers["usage.failures"]!({ days: 14, by: "tool" })) as any
check("usage.failures: clusters from the daemon", Array.isArray(hf.clusters) && hf.calls >= 0, hf)
const hbad = (await handlers["usage.summary"]!({ days: 0 })) as any
check("handler error: {error, code} with the daemon's code", hbad.code === "bad-input" && typeof hbad.error === "string", hbad)
const hdown = (await H.usageHandlers({ client: notRunning }) ["usage.summary"]!({ days: 14 })) as any
check("handler with no daemon: {error, code: daemon-not-running}", hdown.code === "daemon-not-running", hdown)

// --- 9. Default layout through daemon/routes.ts ---------------------------------------

console.log("default layout")
const savedData = process.env.XDG_DATA_HOME
const savedState = process.env.XDG_STATE_HOME
process.env.XDG_DATA_HOME = join(root, "xdg-data")
process.env.XDG_STATE_HOME = join(root, "xdg-state")
makeSource(join(root, "xdg-data", "opencode", "opencode.db"), 25, START)
const offRoute = await RT.workbenchRoute("POST", "/workbench/usage/summary", { days: 14 })
check("workbenchRoute: without workbench:true the route answers 404 and opens no store", offRoute?.status === 404 && !(await Bun.file(join(root, "xdg-state", "opencode", "apex", "usage", "rollup.sqlite")).exists()), offRoute)
const viaRoutes = await RT.workbenchRoute("POST", "/workbench/usage/summary", { days: 14, workbench: true })
check("workbenchRoute: usage summary answers 200 from the default layout", viaRoutes?.status === 200 && (viaRoutes.body as any).totals?.steps === 25, viaRoutes)
const rollupFile = join(root, "xdg-state", "opencode", "apex", "usage", "rollup.sqlite")
check("default rollup written under <state>/apex/usage", (await Bun.file(rollupFile).exists()) === true, rollupFile)
check("workbenchRoute: failures answers 200 from the default layout", (await RT.workbenchRoute("POST", "/workbench/usage/failures", { days: 14, by: "tool", workbench: true }))?.status === 200)
check("workbenchRoute: other lanes untouched by usage", (await RT.workbenchRoute("POST", "/workbench/unknown/x", {})) === null)
S.stopUsageStore()
if (savedData === undefined) delete process.env.XDG_DATA_HOME
else process.env.XDG_DATA_HOME = savedData
if (savedState === undefined) delete process.env.XDG_STATE_HOME
else process.env.XDG_STATE_HOME = savedState
check("state dir helper agrees with the default layout", SE.stateDirectory({ XDG_STATE_HOME: "/s" } as NodeJS.ProcessEnv, "/h") === "/s/opencode")

store.stop()
daemon.stop(true)
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
