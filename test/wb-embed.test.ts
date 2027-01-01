/**
 * W14 embeddings: consent before any install or download, the embedding index (hash, model, dim, staleness), RRF and
 * hybrid fallback, the eval gate math, and the daemon's `/workbench/embed/…` replies. Fakes only: no npm, no network,
 * no model files. The state directory is a temp folder.
 *
 * Run: bun test/wb-embed.test.ts
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import type { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  decodeVector,
  emptyIndex,
  indexStatus,
  loadEmbedIndex,
  planUpdate,
  saveEmbedIndex,
  searchIndex,
  textHash,
  withVectors,
} from "../core/embed-index.js"
import { GATE_MAX_P95_MS, evaluateCases, hybridRank, ndcgAt, percentile, recallAt, rrfScores, type EvalCase } from "../core/recall-hybrid.js"
import {
  MODELS,
  RUNTIME_LOCK,
  RuntimeNotAllowed,
  createEmbedder,
  installEnv,
  RUNTIME_PACKAGE,
  RUNTIME_VERSION,
  STUBBED_PACKAGES,
  ensureModel,
  fileHashes,
  installRuntime,
  installed,
  pruneRuntime,
  removeRuntime,
  runtimeDirectory,
  runtimeStatus,
  singleFlight,
  writeRuntimeManifest,
  type Embedder,
  type RuntimeIO,
} from "../daemon/model-runtime.js"
import { ModelWorkerClient, type Lane, type ModelJob } from "../daemon/model-worker.js"
import { batchesOf, createEmbedRoute, embedIndexParses, embedRequests, entriesOf } from "../daemon/embed.js"
import { workbenchRoute } from "../daemon/routes.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const DIM = 384
const MODEL = "multilingual-e5-small"

// Fake embedder: one bucket per word, normalised. Texts sharing words get close vectors; no model involved.
const bucket = (word: string): number => {
  let h = 0
  for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return h % DIM
}
function fakeVector(text: string): Float32Array {
  const v = new Float32Array(DIM)
  for (const word of text.toLowerCase().split(/\W+/)) if (word) v[bucket(word)]! += 1
  const norm = Math.hypot(...v) || 1
  return v.map((x) => x / norm)
}

const calls = { fetch: 0, install: 0, embedder: 0 }
const realFetch = globalThis.fetch
globalThis.fetch = (async () => {
  calls.fetch++
  throw new Error("network is off in tests")
}) as unknown as typeof fetch

const fakeEmbedder = async (id: string, allowed: boolean): Promise<Embedder> => {
  if (!allowed) throw new RuntimeNotAllowed()
  calls.embedder++
  return { model: id, dim: DIM, embed: async (texts) => texts.map(fakeVector) }
}
const fakeInstall = async (allowed: boolean) => {
  if (!allowed) throw new RuntimeNotAllowed()
  calls.install++
  return runtimeStatus(base)
}

const base = mkdtempSync(join(tmpdir(), "wb-embed-"))
const route = createEmbedRoute({ base, embedder: fakeEmbedder, install: fakeInstall })
// The fake embedder and installer are injected into `route`; the `workbench` switch is tested through workbenchRoute.
const post = (path: string, body: Record<string, unknown>) => route("POST", `/workbench/embed/${path}`, { workbench: true, ...body })
const ok = (reply: { status: number; body: unknown } | null): Record<string, any> => (reply?.body ?? {}) as Record<string, any>

const corpus = [
  { id: "a", text: "deploy the staging server with docker compose" },
  { id: "b", text: "the user prefers short answers in spanish" },
  { id: "c", text: "tunnel to the office router uses port 8443" },
]
// Query entries are {id, hash} pairs (the plugin never sends texts with a query).
const hashed = (list: readonly { id: string; text: string }[]) => list.map((entry) => ({ id: entry.id, hash: textHash(entry.text) }))

console.log("consent and downloads")
{
  const before = { fetch: calls.fetch }
  let refused = 0
  try {
    await installRuntime(false, base)
  } catch (err) {
    if (err instanceof RuntimeNotAllowed) refused++
  }
  try {
    await ensureModel(MODEL, false, base)
  } catch (err) {
    if (err instanceof RuntimeNotAllowed) refused++
  }
  try {
    await createEmbedder(MODEL, false, base)
  } catch (err) {
    if (err instanceof RuntimeNotAllowed) refused++
  }
  check("consent: install, model download and embedder refuse without consent", refused === 3)
  check("consent: no fetch happened", calls.fetch === before.fetch)
  check("consent: no runtime directory created", !existsSync(runtimeDirectory(base)))
}

console.log("daemon routes")
{
  const off = await workbenchRoute("POST", "/workbench/embed/status", {})
  check("route: workbench off leaves the embed path to main (null, so main's 404)", off === null)
  check("route: other prefixes are not owned", (await workbenchRoute("POST", "/workbench/other/x", { workbench: true })) === null)

  const noConsentUpdate = ok(await post("update", { model: MODEL, entries: corpus }))
  check("route: update without consent refused", noConsentUpdate.code === "no-consent")
  const noConsentQuery = ok(await post("query", { model: MODEL, query: "docker", entries: hashed(corpus) }))
  check("route: query without consent refused", noConsentQuery.code === "no-consent")
  const embedBefore = calls.embedder
  const installBefore = calls.install
  const noConsentInstall = ok(await post("install", { consent: false }))
  check("route: install without consent refused before the installer runs", noConsentInstall.code === "no-consent" && calls.install === installBefore)
  check("route: refused routes never built an embedder", calls.embedder === embedBefore)
  check("route: refused update wrote no index", !existsSync(join(base, "apex", "embed", `${MODEL}.json`)))

  const status0 = ok(await post("status", { model: MODEL }))
  check("route: status with no index and no entries", status0.indexed === 0 && status0.stale === null && status0.dim === DIM, JSON.stringify(status0))
  check("route: status reports the runtime as not installed", status0.runtime?.installed === false)

  const bad = ok(await post("update", { consent: true, model: MODEL, entries: [{ id: "", text: "x" }] }))
  check("route: malformed entries refused", bad.code === "bad-request")
  const unknown = ok(await post("status", { model: "embeddinggemma-2-q4" }))
  check("route: unknown or unsupported model refused", unknown.code === "unsupported")

  const up = ok(await post("update", { consent: true, model: MODEL, entries: corpus }))
  check("route: update embeds every new entry", up.embedded === 3 && up.indexed === 3 && up.stale === 0 && up.dim === DIM, JSON.stringify(up))
  const builtBefore = calls.embedder
  const again = ok(await post("update", { consent: true, model: MODEL, entries: corpus }))
  check("route: second update with the same texts embeds nothing", again.embedded === 0 && again.removed === 0)
  check("route: an update with nothing new does not load the model", calls.embedder === builtBefore)
  const warm = ok(await post("query", { consent: true, model: MODEL, query: "warm-up", limit: 1, entries: [] }))
  check("route: the recall warm-up query (no entries) loads the model and ranks nothing", calls.embedder === builtBefore + 1 && Array.isArray(warm.ids) && warm.ids.length === 0, JSON.stringify(warm))

  const q = ok(await post("query", { consent: true, model: MODEL, query: "docker staging deploy", limit: 2, entries: hashed(corpus) }))
  check("route: query ranks the matching entry first", Array.isArray(q.ids) && q.ids[0] === "a", JSON.stringify(q))
  check("route: query honours limit", q.ids?.length === 2)

  const changed = [{ id: "a", text: "deploy the production server" }, corpus[1]!, corpus[2]!]
  const st = ok(await post("status", { model: MODEL, entries: changed }))
  check("route: status counts a changed text as stale", st.stale === 1 && st.indexed === 3, JSON.stringify(st))
  const qStale = ok(await post("query", { consent: true, model: MODEL, query: "docker staging deploy", limit: 5, entries: hashed(changed) }))
  check("route: stale vector is never ranked", !qStale.ids.includes("a"))

  const dropped = [corpus[1]!]
  const rm = ok(await post("update", { consent: true, model: MODEL, entries: dropped }))
  check("route: update removes ids that left the corpus", rm.removed === 2 && rm.indexed === 1 && rm.embedded === 0, JSON.stringify(rm))

  // The updates above ran the (fake) installer too: the runtime is missing in this state directory.
  const installsSoFar = calls.install
  const installReply = ok(await post("install", { consent: true }))
  check("route: install with consent runs the installer once", calls.install === installsSoFar + 1 && installReply.runtime !== undefined)
  const removed = ok(await post("remove", {}))
  check("route: remove answers removed", removed.removed === true)
  const empty = ok(await post("query", { consent: true, model: MODEL, query: "anything", entries: [] }))
  check("route: query without current entries ranks nothing", Array.isArray(empty.ids) && empty.ids.length === 0)
  check("route: unknown path under the prefix is not owned", (await workbenchRoute("POST", "/workbench/embed/nope", { workbench: true })) === null)
}

console.log("index")
{
  const path = join(base, "idx-check.json")
  const index = withVectors(emptyIndex(MODEL, DIM), [{ id: "a", hash: textHash("x"), vector: fakeVector("x") }])
  saveEmbedIndex(path, index)
  check("index: loads for the same model and dim", Object.keys(loadEmbedIndex(path, MODEL, DIM).records).length === 1)
  check("index: another model gives an empty index", Object.keys(loadEmbedIndex(path, "other", DIM).records).length === 0)
  check("index: another dim gives an empty index", Object.keys(loadEmbedIndex(path, MODEL, 256).records).length === 0)
  check("index: missing file gives an empty index", Object.keys(loadEmbedIndex(join(base, "none.json"), MODEL, DIM).records).length === 0)
  const plan = planUpdate(index, [{ id: "a", text: "x" }, { id: "b", text: "y" }])
  check("index: plan embeds only the new id", plan.missing.map((m) => m.id).join() === "b" && plan.removed.length === 0)
  const plan2 = planUpdate(index, [{ id: "a", text: "changed" }])
  check("index: plan re-embeds a changed hash", plan2.missing.length === 1 && plan2.missing[0]!.id === "a")
  check("index: hash is 16 hex", /^[0-9a-f]{16}$/.test(textHash("x")))
  const stats = indexStatus(index, new Map([["a", textHash("x")], ["b", textHash("y")]]))
  check("index: status counts stale and missing ids", stats.indexed === 1 && stats.stale === 1, JSON.stringify(stats))
  let threw = false
  try {
    withVectors(index, [{ id: "z", hash: "h", vector: new Float32Array(3) }])
  } catch {
    threw = true
  }
  check("index: a vector of the wrong dim is refused", threw)
  const sorted = searchIndex(index, fakeVector("x"), 5)
  check("index: search returns the stored id", sorted[0] === "a")
  check("index: file is JSON without number arrays", !readFileSync(path, "utf8").includes("[0."))
}

console.log("index cache: parsed once per file version")
{
  const cBase = mkdtempSync(join(tmpdir(), "wb-embed-idxcache-"))
  const cRoute = createEmbedRoute({ base: cBase, embedder: fakeEmbedder, install: fakeInstall })
  const cPost = (path: string, body: Record<string, unknown>) => cRoute("POST", `/workbench/embed/${path}`, { workbench: true, ...body })
  const cPath = join(cBase, "apex", "embed", `${MODEL}.json`)
  const query = { consent: true, model: MODEL, query: "docker staging deploy", limit: 2 }
  await cPost("update", { consent: true, model: MODEL, entries: corpus })
  const p0 = embedIndexParses.count
  const first = ok(await cPost("query", { ...query, entries: hashed(corpus) }))
  const second = ok(await cPost("query", { ...query, entries: hashed(corpus) }))
  const third = ok(await cPost("query", { ...query, entries: hashed(corpus) }))
  check("index cache: three queries on an unchanged file parse it once", embedIndexParses.count - p0 === 1, `${embedIndexParses.count - p0} parses`)
  check("index cache: cached answers equal the first answer", JSON.stringify(second.ids) === JSON.stringify(first.ids) && JSON.stringify(third.ids) === JSON.stringify(first.ids) && first.ids[0] === "a")
  saveEmbedIndex(cPath, emptyIndex(MODEL, DIM))
  const p1 = embedIndexParses.count
  const changed = ok(await cPost("query", { ...query, entries: hashed(corpus) }))
  check("index cache: a changed file is parsed again and its content is used", embedIndexParses.count - p1 === 1 && Array.isArray(changed.ids) && changed.ids.length === 0, JSON.stringify(changed))
  rmSync(cPath)
  const p2 = embedIndexParses.count
  const missing = ok(await cPost("query", { ...query, entries: hashed(corpus) }))
  check("index cache: a missing file gives an empty index and is not cached", Array.isArray(missing.ids) && missing.ids.length === 0 && embedIndexParses.count === p2)
  rmSync(cBase, { recursive: true, force: true })
}

console.log("ranking")
{
  const lexical = ["a", "b", "c", "d"]
  check("rrf: scores follow 1/(k+rank)", Math.abs(rrfScores([lexical], 60).get("a")! - 1 / 61) < 1e-12)
  check("rrf: a duplicate in one list counts once", Math.abs(rrfScores([["a", "a"]], 60).get("a")! - 1 / 61) < 1e-12)
  check("hybrid: empty semantic list keeps the lexical order", hybridRank(lexical, []).join() === "a,b,c,d")
  check("hybrid: a semantic hit pulls its id up", hybridRank(lexical, ["d"]).indexOf("d") < 3)
  check("hybrid: ties keep lexical order", hybridRank(["x", "y"], ["y", "x"]).join() === "x,y")
  check("hybrid: limit is applied", hybridRank(lexical, ["d", "c"], 2).length === 2)
  const relevant = new Set(["b"])
  check("metric: nDCG@3 of b at rank 2", Math.abs(ndcgAt(["a", "b"], relevant, 3) - 1 / Math.log2(3)) < 1e-12)
  check("metric: recall@3 with no relevant ids is 0", recallAt(["a"], new Set(), 3) === 0)
  check("metric: percentile is nearest-rank", percentile([1, 2, 3, 4, 100], 95) === 100 && percentile([5], 95) === 5 && percentile([], 95) === 0)
}

console.log("gate")
{
  const better: EvalCase[] = [
    { query: "q1", relevant: ["x"], lexical: ["a", "x"], semantic: ["x", "a"] },
    { query: "q2", relevant: ["y"], lexical: ["b", "c", "y"], semantic: ["y", "b"] },
  ]
  const pass = evaluateCases(better, 120, { before: 2, after: 2 })
  check("gate: passes when hybrid nDCG@3 beats lexical by 10 % and latency and stale hold", pass.gate === "pass" && pass.reasons.length === 0, JSON.stringify(pass.reasons))

  const same = evaluateCases(
    better.map((c) => ({ ...c, semantic: c.lexical })),
    120,
    { before: 0, after: 0 },
  )
  check("gate: equal rankings fail the relative gain", same.gate === "fail" && same.reasons.some((r) => r.includes("+10%")))

  const slow = evaluateCases(better, GATE_MAX_P95_MS + 1, { before: 0, after: 0 })
  check("gate: p95 above 300 ms fails", slow.gate === "fail" && slow.reasons.some((r) => r.includes("p95")))

  const stale = evaluateCases(better, 10, { before: 1, after: 2 })
  check("gate: a rise in stale deliveries fails", stale.gate === "fail" && stale.reasons.includes("stale deliveries rose"))

  const none = evaluateCases([], 10, { before: 0, after: 0 })
  check("gate: no labelled cases fail", none.gate === "fail" && none.reasons.includes("no labelled cases"))

  const zero = evaluateCases([{ query: "q", relevant: ["x"], lexical: ["a"], semantic: ["x"] }], 10, { before: 0, after: 0 })
  check("gate: zero lexical signal fails", zero.gate === "fail" && zero.reasons.some((r) => r.includes("zero")))
}

console.log("entries")
{
  check("entries: a valid list is kept", entriesOf([{ id: "a", text: "x" }])?.length === 1)
  check("entries: a missing id is refused", entriesOf([{ text: "x" }]) === undefined)
  check("entries: a non-list is refused", entriesOf({ id: "a" }) === undefined)
  check("entries: an oversized text is refused", entriesOf([{ id: "a", text: "x".repeat(9000) }]) === undefined)
}

console.log("runtime manifest")
{
  const root = mkdtempSync(join(tmpdir(), "wb-embed-manifest-"))
  const dir = runtimeDirectory(root)
  let refused = false
  try {
    await installRuntime(false, root)
  } catch (err) {
    refused = err instanceof RuntimeNotAllowed
  }
  check("manifest: refused install writes no manifest", refused && !existsSync(join(dir, "package.json")))

  writeRuntimeManifest(root)
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    dependencies: Record<string, string>
    overrides: Record<string, string>
  }
  check("manifest: transformers pinned exactly", manifest.dependencies[RUNTIME_PACKAGE] === RUNTIME_VERSION && RUNTIME_VERSION === "3.8.1")
  check("manifest: no stubbed package is a direct dependency", STUBBED_PACKAGES.every((name) => !(name in manifest.dependencies)))
  check(
    "manifest: overrides replace onnxruntime-node and sharp with local stubs",
    manifest.overrides["onnxruntime-node"] === "file:./stubs/onnxruntime-node" && manifest.overrides["sharp"] === "file:./stubs/sharp",
    JSON.stringify(manifest.overrides),
  )
  check(
    "manifest: every override target is a stub package on disk",
    Object.entries(manifest.overrides).every(([name, target]) => {
      const stub = join(dir, target.replace(/^file:/, ""))
      const pkg = JSON.parse(readFileSync(join(stub, "package.json"), "utf8")) as { name: string; main: string }
      return pkg.name === name && existsSync(join(stub, pkg.main))
    }),
  )
  const stubIndex = readFileSync(join(dir, "stubs", "sharp", "index.js"), "utf8")
  check("manifest: a stub throws when loaded (no silent fallback)", stubIndex.includes("throw new Error"))

  // Pruning: fake dist with the node builds and the web build; only the node builds go.
  const dist = join(dir, "node_modules", "@huggingface", "transformers", "dist")
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, "transformers.web.js"), "web")
  writeFileSync(join(dist, "transformers.node.mjs"), "node-build")
  writeFileSync(join(dist, "transformers.node.mjs.map"), "map!")
  const freed = pruneRuntime(root)
  check("manifest: prune removes the node builds and their maps", !existsSync(join(dist, "transformers.node.mjs")) && !existsSync(join(dist, "transformers.node.mjs.map")))
  check("manifest: prune keeps the web build", existsSync(join(dist, "transformers.web.js")))
  check("manifest: prune reports the bytes it freed", freed === "node-build".length + "map!".length, String(freed))
  rmSync(root, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// Hardening: the lockfile and `npm ci`, pinned model files, single flights, the worker path. No npm, no network.

/** A fake child process: exits with `code` after a tick, and records the arguments it was spawned with. */
function fakeSpawn(code: number, seen: { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[]): typeof spawn {
  return ((cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
    seen.push({ cmd, args: [...args], cwd: String(opts.cwd), env: { ...opts.env } })
    const child = new EventEmitter() as EventEmitter & { kill: () => void }
    child.kill = () => {}
    setTimeout(() => child.emit("exit", code), 5)
    return child
  }) as unknown as typeof spawn
}

/** A fetch that answers every request with the body `make` returns, and counts the requests. */
const fakeHub = (make: () => Response, count: { n: number }): typeof fetch =>
  (async () => {
    count.n++
    return make()
  }) as unknown as typeof fetch

const modelFile = (root: string, spec: (typeof MODELS)[string], file: string): string => join(runtimeDirectory(root), "models", spec.repo, file)
const tempFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".part")) : [])

