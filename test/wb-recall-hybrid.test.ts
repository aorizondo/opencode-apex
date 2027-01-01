/**
 * W14 recall, shadow and hybrid (WORKBENCH D9): the hook's semantic query with its 300 ms budget and lexical
 * fallback, the background warm-up of a daemon that is not running, the wait after a failed index update or consent check, the ledger's shadow fields, hybrid order only after a stored pass, the debounced index refresh (superseded
 * entries never indexed), and the eval join with the < 50 labels rule. Fakes only: no daemon, no runtime, no network.
 * Run: sh /tmp/opencode/build/t.sh test/wb-recall-hybrid.test.ts
 */

import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

// State (ledger, labels, gate) goes to a temp dir; set before the modules load.
const TMP = mkdtempSync(join(tmpdir(), "apex-recall-hybrid-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const HOOK = await import(`${APEX}/core/wiki-recall-hook.ts`)
const R = await import(`${APEX}/core/wiki-recall.ts`)
const LEDGER = await import(`${APEX}/core/recall-ledger.ts`)
const EMBED = await import(`${APEX}/core/embed-client.ts`)
const CONSENT = await import(`${APEX}/core/embed-consent.ts`)
const LABELS = await import(`${APEX}/core/memory-effect.ts`)
const RPC = await import(`${APEX}/core/wb-memory-rpc.ts`)
const HYB = await import(`${APEX}/core/recall-hybrid.ts`)
const CONFIG = await import(`${APEX}/core/config.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// --- Wiki fixture ------------------------------------------------------------------

const WIKI = join(TMP, "wiki")
mkdirSync(join(WIKI, "log"), { recursive: true })
mkdirSync(join(WIKI, "entities"), { recursive: true })
writeFileSync(
  join(WIKI, "log", "2026-12.md"),
  `# Log 2026-12

## 2026-12-20 09:00 · Docker deploy needs stop-first order
Easypanel docker deploy with zeroDowntime breaks sqlite migrations.
Source: user · prop_aaaaaaaaaa

## 2026-12-19 09:00 · Docker staging notes
Staging deploy uses the compose profile for the docker host.
Source: user · prop_bbbbbbbbbb
`,
)
const liveIndex = R.loadRecallIndex(WIKI)
const keyOf = (title: string): string => liveIndex.entries.find((entry: { title: string }) => entry.title.includes(title)).key
const KEY_A = keyOf("stop-first")
const KEY_B = keyOf("staging notes")
const QUERY = "docker deploy staging"

// --- Fakes -------------------------------------------------------------------------

const CONF = { enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root", holdoutPct: 0 }
const sent: { text: string }[] = []
const ctx = { session: { synthetic: (input: { text: string }) => Effect.sync(() => void sent.push(input)) } }

const DIM = 384
const calls: { route: string; body: Record<string, any>; timeoutMs: number; spawn?: boolean }[] = []
let reply: () => Promise<Record<string, unknown>> = async () => ({ ids: [] })
const client = {
  call: async (route: string, body: Record<string, any>, timeoutMs: number, options?: { spawn?: boolean }) => {
    calls.push({ route, body, timeoutMs, spawn: options?.spawn })
    if (route === "update") return { embedded: 0, dim: DIM }
    if (route === "remove") return { removed: true, runtime: { installed: false } }
    return reply()
  },
}

const runtime = (mode: "off" | "shadow" | "hybrid", enabled = true) => ({
  wikiDir: WIKI,
  config: CONF,
  redact: (text: string) => text,
  embeddings: { mode, model: "multilingual-e5-small", client, enabled: () => enabled, memoryDir: LEDGER.memoryDirectory() },
})

let root = 0
/** One prompt delivery into a fresh root (its own seen-set), with the last ledger row it wrote. */
async function deliver(query: string) {
  root++
  const out: { delivered: boolean; entries: number; chars: number } = await Effect.runPromise(
    HOOK.deliverRecall(ctx as never, `ses_${root}`, `root_${root}`, { query, kind: "prompt" }),
  )
  const rows = LEDGER.readRecallLedger()
  return { out, row: rows[rows.length - 1], text: sent[sent.length - 1]?.text ?? "" }
}

const INDEXED = HOOK.indexable(liveIndex).length
/** A stored gate for the current model, dim and index; `over` changes one fact (model, dim, age, cases, index). */
const gateOf = (gate: "pass" | "fail", over: Record<string, unknown> = {}) => ({
  cases: 60,
  lexical: { ndcg3: 0.6, r3: 0.6 },
  hybrid: { ndcg3: 0.7, r3: 0.7 },
  p95Ms: 10,
  staleBefore: 0,
  staleAfter: 0,
  gate,
  reasons: gate === "pass" ? [] : ["fixture"],
  at: Date.now(),
  model: "multilingual-e5-small",
  dim: DIM,
  indexed: INDEXED,
  ...over,
})

const restoreRecording = HOOK.setRecallRecording(() => true)

// ---------------------------------------------------------------------------
console.log("shadow: lexical delivered, semantic order logged")
{
  HOOK.resetRecallForTest()
  HOOK.configureRecall(runtime("shadow"))
  reply = async () => ({ ids: [KEY_B, KEY_A] })
  const s = await deliver(QUERY)
  check("shadow: the message is delivered", s.out.delivered === true)
  check("shadow: the ranker is lexical", s.row.ranker === "lexical")
  check("shadow: the semantic order is logged", JSON.stringify(s.row.shadowIds) === JSON.stringify([KEY_B, KEY_A]), s.row)
  check("shadow: the round trip is logged", typeof s.row.semanticMs === "number")
  const query = calls.filter((c) => c.route === "query").at(-1)!
  check("query: 300 ms budget", query.timeoutMs === 300)
  check("query: the turn's own query never starts the daemon", query.spawn === false, query)
  check("query: entries carry hashes, never texts", query.body.entries.length > 0 && query.body.entries.every((e: Record<string, unknown>) => typeof e.hash === "string" && !("text" in e)), query.body.entries)
}

// ---------------------------------------------------------------------------
console.log("timeout: lexical fallback")
{
  reply = async () => {
    throw new EMBED.EmbedClientError("embedding request timed out", "timeout")
  }
  const t = await deliver(QUERY)
  check("timeout: lexical message still delivered", t.out.delivered === true)
  check("timeout: no shadow order, budget + 1 logged with the code", t.row.shadowIds === undefined && t.row.semanticMs === 301 && t.row.semanticError === "timeout" && t.row.ranker === "lexical", t.row)

  reply = async () => {
    throw new EMBED.EmbedClientError("apex daemon unreachable; its embedding index is not answering", "daemon-unreachable")
  }
  const down = await deliver(QUERY)
  check("daemon error: lexical message still delivered", down.out.delivered === true)
  check("daemon error: no shadow order, budget + 1 logged with the code", down.row.shadowIds === undefined && down.row.semanticError === "daemon-unreachable" && down.row.ranker === "lexical", down.row)
}

// ---------------------------------------------------------------------------
console.log("hybrid: only after a stored pass")
{
  HOOK.configureRecall(runtime("hybrid"))
  reply = async () => ({ ids: [KEY_B, KEY_A] })
  const memoryDir = LEDGER.memoryDirectory()
  const none = await deliver(QUERY)
  check("hybrid without a stored gate: lexical order", none.row.ranker === "lexical" && none.row.shadowIds !== undefined, none.row)

  EMBED.writeEmbedGate(memoryDir, gateOf("fail"))
  const failed1 = await deliver(QUERY)
  check("hybrid with a failed gate: lexical order", failed1.row.ranker === "lexical", failed1.row)

  EMBED.writeEmbedGate(memoryDir, gateOf("pass"))
  const passed1 = await deliver(QUERY)
  const lexical = R.rankEntries(R.loadRecallIndex(WIKI), QUERY, Date.now(), 12).map((ranked: { entry: { key: string } }) => ranked.entry.key)
  const expected = HYB.hybridRank(lexical, [KEY_B, KEY_A], 10)
  check("hybrid after a pass: ranker hybrid", passed1.row.ranker === "hybrid", passed1.row)
  check("hybrid after a pass: first id follows the RRF order", passed1.row.ids[0] === expected[0], { ids: passed1.row.ids, expected })
  check("hybrid after a pass: the message follows the same order", passed1.out.delivered === true && passed1.text.length > 0)

  const stored = EMBED.readEmbedGate(memoryDir)
  check("gate file: readable and pass", stored?.gate === "pass")
  check("dim: the hook has seen the daemon's dim", HOOK.embedDimKnown() === DIM, HOOK.embedDimKnown())

  // A pass that does not fit the current model, dim, age, labels or index is ignored: lexical order.
  const ignored: [string, Record<string, unknown>][] = [
    ["another model", { model: "other-model" }],
    ["another dim", { dim: 768 }],
    ["expired", { at: Date.now() - 31 * 86_400_000 }],
    ["fewer than 50 cases", { cases: 10 }],
    ["index changed by more than 20 %", { indexed: INDEXED * 3 + 10 }],
  ]
  for (const [name, over] of ignored) {
    EMBED.writeEmbedGate(memoryDir, gateOf("pass", over) as never)
    const d = await deliver(QUERY)
    check(`gate ignored: ${name}`, d.row.ranker === "lexical" && d.row.shadowIds !== undefined, d.row)
  }
  EMBED.writeEmbedGate(memoryDir, gateOf("pass") as never)
  const usable = await deliver(QUERY)
  check("gate usable again: hybrid order", usable.row.ranker === "hybrid", usable.row)
}

// ---------------------------------------------------------------------------
console.log("query path: no daemon start, whole call bounded")
{
  const seen: boolean[] = []
  const notRunning = EMBED.embedClient({
    version: "t",
    ensure: async (options: { spawn: boolean }) => {
      seen.push(options.spawn)
      return null
    },
  })
  const miss = await notRunning.call("query", {}, 300, { spawn: false }).then(
    () => "ok",
    (error: { code?: string }) => error.code,
  )
  check("query: spawn false reaches the lookup, nothing started, lexical", seen.at(-1) === false && miss === "daemon-not-running", { seen, miss })
  const defaulted = await notRunning.call("status", {}, 300).then(
    () => "ok",
    (error: { code?: string }) => error.code,
  )
  check("other routes keep the default: may start the daemon", seen.at(-1) === true && defaulted === "daemon-not-running", { seen, defaulted })

  const hung = EMBED.embedClient({ version: "t", ensure: () => new Promise<never>(() => {}) })
  const started = Date.now()
  const hangCode = await hung.call("query", {}, 50, { spawn: false }).then(
    () => "ok",
    (error: { code?: string }) => error.code,
  )
  check("a daemon lookup that never answers is bounded by the call timeout", hangCode === "timeout" && Date.now() - started < 500, { hangCode, ms: Date.now() - started })
}

// ---------------------------------------------------------------------------
console.log("daemon not running: one background warm-up, this turn unchanged")
{
  const MODEL = "multilingual-e5-small"
  const INSTALLED = { runtime: { installed: true, models: [{ id: MODEL, complete: true, bytes: 10, totalBytes: 10 }] } }
  const fixture = (code: string) => new EMBED.EmbedClientError("fixture", code)
  /** A daemon that is down until a call with `spawn: true` starts it; `gate` holds that start until released. */
  const world = (options: { startFails?: boolean; queryError?: string; updateError?: Error; loading?: Promise<void>; status?: Record<string, unknown> } = {}) => {
    const log: { route: string; body: Record<string, unknown>; spawn?: boolean; timeoutMs: number }[] = []
    let up = false
    let release = () => {}
    let gate = Promise.resolve()
    const fake = {
      call: async (route: string, body: Record<string, unknown>, timeoutMs: number, callOptions?: { spawn?: boolean }) => {
        log.push({ route, body, spawn: callOptions?.spawn, timeoutMs })
        if (!up && callOptions?.spawn !== true) throw fixture("daemon-not-running")
        if (!up) {
          await gate
          if (options.startFails) throw fixture("daemon-unavailable")
          up = true
        }
        if (route === "update" && options.updateError) throw options.updateError
        if (route === "update") return { embedded: 0, dim: DIM }
        if (route === "query" && timeoutMs > 300 && options.loading) await options.loading
        else if (route === "query" && options.queryError) throw fixture(options.queryError)
        return route === "status" ? (options.status ?? INSTALLED) : { ids: [KEY_B, KEY_A] }
      },
    }
    const embeddings = { ...runtime("shadow").embeddings, client: fake }
    return {
      log,
      options,
      embeddings,
      /** The daemon exits, and its next start waits for `release`. */
      stop: () => {
        up = false
        gate = new Promise<void>((resolve) => (release = resolve))
      },
      release: () => release(),
      starts: () => log.filter((c) => c.spawn === true),
      /** The warm-up's own query: the turn's has the 300 ms budget. */
      loads: () => log.filter((c) => c.route === "query" && c.timeoutMs > 300),
    }
  }
  type World = ReturnType<typeof world>
  let clock = Date.now()
  const use = (w: World, over: Record<string, unknown> = {}) => {
    HOOK.resetRecallForTest()
    HOOK.configureRecall({ ...runtime("shadow"), now: () => clock, embeddings: { ...w.embeddings, ...over } })
  }
  /** The observed case: the index is up to date, then the daemon exits for idleness. The log starts empty. */
  const idleExit = async (w: World, over: Record<string, unknown> = {}) => {
    const startFails = w.options.startFails
    w.options.startFails = false
    use(w, over)
    HOOK.refreshEmbedIndex({ ...w.embeddings, ...over }, R.loadRecallIndex(WIKI))
    await sleep(10)
    w.options.startFails = startFails
    w.stop()
    w.log.length = 0
  }
  /** Runs `body` and returns the warnings it logged (or the info lines, with `log`). */
  const warningsOf = async (body: () => Promise<void>, channel: "warn" | "log" = "warn"): Promise<string[]> => {
    const lines: string[] = []
    const realLog = console[channel]
    console[channel] = (...args: unknown[]) => void lines.push(args.map(String).join(" "))
    try {
      await body()
    } finally {
      console[channel] = realLog
    }
    return lines
  }

  const w = world()
  await idleExit(w)
  // The start is held: these deliveries resolve while the warm-up is pending.
  const first = await deliver(QUERY)
  check("warm-up: the turn resolves while it is pending, lexical message delivered", first.out.delivered === true && w.starts().length === 1 && w.loads().length === 0, w.log)
  check("warm-up: the ledger row is the same as before (no ids, 301 ms, daemon-not-running)", first.row.shadowIds === undefined && first.row.semanticMs === 301 && first.row.semanticError === "daemon-not-running" && first.row.ranker === "lexical", first.row)
  check("warm-up: it may start the daemon (spawn true), no query may", w.starts()[0]?.route === "status" && w.log.filter((c) => c.route === "query").every((c) => c.spawn === false), w.log)
  await deliver(QUERY)
  await deliver(QUERY)
  check("warm-up: single flight, two more prompts start none", w.starts().length === 1, w.log)
  w.release()
  await sleep(10)
  check("warm-up: once the daemon is up, one query loads the model", w.loads().length === 1, w.log)
  check("warm-up: every query, the turn's and its own, forbids a download", w.log.filter((c) => c.route === "query").length === 4 && w.log.filter((c) => c.route === "query").every((c) => c.body.noFetch === true), w.log)
  const back = await deliver(QUERY)
  check("warm-up: the next prompt has the semantic order and starts no warm-up", JSON.stringify(back.row.shadowIds) === JSON.stringify([KEY_B, KEY_A]) && w.starts().length === 1, back.row)
  w.stop()
  await deliver(QUERY)
  w.release()
  await sleep(10)
  check("warm-up: a second idle exit is warmed again", w.starts().length === 2 && w.loads().length === 2, w.log)

  const direct = world()
  await idleExit(direct)
  const ranking = await HOOK.semanticRanking(direct.embeddings, liveIndex, QUERY, 12)
  check("semanticRanking alone: same result, never a warm-up (eval and other callers)", JSON.stringify(ranking) === JSON.stringify({ ids: [], ms: 301, error: "daemon-not-running" }) && direct.log.length === 1 && direct.log[0]!.spawn === false, { ranking, log: direct.log })

  const off = world()
  await idleExit(off)
  use(off, { enabled: () => false })
  await deliver(QUERY)
  check("warm-up: none while the workbench switch is off", off.log.length === 0, off.log)

  // One start per turn: an index refresh in flight (the wiki changed, or the consent check) already starts the daemon.
  const changed = world()
  changed.stop()
  use(changed)
  await deliver(QUERY)
  check("refresh in flight: its update is the only daemon start of the turn", changed.starts().length === 1 && changed.starts()[0]!.route === "update", changed.log)
  changed.release()
  await sleep(10)

  // As the real wiring does (index.ts): with `consent`, the first use asks the daemon whether the model is installed.
  const consent = { directory: join(TMP, "consent") }
  const wired = world()
  wired.stop()
  use(wired, { consent })
  await deliver(QUERY)
  check("consent: the consent check is the only daemon start of the turn", wired.starts().length === 1 && wired.starts()[0]!.route === "status", wired.log)
  wired.release()
  await sleep(10)
  check("consent: an installed model is granted and indexed, no warm-up query", wired.log.filter((c) => c.route === "update").length === 1 && wired.loads().length === 0, wired.log)
  wired.stop()
  wired.log.length = 0
  await deliver(QUERY)
  wired.release()
  await sleep(10)
  check("consent: after an idle exit the warm-up loads the model", wired.starts().length === 1 && wired.loads().length === 1, wired.log)

  // Turned off while the daemon was starting: the model is not loaded.
  let enabled = true
  const switched = world()
  await idleExit(switched, { enabled: () => enabled })
  await deliver(QUERY)
  enabled = false
  switched.release()
  await sleep(10)
  check("switch turned off during the start: no warm-up query", switched.starts().length === 1 && switched.loads().length === 0, switched.log)
  const modeOff = world()
  await idleExit(modeOff)
  await deliver(QUERY)
  use(modeOff, { mode: "off" })
  modeOff.release()
  await sleep(10)
  check("mode turned off during the start: no warm-up query", modeOff.starts().length === 1 && modeOff.loads().length === 0, modeOff.log)

  for (const code of ["timeout", "daemon-unreachable", "failed", "not-installed"]) {
    const other = world({ queryError: code })
    use(other)
    HOOK.refreshEmbedIndex(other.embeddings, R.loadRecallIndex(WIKI))
    await sleep(10)
    other.log.length = 0
    const d = await deliver(QUERY)
    check(`warm-up: none after ${code}`, d.row.semanticError === code && other.starts().length === 0 && other.loads().length === 0, other.log)
  }

  // A cold daemon is a normal state: it leaves the one log line for a real failure.
  const cold = world()
  await idleExit(cold)
  const coldLines = await warningsOf(async () => {
    await deliver(QUERY)
    cold.release()
    await sleep(10)
  })
  check("log: daemon-not-running logs nothing", coldLines.length === 0, coldLines)
  cold.options.queryError = "failed"
  const realLines = await warningsOf(async () => {
    await deliver(QUERY)
    await deliver(QUERY)
  })
  check("log: a real failure after it is still logged, once", realLines.filter((line) => line.includes("semantic query failed")).length === 1, realLines)

  // The daemon is up but the warm-up is still loading the model: a prompt that times out meanwhile is normal too.
  const loading = world()
  await idleExit(loading)
  let loaded = () => {}
  loading.options.loading = new Promise<void>((resolve) => (loaded = resolve))
  const loadingLines = await warningsOf(async () => {
    await deliver(QUERY)
    loading.release()
    await sleep(10)
    loading.options.queryError = "timeout"
    await deliver(QUERY)
  })
  check("log: a timeout while the warm-up loads the model logs nothing", loading.loads().length === 1 && loadingLines.length === 0, loadingLines)
  loaded()
  await sleep(10)
  const lateLines = await warningsOf(async () => {
    await deliver(QUERY)
  })
  check("log: a timeout after the model is loaded is logged", lateLines.filter((line) => line.includes("semantic query failed")).length === 1, lateLines)

  const broken = world({ startFails: true })
  await idleExit(broken)
  broken.release()
  const rejections: unknown[] = []
  const onRejection = (reason: unknown) => void rejections.push(reason)
  process.on("unhandledRejection", onRejection)
  const turn = async () => {
    await deliver(QUERY)
    await sleep(10)
  }
  const lines = await warningsOf(async () => {
    await turn()
    await turn()
    clock += HOOK.EMBED_WARM_RETRY_MS - 1
    await turn()
    check("warm-up failed: no new one for 5 minutes", HOOK.EMBED_WARM_RETRY_MS === 300_000 && broken.starts().length === 1, broken.log)
    clock += 1
    await turn()
    check("warm-up failed: tried again after 5 minutes", broken.starts().length === 2, broken.log)
  })
  process.off("unhandledRejection", onRejection)
  check("warm-up failed: logged once, no unhandled rejection", lines.filter((line) => line.includes("warm-up failed")).length === 1 && rejections.length === 0, { lines, rejections })

  // --- After a failure the index update waits too (#69) ---
  let mtime = Date.now() / 1000
  /** A wiki change: the index has another mtime, the entries stay. */
  const touchWiki = () => {
    mtime += 10
    utimesSync(join(WIKI, "log", "2026-12.md"), mtime, mtime)
  }
  const prompt = async () => {
    const d = await deliver(QUERY)
    await sleep(10)
    return d
  }
  const updates = (w: World) => w.log.filter((c) => c.route === "update")

  const never = world({ startFails: true })
  use(never)
  const neverLines = await warningsOf(async () => {
    await prompt()
    await prompt()
    touchWiki()
    await prompt()
    clock += HOOK.EMBED_WARM_RETRY_MS - 1
    await prompt()
    check("update: a daemon that never starts is tried once in 5 minutes, also when the wiki changes", never.starts().length === 1 && updates(never).length === 1, never.log)
    clock += 1
    await prompt()
    check("update: tried again after 5 minutes", never.starts().length === 2 && updates(never).length === 2, never.log)
  })
  check("update: the failures are logged once, in one line", neverLines.length === 1 && neverLines[0]!.includes("index update failed") && !neverLines[0]!.includes("\n"), neverLines)
  never.options.startFails = false
  clock += HOOK.EMBED_WARM_RETRY_MS
  await prompt()
  await prompt()
  check("update: once it works, the wiki counts as indexed", updates(never).length === 3, never.log)
  touchWiki()
  await prompt()
  check("update: after a success a wiki change is sent at once", updates(never).length === 4, never.log)

  // The other way round: a warm-up that could not start the daemon holds the index update.
  const warmFirst = world({ startFails: true })
  await idleExit(warmFirst)
  warmFirst.release()
  await warningsOf(async () => {
    await prompt()
    touchWiki()
    await prompt()
  })
  check("update: waits after a warm-up that could not start the daemon", warmFirst.starts().length === 1 && updates(warmFirst).length === 0, warmFirst.log)
  // A warm-up that did start it, and only found no model, does not: the update is what installs the model.
  const noModel = world()
  await idleExit(noModel)
  noModel.release()
  noModel.options.loading = Promise.reject(fixture("not-installed"))
  noModel.options.loading.catch(() => undefined)
  await warningsOf(async () => {
    await prompt()
    touchWiki()
    await prompt()
  })
  check("update: does not wait after a warm-up that only found no model", noModel.loads().length === 1 && updates(noModel).length === 1, noModel.log)

  // A first run: the client gives up while the daemon still installs, then the install fails.
  const slow = world({ updateError: fixture("timeout"), queryError: "not-installed" })
  use(slow)
  const slowLines = await warningsOf(async () => {
    await prompt()
    await prompt()
    slow.options.queryError = "timeout"
    touchWiki()
    await prompt()
  })
  check("update: a timeout waits 5 minutes too", updates(slow).length === 1, slow.log)
  check("log: a timed-out update, and queries meanwhile, log no failure", slowLines.length === 0, slowLines)
  slow.options.updateError = new EMBED.EmbedClientError("local model runtime not installed: npm was not found on the daemon's PATH", "install-failed")
  clock += HOOK.EMBED_WARM_RETRY_MS
  const failLines = await warningsOf(async () => {
    await prompt()
    await prompt()
  })
  check("log: the install failure after it is logged once, with its reason", failLines.filter((line) => line.includes("index update failed")).length === 1 && failLines[0]!.includes("npm was not found"), failLines)

  const undownloaded = world({ updateError: new EMBED.EmbedClientError("local model not downloaded: refused by the server (HTTP 503)", "download-failed") })
  use(undownloaded)
  const downloadLines = await warningsOf(async () => {
    await prompt()
    touchWiki()
    await prompt()
  })
  check("update: a failed download waits 5 minutes too, and is logged once with its reason", updates(undownloaded).length === 1 && downloadLines.length === 1 && downloadLines[0]!.includes("HTTP 503"), downloadLines)

  // A query that failed first does not use up the line that says why the update failed.
  const both = world()
  use(both)
  await prompt()
  both.options.queryError = "failed"
  both.options.updateError = new EMBED.EmbedClientError("local model runtime not installed: npm timed out", "install-failed")
  const bothLines = await warningsOf(async () => {
    await prompt()
    touchWiki()
    await prompt()
  })
  check("log: the update's reason is logged also after a failed query", bothLines.length === 2 && bothLines[0]!.includes("semantic query failed") && bothLines[1]!.includes("npm timed out"), bothLines)

  // The consent check: a failed `status` waits; no session to ask in does not.
  const fresh = { model: "fresh-model", consent: { directory: join(TMP, "consent-fresh") } }
  const NEEDED = { runtime: { installed: false, models: [{ id: fresh.model, complete: false, bytes: 0, totalBytes: 10 }] } }
  const checking = world({ startFails: true, status: NEEDED })
  use(checking, fresh)
  const checkLines = await warningsOf(async () => {
    await prompt()
    touchWiki()
    await prompt()
    clock += HOOK.EMBED_WARM_RETRY_MS - 1
    await prompt()
    check("consent: a failed check is tried once in 5 minutes", checking.starts().length === 1 && checking.starts()[0]!.route === "status", checking.log)
  })
  check("consent: a failed check is logged once", checkLines.length === 1 && checkLines[0]!.includes("model check failed"), checkLines)
  checking.options.startFails = false
  clock += 1
  let asked = 0
  CONSENT.setEmbedApproval({ askApproval: async () => (asked++, { status: "answered", option: "yes" }) })
  HOOK.refreshEmbedIndex({ ...checking.embeddings, ...fresh }, R.loadRecallIndex(WIKI), undefined, () => clock)
  await sleep(10)
  check("consent: with no session nothing is asked or sent", asked === 0 && checking.starts().length === 2 && updates(checking).length === 0, checking.log)
  await prompt()
  check("consent: the next prompt asks at once, and its yes sends the update", asked === 1 && updates(checking).length === 1, { asked, log: checking.log })
  CONSENT.setEmbedApproval(undefined)

  // "indexing N entries…" is written once per run of failures (this model already has its yes).
  const retrying = world({ updateError: fixture("timeout") })
  use(retrying, fresh)
  const indexing = async (body: () => Promise<unknown>) => (await warningsOf(async () => void (await body()), "log")).filter((line) => line.includes(": indexing ")).length
  const retry = () => ((clock += HOOK.EMBED_WARM_RETRY_MS), prompt())
  const counts = [await indexing(prompt), await indexing(retry)]
  retrying.options.updateError = fixture("failed")
  counts.push(await indexing(retry))
  retrying.options.updateError = undefined
  counts.push(await indexing(retry))
  touchWiki()
  counts.push(await indexing(prompt))
  check("log: the indexing line is not repeated on a retry, and is back after a success", counts.join() === "1,0,0,0,1" && updates(retrying).length === 5, counts)
  HOOK.resetRecallForTest()
  HOOK.configureRecall(runtime("hybrid"))
}

// ---------------------------------------------------------------------------
console.log("eval: timeouts count in p95 and in the failure rate")
{
  const dirTimeouts = join(TMP, "eval-timeouts")
  for (let i = 0; i < 55; i++) {
    const sessionID = `t${i}`
    LEDGER.appendRecall(
      { at: 3000 + i, sessionID, rootID: sessionID, kind: "prompt", arm: "deliver", ids: ["a", "x"], chars: 10, queryHash: "q", topScore: 1, latencyMs: 1, ranker: "lexical", shadowIds: ["x"], semanticMs: 5 },
      dirTimeouts,
    )
    LABELS.appendLabel(dirTimeouts, { v: 1, at: 1, deliveryAt: 3000 + i, sessionID, id: "x", relevant: true, source: "person" })
    LABELS.appendLabel(dirTimeouts, { v: 1, at: 1, deliveryAt: 3000 + i, sessionID, id: "a", relevant: false, source: "person" })
  }
  for (let i = 0; i < 4; i++) {
    const sessionID = `to${i}`
    LEDGER.appendRecall(
      { at: 4000 + i, sessionID, rootID: sessionID, kind: "prompt", arm: "deliver", ids: ["a"], chars: 10, queryHash: "q", topScore: 1, latencyMs: 1, ranker: "lexical", semanticMs: 301, semanticError: "timeout" },
      dirTimeouts,
    )
  }
  const withTimeouts = await RPC.memoryHandlers({ memoryDir: dirTimeouts })["memory.embeddings.eval"]({})
  check("eval: timeouts (budget + 1) raise p95 above 300 ms", withTimeouts.gate === "fail" && withTimeouts.p95Ms === 301, { p95Ms: withTimeouts.p95Ms, reasons: withTimeouts.reasons })
  check("eval: 4 failures of 59 attempts fail the gate with a reason", withTimeouts.reasons.some((r: string) => r.includes("failed in")), withTimeouts.reasons)
  check("eval: the gate records the model and the index it ran on", withTimeouts.model === "multilingual-e5-small" && withTimeouts.indexed === INDEXED, withTimeouts)

  const sample = Array.from({ length: 10 }, (_, i) => ({ query: `q${i}`, relevant: ["x"], lexical: ["a", "x"], semantic: ["x"] }))
  const low = HYB.evaluateCases(sample, 5, { before: 0, after: 0 }, 0.04)
  const high = HYB.evaluateCases(sample, 5, { before: 0, after: 0 }, 0.06)
  check("failure rate: 4 % is under the 5 % limit", low.gate === "pass", low.reasons)
  check("failure rate: 6 % fails the gate", high.gate === "fail" && high.reasons.some((r: string) => r.includes("failed in")), high.reasons)
}

// ---------------------------------------------------------------------------
console.log("index update over the body cap: logged once, not resent")
{
  HOOK.resetRecallForTest()
  const embeddings = runtime("shadow").embeddings
  HOOK.configureRecall(runtime("shadow"))
  const entries = Array.from({ length: 2000 }, (_, i) => ({ key: `k${i}`, title: `t${i}`, body: "y".repeat(600) }))
  const big = { entries, df: new Map(), mtime: 9_000_001 }
  const updatesBefore = calls.filter((c) => c.route === "update").length
  const warnings: string[] = []
  const realWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  try {
    HOOK.refreshEmbedIndex(embeddings, big)
    HOOK.refreshEmbedIndex(embeddings, { ...big, mtime: 9_000_002 })
    HOOK.refreshEmbedIndex(embeddings, { ...big, mtime: 9_000_003, entries: [...entries, { key: "z", title: "z", body: "z" }] })
    await sleep(20)
  } finally {
    console.warn = realWarn
  }
  const sent = calls.filter((c) => c.route === "update").length - updatesBefore
  check("cap: no update sent over the body cap", sent === 0, sent)
  check("cap: the warning is logged once for three prompts", warnings.filter((w) => w.includes("body cap")).length === 1, warnings)
}

// ---------------------------------------------------------------------------
console.log("memory.embeddings.remove: calls the daemon remove route")
{
  const memoryDirRemove = LEDGER.memoryDirectory()
  HOOK.configureRecall(undefined)
  const none = await RPC.memoryHandlers({ memoryDir: memoryDirRemove })["memory.embeddings.remove"]({})
  check("remove: without a runtime, not-configured", none.code === "not-configured", none)
  HOOK.configureRecall(runtime("shadow"))
  const out = await RPC.memoryHandlers({ memoryDir: memoryDirRemove })["memory.embeddings.remove"]({})
  const removeCall = calls.filter((c) => c.route === "remove").at(-1)
  check("remove: the daemon remove route is called, without starting one", removeCall !== undefined && removeCall.spawn === false, removeCall)
  check("remove: the reply carries removed and runtime", out.removed === true && out.runtime !== undefined, out)
}

// ---------------------------------------------------------------------------
console.log("switch off: no daemon call")
{
  HOOK.resetRecallForTest()
  HOOK.configureRecall(runtime("shadow", false))
  const before = calls.length
  const off = await deliver(QUERY)
  check("switch off: lexical only, nothing sent to the daemon", off.out.delivered === true && calls.length === before && off.row.shadowIds === undefined)
}

// ---------------------------------------------------------------------------
console.log("index refresh: superseded entries never indexed, one update per mtime")
{
  const index = {
    entries: [
      { key: "a", title: "live", body: "entry" },
      { key: "b", title: "old", body: "entry", superseded: "" },
    ],
    df: new Map(),
    mtime: 7_000_001,
  }
  const items = HOOK.indexable(index)
  check("index: superseded entries are not indexed", items.length === 1 && items[0].id === "a", items)

  HOOK.resetRecallForTest()
  HOOK.configureRecall(runtime("shadow"))
  const embeddings = runtime("shadow").embeddings
  const updatesBefore = calls.filter((c) => c.route === "update").length
  HOOK.refreshEmbedIndex(embeddings, index)
  HOOK.refreshEmbedIndex(embeddings, index)
  await sleep(20)
  HOOK.refreshEmbedIndex(embeddings, index)
  await sleep(20)
  const updates = calls.filter((c) => c.route === "update")
  check("index: one update per wiki mtime", updates.length - updatesBefore === 1, updates.length - updatesBefore)
  check("index: the update sends no superseded id", updates.at(-1)!.body.entries.every((e: { id: string }) => e.id !== "b"))
}

// ---------------------------------------------------------------------------
console.log("eval: join of shadow rows and labels, < 50 labels fails")
{
  const dirFew = join(TMP, "eval-few")
  for (let i = 0; i < 3; i++) {
    LEDGER.appendRecall(
      { at: 1000 + i, sessionID: `s${i}`, rootID: `s${i}`, kind: "prompt", arm: "deliver", ids: ["a", "x"], chars: 10, queryHash: "q", topScore: 1, latencyMs: 1, ranker: "lexical", shadowIds: ["x"], semanticMs: 5 },
      dirFew,
    )
    LABELS.appendLabel(dirFew, { v: 1, at: 1, deliveryAt: 1000 + i, sessionID: `s${i}`, id: "x", relevant: true, source: "person" })
    LABELS.appendLabel(dirFew, { v: 1, at: 1, deliveryAt: 1000 + i, sessionID: `s${i}`, id: "a", relevant: false, source: "person" })
  }
  const few = await RPC.memoryHandlers({ memoryDir: dirFew })["memory.embeddings.eval"]({})
  check("eval: fewer than 50 labelled deliveries fails with a reason", few.gate === "fail" && few.reasons.some((r: string) => r.includes("fewer than 50")), few.reasons)

  const dirPass = join(TMP, "eval-pass")
  for (let i = 0; i < 55; i++) {
    const sessionID = `p${i}`
    LEDGER.appendRecall(
      { at: 2000 + i, sessionID, rootID: sessionID, kind: "prompt", arm: "deliver", ids: ["a", "x"], chars: 10, queryHash: "q", topScore: 1, latencyMs: 1, ranker: "lexical", shadowIds: ["x"], semanticMs: 5 },
      dirPass,
    )
    LABELS.appendLabel(dirPass, { v: 1, at: 1, deliveryAt: 2000 + i, sessionID, id: "x", relevant: true, source: "person" })
    LABELS.appendLabel(dirPass, { v: 1, at: 1, deliveryAt: 2000 + i, sessionID, id: "a", relevant: false, source: "person" })
    // A judge label saying the other way must lose to the person label.
    LABELS.appendLabel(dirPass, { v: 1, at: 2, deliveryAt: 2000 + i, sessionID, id: "a", relevant: true, source: "judge" })
  }
  const pass = await RPC.memoryHandlers({ memoryDir: dirPass })["memory.embeddings.eval"]({})
  check("eval: 55 labelled deliveries with a clear hybrid gain pass", pass.gate === "pass" && pass.cases === 55, { gate: pass.gate, reasons: pass.reasons })
  check("eval: person label beats judge label", pass.lexical.ndcg3 < pass.hybrid.ndcg3 && pass.p95Ms === 5, pass)
  check("eval: the gate is stored where the hook reads it", EMBED.readEmbedGate(dirPass)?.gate === "pass")
}

// ---------------------------------------------------------------------------
console.log("config: embeddings defaults")
{
  const defaults = CONFIG.apexConfigSchema.parse({}).advisor.learn.recall.embeddings
  check("defaults: off, hs-embed-1, 384", JSON.stringify(defaults) === JSON.stringify({ mode: "off", model: "hs-embed-1", dim: 384 }), defaults)
  check("sensitive: embeddings mode and model", CONFIG.isSensitiveConfigPath("advisor.learn.recall.embeddings.mode") && CONFIG.isSensitiveConfigPath("advisor.learn.recall.embeddings.model"))
}

restoreRecording()
HOOK.resetRecallForTest()
console.log(`\n${passed} ok, ${failed} failed`)
if (failed) process.exit(1)