console.log("runtime install: shipped lockfile, npm ci, stripped env")
{
  const lock = JSON.parse(readFileSync(RUNTIME_LOCK, "utf8")) as {
    lockfileVersion: number
    packages: Record<string, { version?: string; integrity?: string; resolved?: string; link?: boolean }>
  }
  const registry = Object.entries(lock.packages).filter(([key, entry]) => key !== "" && entry.resolved && !entry.link)
  check("lock: lockfile v3 ships in daemon/", lock.lockfileVersion === 3 && existsSync(RUNTIME_LOCK))
  check("lock: transformers is pinned at the runtime version", lock.packages[`node_modules/${RUNTIME_PACKAGE}`]?.version === RUNTIME_VERSION)
  check(
    "lock: every registry package has an integrity hash (22 packages: 20 registry, 2 local stubs)",
    registry.length === 20 && registry.every(([, entry]) => /^sha512-/.test(entry.integrity ?? "")) && Object.keys(lock.packages).length === 25,
    `${registry.length} registry`,
  )
  check("lock: the stub overrides are linked from the lockfile", lock.packages["node_modules/sharp"]?.link === true && lock.packages["node_modules/onnxruntime-node"]?.link === true)

  const seen: { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = []
  const root = mkdtempSync(join(tmpdir(), "wb-embed-install-"))
  await installRuntime(true, root, {
    spawn: fakeSpawn(0, seen),
    env: { PATH: "/usr/bin", HOME: "/home/tester", NPM_TOKEN: "npm_secret", npm_config_registry: "https://other.example/", AWS_SECRET: "x" },
  })
  const call = seen[0]!
  check("install: one npm ci with --ignore-scripts and no audit or fund", seen.length === 1 && call.cmd === "npm" && call.args.join(" ") === "ci --ignore-scripts --no-audit --no-fund")
  check("install: runs in the runtime directory", call.cwd === runtimeDirectory(root))
  check("install: the shipped lockfile is copied in before npm ci", readFileSync(join(runtimeDirectory(root), "package-lock.json"), "utf8") === readFileSync(RUNTIME_LOCK, "utf8"))
  check("install: the child env keeps PATH and HOME only", call.env.PATH === "/usr/bin" && call.env.HOME === "/home/tester")
  check("install: the child env drops tokens, npm_config_* and other daemon variables", !("NPM_TOKEN" in call.env) && !("npm_config_registry" in call.env) && !("AWS_SECRET" in call.env))
  check("installEnv keeps only the allowed keys", JSON.stringify(installEnv({ PATH: "p", SECRET: "s", LANG: "C" })) === JSON.stringify({ PATH: "p", LANG: "C" }))

  const failRoot = mkdtempSync(join(tmpdir(), "wb-embed-install-fail-"))
  let failure = ""
  try {
    await installRuntime(true, failRoot, { spawn: fakeSpawn(1, []) })
  } catch (err) {
    failure = (err as Error).message
  }
  check("install: a failed npm ci is an error", failure === "local model runtime not installed: npm failed (exit 1)", failure)

  const shared: { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = []
  const sharedRoot = mkdtempSync(join(tmpdir(), "wb-embed-install-shared-"))
  const io: RuntimeIO = { spawn: fakeSpawn(0, shared) }
  await Promise.all([installRuntime(true, sharedRoot, io), installRuntime(true, sharedRoot, io), installRuntime(true, sharedRoot, io)])
  check("install: concurrent installs share one npm run", shared.length === 1, `${shared.length} runs`)
  rmSync(root, { recursive: true, force: true })
  rmSync(failRoot, { recursive: true, force: true })
  rmSync(sharedRoot, { recursive: true, force: true })
}

console.log("model files: pinned sums, refused on mismatch, timeout, races")
{
  const sumsOk = Object.values(MODELS).every((spec) => spec.files.every((file) => /^[0-9a-f]{64}$/.test(spec.sums[file]?.sha256 ?? "") && (spec.sums[file]?.size ?? 0) > 0))
  check("sums: every model file has a pinned size and sha256", sumsOk)
  const e5 = MODELS["multilingual-e5-small"]!

  const sameSizeRoot = mkdtempSync(join(tmpdir(), "wb-embed-sha-"))
  const sameSize = { n: 0 }
  let refusal = ""
  try {
    await ensureModel(MODEL, true, sameSizeRoot, { fetch: fakeHub(() => new Response(new Uint8Array(658).fill(120)), sameSize) })
  } catch (err) {
    refusal = (err as Error).message
  }
  check("sha: a file with the right size and a wrong sha256 is refused", refusal.includes("size or sha256 differ") && sameSize.n === 1, refusal)
  check("sha: the refused file is not kept", !existsSync(modelFile(sameSizeRoot, e5, "config.json")))
  check("sha: no temp file is left behind", tempFiles(join(runtimeDirectory(sameSizeRoot), "models", e5.repo)).length === 0)

  const bigRoot = mkdtempSync(join(tmpdir(), "wb-embed-big-"))
  let tooBig = ""
  try {
    await ensureModel(MODEL, true, bigRoot, { fetch: fakeHub(() => new Response(new Uint8Array(700).fill(1)), { n: 0 }) })
  } catch (err) {
    tooBig = (err as Error).message
  }
  check("size: a body larger than the pinned size is refused at the cap", tooBig.includes("size or sha256 differ"), tooBig)
  check("size: the oversized temp file is removed", tempFiles(join(runtimeDirectory(bigRoot), "models", e5.repo)).length === 0 && !existsSync(modelFile(bigRoot, e5, "config.json")))

  let shortBody = ""
  try {
    await ensureModel(MODEL, true, bigRoot, { fetch: fakeHub(() => new Response(new Uint8Array(10).fill(1)), { n: 0 }) })
  } catch (err) {
    shortBody = (err as Error).message
  }
  check("size: a body smaller than the pinned size is refused", shortBody.includes("size or sha256 differ"), shortBody)

  const wrongRoot = mkdtempSync(join(tmpdir(), "wb-embed-wrong-"))
  mkdirSync(join(runtimeDirectory(wrongRoot), "models", e5.repo), { recursive: true })
  writeFileSync(modelFile(wrongRoot, e5, "config.json"), "corrupt")
  const again = { n: 0 }
  try {
    await ensureModel(MODEL, true, wrongRoot, { fetch: fakeHub(() => new Response(new Uint8Array(10).fill(1)), again) })
  } catch {
    // refused below: the point is that the corrupt file was not kept as complete
  }
  check("sha: an existing file with a wrong size is treated as missing (fetched again)", again.n === 1 && !existsSync(modelFile(wrongRoot, e5, "config.json")))

  const stallRoot = mkdtempSync(join(tmpdir(), "wb-embed-stall-"))
  const stall = (async (_input: unknown, init?: RequestInit) =>
    new Response(
      new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason ?? new Error("aborted")))
        },
      }),
    )) as unknown as typeof fetch
  const started = performance.now()
  let timedOut = ""
  try {
    await ensureModel(MODEL, true, stallRoot, { fetch: stall, stallTimeoutMs: 100 })
  } catch (err) {
    timedOut = (err as Error).name
  }
  check("timeout: a stalled download fails at the stall limit", timedOut === "ModelDownloadFailed" && performance.now() - started < 5000, timedOut)
  check("timeout: no partial file is kept", tempFiles(join(runtimeDirectory(stallRoot), "models", e5.repo)).length === 0 && !existsSync(modelFile(stallRoot, e5, "config.json")))

  const raceRoot = mkdtempSync(join(tmpdir(), "wb-embed-race-"))
  const race = { n: 0 }
  const results = await Promise.allSettled([
    ensureModel(MODEL, true, raceRoot, { fetch: fakeHub(() => new Response(new Uint8Array(658).fill(1)), race) }),
    ensureModel(MODEL, true, raceRoot, { fetch: fakeHub(() => new Response(new Uint8Array(658).fill(1)), race) }),
  ])
  check("race: concurrent ensureModel calls share one download per file", race.n === 1 && results.every((r) => r.status === "rejected"), `${race.n} requests`)

  const flightRuns = { n: 0 }
  const shared = await Promise.all([1, 2, 3].map(() => singleFlight("test-key", async () => (flightRuns.n++, flightRuns.n))))
  check("race: a single flight runs its function once for concurrent callers", flightRuns.n === 1 && shared.every((v) => v === 1))
  const retry = await singleFlight("test-key", async () => (flightRuns.n++, flightRuns.n))
  check("race: a settled flight is not reused", retry === 2)

  for (const dir of [sameSizeRoot, bigRoot, wrongRoot, stallRoot, raceRoot]) rmSync(dir, { recursive: true, force: true })
}

/** Scores text by its characters (no model): the same text gives the same vector. */
const fakeRunner = () => {
  const seen = { jobs: 0, texts: [] as string[] }
  return {
    seen,
    call: async (job: ModelJob) => {
      seen.jobs++
      if (job.op !== "embed") return { text: "" }
      seen.texts.push(...job.texts)
      return job.texts.map(fakeVector)
    },
  }
}

console.log("embedder: built once per model, queries reuse it")
{
  const eRoot = mkdtempSync(join(tmpdir(), "wb-embed-cache-"))
  const ensures = { n: 0 }
  const runner = fakeRunner()
  const io: RuntimeIO = {
    ensure: async () => {
      ensures.n++
      return 0
    },
    runner,
  }
  const [a, b] = await Promise.all([createEmbedder(MODEL, true, eRoot, io), createEmbedder(MODEL, true, eRoot, io)])
  for (let i = 0; i < 5; i++) await a.embed([`query ${i}`], "query")
  check("embedder: concurrent and repeated createEmbedder give one embedder and one ensure", a === b && ensures.n === 1, `${ensures.n} ensures`)
  check("embedder: five queries are five jobs on the same embedder", runner.seen.jobs === 5)
  check("embedder: the query prefix is added to the text sent to the worker", runner.seen.texts[0] === "query: query 0")
  check("embedder: an empty batch makes no job", (await a.embed([], "passage")).length === 0 && runner.seen.jobs === 5)
  rmSync(eRoot, { recursive: true, force: true })
}

/** A fake runtime (the installed package and its web build), so the real worker loads it. Returns the load log. */
function writeFakeRuntime(root: string): string {
  const pkg = join(runtimeDirectory(root), "node_modules", "@huggingface", "transformers")
  mkdirSync(join(pkg, "dist"), { recursive: true })
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: RUNTIME_PACKAGE, version: RUNTIME_VERSION }))
  const loads = join(root, "loads.log")
  writeFileSync(
    join(pkg, "dist", "transformers.web.js"),
    `import { appendFileSync } from "node:fs"
export const env = { backends: { onnx: { wasm: {} } } }
export async function pipeline(task) {
  appendFileSync(${JSON.stringify(loads)}, task + "\\n")
  return async (input) => {
    if (typeof input === "string" && input.includes("__hang__")) return new Promise(() => {})
    const v = new Float32Array(384)
    for (const ch of String(input)) v[ch.charCodeAt(0) % 384] += 1
    return { data: v }
  }
}
`,
  )
  return loads
}

// A small stand-in for a real model, so right and wrong hashes are cheap to write. Added to MODELS by the blocks that use it.
const TEST_FILES = { "config.json": "config", "onnx/model.onnx": "weights" }
const testSpec = {
  ...MODELS[MODEL]!,
  id: "test-model",
  repo: "apex-test/model",
  files: Object.keys(TEST_FILES),
  sums: Object.fromEntries(Object.entries(TEST_FILES).map(([name, text]) => [name, { size: text.length, sha256: createHash("sha256").update(text).digest("hex") }])),
}

console.log("noFetch query: only what is on disk, never a download or a delete")
{
  const good = TEST_FILES
  const spec = testSpec
  const models = MODELS as Record<string, (typeof MODELS)[string]>
  models[spec.id] = spec
  /** A state with an index of the corpus and the given files; the runtime is there unless `runtime` is false. */
  const rig = async (files: Record<string, string>, runtime = true) => {
    const root = mkdtempSync(join(tmpdir(), "wb-embed-nofetch-"))
    await createEmbedRoute({ base: root, embedder: fakeEmbedder, install: fakeInstall })("POST", "/workbench/embed/update", { consent: true, model: spec.id, entries: corpus })
    if (runtime) writeFakeRuntime(root)
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(modelFile(root, spec, name), ".."), { recursive: true })
      writeFileSync(modelFile(root, spec, name), text)
    }
    const fetched = { n: 0 }
    const runner = fakeRunner()
    const io: RuntimeIO = { runner, fetch: fakeHub(() => new Response("gone", { status: 404 }), fetched) }
    const routed = createEmbedRoute({ base: root, embedder: (id, allowed, at, noFetch) => createEmbedder(id, allowed, at, io, noFetch) })
    const ask = async (path: string, body: Record<string, unknown> = {}) => ok(await routed("POST", `/workbench/embed/${path}`, { consent: true, model: spec.id, ...body }))
    const query = (flag: Record<string, unknown>) => ask("query", { query: "docker", limit: 3, entries: hashed(corpus), ...flag })
    return { root, fetched, runner, ask, query, has: (name: string) => existsSync(modelFile(root, spec, name)) }
  }

  const missing = await rig({ "config.json": "config" })
  const noFile = await missing.query({ noFetch: true })
  check("noFetch: a missing model file answers not-installed, nothing fetched", noFile.code === "not-installed" && missing.fetched.n === 0, JSON.stringify(noFile))
  const noFileFetch = await missing.query({})
  check("without noFetch: a missing model file is still fetched", missing.fetched.n === 1 && noFileFetch.code === "download-failed", JSON.stringify(noFileFetch))

  // Same size, other bytes: `status` calls it complete, the sha256 does not match.
  const damaged = await rig({ "config.json": "config", "onnx/model.onnx": "WEIGHTS" })
  const state = (await damaged.ask("status")).runtime
  const complete = state.models.find((m: { id: string }) => m.id === spec.id).complete
  const badHash = await damaged.query({ noFetch: true })
  check("noFetch: a right-size, wrong-hash file answers not-installed, nothing fetched or deleted", complete === true && badHash.code === "not-installed" && damaged.fetched.n === 0 && damaged.has("onnx/model.onnx"), JSON.stringify(badHash))
  // A noFetch query still verifying must not make a caller that may fetch fail with it.
  const [, both] = await Promise.all([damaged.query({ noFetch: true }), damaged.query({})])
  check("without noFetch: the damaged file is still deleted and fetched, also next to a noFetch query", damaged.fetched.n === 1 && !damaged.has("onnx/model.onnx") && both.code === "download-failed", JSON.stringify(both))

  const bare = await rig(good, false)
  const noRuntime = await bare.query({ noFetch: true })
  check("noFetch: a missing runtime answers not-installed", noRuntime.code === "not-installed" && bare.fetched.n === 0, JSON.stringify(noRuntime))

  const whole = await rig(good)
  const ranked = await whole.query({ noFetch: true })
  check("noFetch: an installed model ranks as usual", ranked.ids?.[0] === "a" && whole.fetched.n === 0 && whole.runner.seen.jobs === 1, JSON.stringify(ranked))

  const updating = await rig({})
  const added = await updating.ask("update", { noFetch: true, entries: [...corpus, { id: "d", text: "new" }] })
  check("update ignores noFetch: it still fetches", updating.fetched.n === 1 && added.code === "download-failed", JSON.stringify(added))

  delete models[spec.id]
  for (const r of [missing, damaged, bare, whole, updating]) rmSync(r.root, { recursive: true, force: true })
}

console.log("first run: an update installs the runtime, then the model")
/** An npm that runs `act` instead of installing. Killing it ends it, as SIGKILL does. Nothing waits for a clock. */
const fakeNpm = (act: (child: EventEmitter, root: string) => void, runs: { n: number }, root: string): typeof spawn =>
  (() => {
    runs.n++
    const child = new EventEmitter() as EventEmitter & { kill: () => void }
    child.kill = () => void child.emit("exit", null, "SIGKILL")
    queueMicrotask(() => act(child, root))
    return child
  }) as unknown as typeof spawn
/** A state directory with the real installer and embedder of the daemon, a fake npm, a fake hub and a fake worker. */
const firstRun = (npm: (child: EventEmitter, root: string) => void = goodNpm, io: Partial<RuntimeIO> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "wb-embed-first-"))
  const runs = { n: 0 }
  const steps: string[] = []
  const hub = (async (input: unknown) => {
    const name = String(input).split("/resolve/main/")[1]!
    steps.push(name)
    return new Response(TEST_FILES[name as keyof typeof TEST_FILES])
  }) as unknown as typeof fetch
  const runner = fakeRunner()
  const act = { npm }
  const all: RuntimeIO = { runner, fetch: hub, spawn: fakeNpm((child, at) => (steps.push("npm"), act.npm(child, at)), runs, root), ...io }
  const routed = createEmbedRoute({
    base: root,
    install: (allowed, at) => installRuntime(allowed, at, all),
    embedder: (id, allowed, at, noFetch) => createEmbedder(id, allowed, at, all, noFetch),
  })
  const ask = async (path: string, body: Record<string, unknown> = {}) => ok(await routed("POST", `/workbench/embed/${path}`, { consent: true, model: testSpec.id, ...body }))
  return {
    root,
    runs,
    steps,
    runner,
    act,
    io: all,
    ask,
    update: (entries: unknown = corpus) => ask("update", { entries }),
    query: (flag: Record<string, unknown> = {}) => ask("query", { query: "docker", limit: 3, entries: hashed(corpus), ...flag }),
    modelComplete: () => runtimeStatus(root).models.find((m) => m.id === testSpec.id)!.complete,
    marker: join(runtimeDirectory(root), ".installing"),
  }
}
function goodNpm(child: EventEmitter, root: string): void {
  writeFakeRuntime(root)
  child.emit("exit", 0, null)
}
const exitNpm = (code: number) => (child: EventEmitter) => void child.emit("exit", code, null)
;(MODELS as Record<string, (typeof MODELS)[string]>)[testSpec.id] = testSpec
{
  const first = firstRun()
  const refused = await first.ask("update", { consent: false, entries: corpus })
  check("first run: without consent nothing is installed", refused.code === "no-consent" && first.steps.length === 0)
  await first.query()
  await first.query({ noFetch: true })
  check("first run: a query with no index installs nothing", first.runs.n === 0)
  const nothing = await first.update([])
  check("first run: an update with nothing to embed installs nothing", nothing.embedded === 0 && first.steps.length === 0, JSON.stringify(nothing))

  const done = await first.update()
  check("first run: one update installs the runtime, then the model", first.steps.join() === "npm,config.json,onnx/model.onnx", first.steps.join())
  check("first run: the index is ready, runtime and model are installed", done.indexed === 3 && done.stale === 0 && installed(first.root) && first.modelComplete(), JSON.stringify(done))
  const ranked = await first.query({ noFetch: true })
  check("first run: a recall query ranks", ranked.ids?.[0] === "a", JSON.stringify(ranked))
  await first.update([...corpus, { id: "d", text: "one more" }])
  check("first run: a later update installs and fetches nothing", first.steps.length === 3, first.steps.join())

  await first.ask("remove")
  const gone = await first.query({ noFetch: true })
  await first.query()
  check("removed: queries, with and without noFetch, do not install the runtime", gone.code === "not-installed" && first.runs.n === 1 && !installed(first.root), JSON.stringify(gone))
  await first.ask("remove")
  first.steps.length = 0
  const again = await first.update([...corpus, { id: "e", text: "after the removal" }])
  check("removed: the next update installs the runtime and downloads the model again", again.stale === 0 && first.steps.join() === "npm,config.json,onnx/model.onnx" && installed(first.root) && first.modelComplete(), first.steps.join())

  // Failures: each says which case it was, in fixed text.
  const cases: [string, (child: EventEmitter, root: string) => void, string][] = [
    ["npm not found", (child) => void child.emit("error", Object.assign(new Error("spawn /secret/npm ENOENT"), { code: "ENOENT" })), "local model runtime not installed: npm was not found on the daemon's PATH"],
    ["npm failed", exitNpm(7), "local model runtime not installed: npm failed (exit 7)"],
    // This npm never ends by itself: only the installer's own timeout does.
    ["npm timed out", () => {}, "local model runtime not installed: npm timed out"],
  ]
  for (const [name, npm, text] of cases) {
    const bad = firstRun(npm, { installTimeoutMs: 1 })
    const reply = await bad.update()
    check(`install failure: ${name}`, reply.code === "install-failed" && reply.error === text && bad.steps.join() === "npm", JSON.stringify(reply))
    bad.act.npm = goodNpm
    const retried = await bad.update()
    check(`install failure: ${name}, the next update tries again and works`, retried.indexed === 3 && bad.runs.n === 2, JSON.stringify(retried))
    rmSync(bad.root, { recursive: true, force: true })
  }
  rmSync(first.root, { recursive: true, force: true })
}

console.log("slow and failed downloads: a limit on silence, not on the total")
{
  // 2 KB/s: 100 KiB every 50 s. The file takes longer than the 30 minutes it once had in all.
  const CHUNK = 100 * 1024
  const SLOW_CHUNKS = 40
  const text = "x".repeat(SLOW_CHUNKS * CHUNK)
  const slowSpec = { ...testSpec, id: "test-slow", files: ["weights.bin"], sums: { "weights.bin": { size: text.length, sha256: createHash("sha256").update(text).digest("hex") } } }
  const models = MODELS as Record<string, (typeof MODELS)[string]>
  models[slowSpec.id] = slowSpec
  // A clock moved by hand, so no limit depends on the speed of the machine.
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout, signal: AbortSignal.timeout, now: performance.now }
  const timers = new Map<number, { at: number; run: () => void }>()
  let time = 0
  let ids = 0
  const advance = (ms: number) => {
    time += ms
    for (const [id, timer] of [...timers]) if (timer.at <= time && timers.delete(id)) timer.run()
  }
  globalThis.setTimeout = ((run: () => void, ms = 0) => (timers.set(++ids, { at: time + ms, run }), ids)) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout
  performance.now = () => time
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController()
    globalThis.setTimeout(() => controller.abort(), ms)
    return controller.signal
  }
  let signal: AbortSignal | undefined
  /** A hub whose answer is `make`; like the real fetch, an abort fails what is pending. */
  const rig = (make: (aborted: Promise<never>) => Promise<Response>, io: Partial<RuntimeIO> = {}) => {
    const fetchIt = (async (_input: unknown, init: RequestInit) => {
      signal = init.signal!
      const aborted = new Promise<never>((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))))
      aborted.catch(() => undefined)
      return make(aborted)
    }) as unknown as typeof fetch
    const r = firstRun(goodNpm, { fetch: fetchIt, ...io })
    const target = modelFile(r.root, slowSpec, "weights.bin")
    return { ...r, go: () => r.ask("update", { model: slowSpec.id, entries: corpus }), clean: () => !existsSync(target) && tempFiles(join(target, "..")).length === 0, target }
  }
  /** A body that gives a chunk per read, each after `everyMs`, and hangs after `chunks` of them unless they are the whole. */
  const drip = (chunks: number, aborted: Promise<never>, hung = () => {}, chunk = CHUNK, everyMs = 50_000) => {
    let sent = 0
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await null
            if (signal!.aborted) return aborted
            if (sent === SLOW_CHUNKS) return controller.close()
            if (sent === chunks) return hung(), aborted
            advance(everyMs)
            sent++
            controller.enqueue(new Uint8Array(chunk).fill(120))
          },
        },
        { highWaterMark: 0 },
      ),
    )
  }
  const roots: string[] = []
  const SILENT = "local model not downloaded: no answer from the server, or the download stalled or was cut"

  const slow = rig(async (aborted) => drip(SLOW_CHUNKS, aborted))
  const done = await slow.go()
  check("slow: 2 KB/s for more than 30 minutes completes", done.indexed === 3 && time > 30 * 60_000 && readFileSync(slow.target, "utf8") === text, JSON.stringify({ done, time }))
  check("slow: no timer and no .part file is left", timers.size === 0 && tempFiles(join(slow.target, "..")).length === 0, `${timers.size} timers`)
  roots.push(slow.root)

  // A byte every 59 s never stalls: only the floor of 256 KiB in 5 minutes ends it.
  const startedAt = time
  const trickle = rig(async (aborted) => drip(SLOW_CHUNKS, aborted, () => {}, 1, 59_000))
  const trickled = await trickle.go()
  check("trickle: a byte every 59 s is cut after the first 5 minutes", trickled.code === "download-failed" && trickled.error === SILENT && time - startedAt === 6 * 59_000, JSON.stringify({ trickled, ms: time - startedAt }))
  check("trickle: no timer and no file is left, and the connection is closed", timers.size === 0 && trickle.clean() && signal!.aborted)
  roots.push(trickle.root)
  // The floor is per window: six chunks arrive in each 5 minutes here.
  for (const [floorBytes, passes] of [[6 * CHUNK, true], [6 * CHUNK + 1, false]] as const) {
    const edge = rig(async (aborted) => drip(SLOW_CHUNKS, aborted), { floorBytes, floorWindowMs: 300_000 })
    const reply = await edge.go()
    check(`trickle: a floor of ${floorBytes} bytes ${passes ? "met exactly passes" : "missed by one byte is cut"}`, passes ? reply.indexed === 3 : reply.error === SILENT, JSON.stringify(reply))
    roots.push(edge.root)
  }

  const silent: [string, (aborted: Promise<never>, hung: () => void) => Promise<Response>][] = [
    ["a body that stops", async (aborted, hung) => drip(5, aborted, hung)],
    ["a server that never answers", (aborted, hung) => (hung(), aborted)],
  ]
  for (const [name, make] of silent) {
    let hung = () => {}
    const hanging = new Promise<void>((resolve) => (hung = resolve))
    const r = rig((aborted) => make(aborted, hung))
    const reply = r.go()
    await hanging
    advance(59_999)
    const before = timers.size
    advance(1)
    const after = timers.size
    // Only without the limit is there something left to end.
    advance(24 * 3_600_000)
    const body = await reply
    check(`silent: ${name} is cut after 60 s`, before === 1 && after === 0 && signal!.aborted, `${before} then ${after} timers`)
    check(`silent: ${name} answers download-failed and leaves no file`, body.code === "download-failed" && body.error === SILENT && r.clean(), JSON.stringify(body))
    roots.push(r.root)
  }

  const reasons: [string, () => Promise<Response>, string][] = [
    ["refused", async () => new Response("busy", { status: 503 }), "local model not downloaded: refused by the server (HTTP 503)"],
    ["wrong content", async () => new Response("y".repeat(text.length)), "local model not downloaded: its size or sha256 differ from the pinned build"],
    ["too large", async () => new Response(text + "x"), "local model not downloaded: its size or sha256 differ from the pinned build"],
    ["connection lost", async () => Promise.reject(new Error("connect ECONNREFUSED https://secret.example/x")), SILENT],
  ]
  for (const [name, make, error] of reasons) {
    const r = rig(make)
    const body = await r.go()
    check(`download failure: ${name}`, body.code === "download-failed" && body.error === error && r.clean() && timers.size === 0, JSON.stringify(body))
    roots.push(r.root)
  }
  globalThis.setTimeout = real.set
  globalThis.clearTimeout = real.clear
  AbortSignal.timeout = real.signal
  performance.now = real.now
  delete models[slowSpec.id]
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
}

console.log("interrupted install: not installed until npm finished")
{
  const during: boolean[] = []
  const cut = firstRun((child, root) => {
    writeFakeRuntime(root)
    // npm links a command before its target is there.
    symlinkSync("nowhere", join(runtimeDirectory(root), "node_modules", "dangling"))
    during.push(installed(root), runtimeStatus(root).installed)
    child.emit("exit", null, "SIGTERM")
  })
  const failure = await cut.update()
  check("interrupted: the package on disk does not count while npm runs, and status can be read", during.join() === "false,false", during.join())
  check("interrupted: nor after npm was cut", failure.error === "local model runtime not installed: npm failed (exit SIGTERM)" && !installed(cut.root) && existsSync(cut.marker), JSON.stringify(failure))
  cut.act.npm = (child) => void child.emit("exit", 0, null)
  await cut.update()
  check("interrupted: the next update runs npm again, and then it counts", cut.runs.n === 2 && installed(cut.root) && !existsSync(cut.marker))

  const old = firstRun()
  writeFakeRuntime(old.root)
  const kept = await old.update()
  check("an install of an older version (no marker) stays valid", installed(old.root) && old.runs.n === 0 && kept.indexed === 3, JSON.stringify(kept))

  const removed = firstRun((child, root) => {
    rmSync(runtimeDirectory(root), { recursive: true })
    goodNpm(child, root)
  })
  const reply = await removed.update()
  check("removed during the install: it does not count as installed", reply.code === "install-failed" && !installed(removed.root) && !existsSync(runtimeDirectory(removed.root)), JSON.stringify(reply))
  // The removal counts too when it failed half-way against npm's writes and left the marker and part of the tree.
  const half = firstRun((child, root) => {
    removeRuntime(root)
    writeFakeRuntime(root)
    writeFileSync(join(runtimeDirectory(root), ".installing"), "")
    child.emit("exit", 0, null)
  })
  const halfReply = await half.update()
  check("removed during the install: nor when the marker is still there", halfReply.code === "install-failed" && !installed(half.root) && !existsSync(runtimeDirectory(half.root)), JSON.stringify(halfReply))
  half.act.npm = goodNpm
  check("removed during the install: the next update installs", (await half.update()).indexed === 3 && installed(half.root))
  for (const r of [cut, old, removed, half]) rmSync(r.root, { recursive: true, force: true })
}

console.log("updates: one at a time per index")
{
  const uRoot = mkdtempSync(join(tmpdir(), "wb-embed-turns-"))
  const embedded: string[] = []
  let opened = 0
  let open = () => {}
  const held = new Promise<void>((resolve) => (open = resolve))
  let reached = () => {}
  const waiting = new Promise<void>((resolve) => (reached = resolve))
  let broken = false
  let meanwhile = () => {}
  const uRoute = createEmbedRoute({
    base: uRoot,
    install: fakeInstall,
    embedder: async (id) => {
      if (id === MODEL) {
        opened++
        reached()
        await held
        meanwhile()
        if (broken) throw new Error("embedder failed")
      }
      return { model: id, dim: DIM, embed: async (texts) => (embedded.push(...texts), texts.map(fakeVector)) }
    },
  })
  const send = async (model: string, entries: unknown) => ok(await uRoute("POST", "/workbench/embed/update", { consent: true, model, entries }))
  const idle = embedRequests()
  const both = [send(MODEL, corpus), send(MODEL, corpus)]
  await waiting
  check("idle exit: requests being served are counted", embedRequests() === idle + 2, String(embedRequests()))
  const other = await send(testSpec.id, [corpus[0]])
  check("updates: another index does not wait", other.indexed === 1)
  embedded.length = 0
  open()
  const [one, two] = await Promise.all(both)
  check("updates: a retry sent meanwhile embeds nothing again", one!.embedded === 3 && two!.embedded === 0 && two!.indexed === 3 && embedded.length === 3 && opened === 1, JSON.stringify({ one, two, embedded: embedded.length }))

  broken = true
  const [bad, good] = [send(MODEL, [corpus[0], { id: "x", text: "first" }]), send(MODEL, [corpus[0]])]
  check("updates: a failed one does not block the next", (await bad).code === "failed" && (await good).indexed === 1)
  check("idle exit: nothing is counted once the replies are out, failed or not", embedRequests() === idle, String(embedRequests()))

  // The index changed while the embedder got ready: only what is still missing is embedded.
  broken = false
  embedded.length = 0
  const indexFile = join(uRoot, "apex", "embed", `${MODEL}.json`)
  meanwhile = () => saveEmbedIndex(indexFile, withVectors(loadEmbedIndex(indexFile, MODEL, DIM), [{ id: "b", hash: textHash(corpus[1]!.text), vector: fakeVector("kept") }]))
  const late = await send(MODEL, corpus)
  check("updates: planned from the index as it is when the embedder is ready", late.embedded === 1 && embedded.join() === corpus[2]!.text && late.indexed === 3, JSON.stringify(late))
  rmSync(uRoot, { recursive: true, force: true })

  // The daemon has no in-process harness: its use of the count is pinned by source.
  const main = readFileSync(new URL("../daemon/main.ts", import.meta.url), "utf8")
  const empty = main.slice(main.indexOf("const empty ="), main.indexOf("idleSince = empty"))
  check("idle exit: the daemon's sweep keeps it alive while embed requests are served", empty.includes("embedRequests() === 0 &&"))
}

console.log("damaged model: hashed once")
{
  const sick = firstRun()
  await sick.update()
  // Another embedder, as after a restart of the daemon: the one above is kept per state directory.
  const copy = firstRun()
  cpSync(join(sick.root, "apex"), join(copy.root, "apex"), { recursive: true })
  const model = modelFile(copy.root, testSpec, "onnx/model.onnx")
  writeFileSync(model, "WEIGHTS")
  utimesSync(model, 1000, 1000)
  const count = async (body: () => Promise<unknown>) => {
    const before = fileHashes.count
    await body()
    return fileHashes.count - before
  }
  let reply: Record<string, any> = {}
  const ask = async () => void (reply = await copy.query({ noFetch: true }))
  check("damaged: the first query hashes the model and answers not-installed", (await count(ask)) === 2 && reply.code === "not-installed", JSON.stringify(reply))
  check("damaged: the second answers the same without hashing", (await count(ask)) === 0 && reply.code === "not-installed" && copy.steps.length === 0, JSON.stringify(reply))
  utimesSync(model, 2000, 2000)
  check("damaged: a file with another mtime is hashed again", (await count(ask)) === 2 && reply.code === "not-installed", JSON.stringify(reply))
  writeFileSync(model, TEST_FILES["onnx/model.onnx"])
  utimesSync(model, 3000, 3000)
  check("damaged: after the file is replaced by hand, the next query verifies it and ranks", (await count(ask)) === 2 && reply.ids?.[0] === "a", JSON.stringify(reply))
  check("good model: a second query does not hash it again", (await count(ask)) === 0 && reply.ids?.[0] === "a", JSON.stringify(reply))

  const fixed = firstRun()
  cpSync(join(sick.root, "apex"), join(fixed.root, "apex"), { recursive: true })
  writeFileSync(modelFile(fixed.root, testSpec, "onnx/model.onnx"), "WEIGHTS")
  await fixed.query({ noFetch: true })
  const updated = await fixed.update([...corpus, { id: "d", text: "new" }])
  check("damaged: an index update still fetches the file again", updated.indexed === 4 && fixed.steps.join() === "onnx/model.onnx" && fixed.runs.n === 0, JSON.stringify({ updated, steps: fixed.steps }))
  const after = await fixed.query({ noFetch: true })
  check("damaged: and then a query ranks", after.ids?.[0] === "a", JSON.stringify(after))
  for (const r of [sick, copy, fixed]) rmSync(r.root, { recursive: true, force: true })
}
delete (MODELS as Record<string, (typeof MODELS)[string]>)[testSpec.id]

console.log("worker: real worker, fake runtime")
{
  const wRoot = mkdtempSync(join(tmpdir(), "wb-embed-worker-"))
  const loads = writeFakeRuntime(wRoot)
  const client = new ModelWorkerClient()
  const embedder = await createEmbedder(MODEL, true, wRoot, { ensure: async () => 0, runner: client, callTimeoutMs: 20_000 })
  const started = performance.now()
  let dim = 0
  for (let i = 0; i < 5; i++) {
    const [v] = await embedder.embed([`query number ${i}`], "query")
    dim = v!.length
  }
  const elapsed = performance.now() - started
  check("worker: embeddings come back with the model dimension", dim === 384, String(dim))
  check("worker: the pipeline loads once for five queries", readFileSync(loads, "utf8").trim().split("\n").length === 1)
  check("worker: five queries finish well inside a second with the fake model", elapsed < 1000, `${Math.round(elapsed)} ms`)

  let hung = ""
  try {
    await client.call({ op: "embed", base: wRoot, model: MODEL, texts: ["__hang__"] }, 300)
  } catch (err) {
    hung = (err as { code?: string }).code ?? ""
  }
  check("worker: a call past its timeout fails with timeout", hung === "timeout", hung)
  const afterHang = (await client.call({ op: "embed", base: wRoot, model: MODEL, texts: ["after the hang"] }, 20_000)) as Float32Array[]
  check("worker: the next call starts a new worker after a timeout", afterHang.length === 1 && afterHang[0]!.length === 384)

  // A crash: the fake worker script throws on a marked text (an uncaught error, so the worker ends).
  const crashScript = join(wRoot, "crash-worker.ts")
  writeFileSync(
    crashScript,
    `self.onmessage = (event) => {
  const req = event.data
  if (req.texts.includes("__crash__")) throw new Error("crash")
  self.postMessage({ id: req.id, ok: true, value: req.texts.map(() => new Float32Array(4)) })
}
`,
  )
  const crashy = new ModelWorkerClient(pathToFileURL(crashScript))
  const crashed = await client
    .call({ op: "embed", base: wRoot, model: MODEL, texts: ["x"] }, 20_000)
    .then(() => "ok", () => "failed")
  check("worker: the real worker answers a plain job", crashed === "ok")
  const crashCode = await crashy.call({ op: "embed", base: wRoot, model: MODEL, texts: ["__crash__"] }, 5000).then(
    () => "ok",
    (err: { code?: string }) => err.code ?? "error",
  )
  check("worker: a crashed worker fails its job with worker-failed", crashCode === "worker-failed", crashCode)
  const restarted = (await crashy.call({ op: "embed", base: wRoot, model: MODEL, texts: ["again"] }, 5000)) as Float32Array[]
  check("worker: the next job starts a new worker after a crash", restarted.length === 1)
  rmSync(wRoot, { recursive: true, force: true })
}

console.log("reindex: a recall query runs between batches (real client, fake worker script)")
{
  const sRoot = mkdtempSync(join(tmpdir(), "wb-embed-sched-"))
  // Each text takes 20 ms. A vector's first value is its prefixed text's length.
  const sWorker = join(sRoot, "sched-worker.ts")
  writeFileSync(
    sWorker,
    `self.onmessage = (event) => {
  const req = event.data
  setTimeout(() => {
    const value = req.texts.map((t) => {
      const v = new Float32Array(384)
      v[0] = t.length
      return v
    })
    self.postMessage({ id: req.id, ok: true, value })
  }, 20 * req.texts.length)
}
`,
  )
  const client = new ModelWorkerClient(pathToFileURL(sWorker))
  const done: string[] = []
  const runner = {
    call: (job: ModelJob, timeoutMs: number, lane?: Lane) =>
      client.call(job, timeoutMs, lane).then((value) => {
        done.push(job.texts.length === 1 ? "query" : "batch")
        return value
      }),
  }
  const sRoute = createEmbedRoute({
    base: sRoot,
    install: fakeInstall,
    embedder: (id, allowed) => createEmbedder(id, allowed, sRoot, { ensure: async () => 0, runner, callTimeoutMs: 20_000 }),
  })
  const entries = Array.from({ length: 80 }, (_, i) => ({ id: `e${i}`, text: `entry ${i} ${"x".repeat(i % 7)}` }))
  check("batches: at most 8 entries each, all kept in order", batchesOf(entries).length === 10 && batchesOf(entries).every((b) => b.length <= 8) && batchesOf(entries).flat().map((e) => e.id).join() === entries.map((e) => e.id).join())
  check("batches: a long entry goes alone", batchesOf([{ text: "y".repeat(3000) }, { text: "y".repeat(3000) }, { text: "y".repeat(3000) }]).length === 3)

  let finished = false
  const reindex = sRoute("POST", "/workbench/embed/update", { consent: true, model: MODEL, entries }).then((reply) => {
    finished = true
    return ok(reply)
  })
  while (done.length < 1) await new Promise((resolve) => setTimeout(resolve, 5))
  const at = done.length
  const heard = (await runner.call({ op: "embed", base: sRoot, model: MODEL, texts: ["recall query"] }, 20_000, "interactive")) as Float32Array[]
  const batchesDuring = done.slice(at).filter((tag) => tag === "batch").length
  check("reindex: a recall query queued during the reindex is answered", heard.length === 1)
  check("reindex: it starts after at most one batch in flight", batchesDuring <= 1 && !finished, `${batchesDuring} batches, finished ${finished}`)

  const body = await reindex
  check("reindex: resumes and embeds every entry", body.embedded === 80 && body.indexed === 80 && body.stale === 0, JSON.stringify(body))
  const index = loadEmbedIndex(join(sRoot, "apex", "embed", `${MODEL}.json`), MODEL, DIM)
  const sameAsUninterrupted = entries.every((entry) => {
    const record = index.records[entry.id]
    return record !== undefined && decodeVector(record.vector, DIM)[0] === `passage: ${entry.text}`.length
  })
  check("reindex: each entry holds the vector of its own text (same as an uninterrupted run)", sameAsUninterrupted)
  rmSync(sRoot, { recursive: true, force: true })
}

globalThis.fetch = realFetch
rmSync(base, { recursive: true, force: true })

// ===========================================================================
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
