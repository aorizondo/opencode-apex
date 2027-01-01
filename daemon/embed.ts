/**
 * Embedding index of the daemon (WORKBENCH D9, W14): one vector per recall entry, built from the entries the plugin
 * sends, behind `/workbench/embed/…` (daemon/routes.ts). Lazy and opt-in: the model runtime is installed and the model
 * downloaded only on a route that carries `consent: true` (the plugin sends it when a local engine is on), and the
 * recall hook keeps its 300 ms timeout on the caller side. An `update` with entries to embed installs the runtime when it
 * is missing; a query never does, and with `noFetch: true` it uses only what is on disk.
 *
 * Replies are `{…}` or `{ error, code }` with fixed text (HTTP 200, like the other wb lanes). Entry text and the query
 * are never logged or echoed in errors. The index lives in `<stateDirectory>/apex/embed/<model>.json`.
 */

import { statSync } from "node:fs"
import { join } from "node:path"
import { stateDirectory } from "../core/server-endpoint.js"
import {
  indexStatus,
  loadEmbedIndex,
  planUpdate,
  saveEmbedIndex,
  searchIndex,
  textHash,
  withVectors,
  type EmbedIndexFile,
} from "../core/embed-index.js"
import {
  MODELS,
  ModelDownloadFailed,
  ModelNotInstalled,
  RuntimeInstallFailed,
  RuntimeNotAllowed,
  createEmbedder,
  installRuntime,
  installed,
  removeRuntime,
  runtimeStatus,
  warmRuntimeSizes,
  type Embedder,
  type ModelSpec,
} from "./model-runtime.js"
import type { RouteReply } from "./routes.js"

const PREFIX = "/workbench/embed/"
const DEFAULT_MODEL = "multilingual-e5-small"
const MAX_ENTRIES = 5000
const MAX_TEXT_CHARS = 8000
const MAX_QUERY_CHARS = 2000
const MAX_LIMIT = 50
const DEFAULT_LIMIT = 10
/** A reindex batch: at most this many entries and about this many characters (a long entry goes alone). One batch is one
 * worker job, so a dictation waits for at most one batch in flight (daemon/model-worker.ts). Bounded by count, not timed. */
const BATCH_ITEMS = 8
const BATCH_CHARS = 4000

export interface EmbedRouteOptions {
  /** State directory (default: the daemon's). Injected for tests. */
  readonly base?: string
  /** Injected for tests. Defaults to the model runtime. */
  readonly embedder?: (id: string, allowed: boolean, base: string, noFetch: boolean) => Promise<Embedder>
  /** Injected for tests. Defaults to the model runtime. */
  readonly install?: (allowed: boolean, base: string) => ReturnType<typeof installRuntime>
}

export interface EmbedEntry {
  readonly id: string
  readonly text: string
}

const defaultEmbedder = (id: string, allowed: boolean, base: string, noFetch: boolean): Promise<Embedder> => createEmbedder(id, allowed, base, {}, noFetch)

const fail = (code: string, error: string): RouteReply => ({ status: 200, body: { error, code } })

const embeddingModel = (value: unknown): ModelSpec | undefined => {
  const spec = MODELS[typeof value === "string" ? value : DEFAULT_MODEL]
  return spec && spec.task === "feature-extraction" && spec.dim && spec.prefix ? spec : undefined
}

/** Entries of a request, or undefined when the shape or a size limit is wrong. */
export function entriesOf(value: unknown): EmbedEntry[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return undefined
  const out: EmbedEntry[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined
    const { id, text } = item as Record<string, unknown>
    if (typeof id !== "string" || id === "" || typeof text !== "string" || text.length > MAX_TEXT_CHARS) return undefined
    out.push({ id, text })
  }
  return out
}

/** Batches of a reindex, in order. Each keeps its items in order too, so the vectors equal an unbatched run. */
export function batchesOf<T extends { readonly text: string }>(items: readonly T[]): T[][] {
  const out: T[][] = []
  let current: T[] = []
  let chars = 0
  for (const item of items) {
    if (current.length > 0 && (current.length >= BATCH_ITEMS || chars + item.text.length > BATCH_CHARS)) {
      out.push(current)
      current = []
      chars = 0
    }
    current.push(item)
    chars += item.text.length
  }
  if (current.length > 0) out.push(current)
  return out
}

const indexPath = (base: string, model: string): string => join(base, "apex", "embed", `${model}.json`)

interface CachedIndex {
  readonly mtimeMs: number
  readonly size: number
  readonly index: EmbedIndexFile
}

/** Parsed index per file, reused while the file's mtime and size are unchanged. Read queries run on the daemon's main thread. */
const indexCache = new Map<string, CachedIndex>()
/** How many times an index file was parsed (tests check the cache with it). */
export const embedIndexParses = { count: 0 }

/** The index of `path`: cached by mtime and size; a missing file gives an empty index and drops the cache entry. */
function cachedIndex(path: string, model: string, dim: number): EmbedIndexFile {
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(path)
  } catch {
    indexCache.delete(path)
    return loadEmbedIndex(path, model, dim)
  }
  const hit = indexCache.get(path)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.index.model === model && hit.index.dim === dim) return hit.index
  const index = loadEmbedIndex(path, model, dim)
  embedIndexParses.count++
  indexCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, index })
  return index
}

const currentHashes = (entries: readonly EmbedEntry[]): Map<string, string> =>
  new Map(entries.map((entry) => [entry.id, textHash(entry.text)]))

/** `{id, hash}` pairs of a query (the plugin sends hashes only, never texts), or undefined when the shape is wrong. */
export function hashesOf(value: unknown): Map<string, string> | undefined {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return undefined
  const out = new Map<string, string>()
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined
    const { id, hash } = item as Record<string, unknown>
    if (typeof id !== "string" || id === "" || typeof hash !== "string" || hash === "") return undefined
    out.set(id, hash)
  }
  return out
}

async function status(body: Record<string, unknown>, base: string): Promise<RouteReply> {
  const spec = embeddingModel(body.model)
  if (!spec) return fail("unsupported", "unknown embedding model")
  const index = cachedIndex(indexPath(base, spec.id), spec.id, spec.dim!)
  await warmRuntimeSizes(base)
  const runtime = runtimeStatus(base)
  const entries = body.entries === undefined ? undefined : entriesOf(body.entries)
  if (body.entries !== undefined && !entries) return fail("bad-request", "entries must be a list of {id, text}")
  const stats = entries ? indexStatus(index, currentHashes(entries)) : undefined
  return {
    status: 200,
    body: {
      model: spec.id,
      dim: spec.dim,
      indexed: Object.keys(index.records).length,
      stale: stats ? stats.stale : null,
      runtime,
    },
  }
}

/** The last update asked for per index file: the next one waits for it. */
const updateTurns = new Map<string, Promise<unknown>>()

/** Runs `run` after the updates of `path` that came before it, whether they worked or failed. */
function inTurn<T>(path: string, run: () => Promise<T>): Promise<T> {
  const next = (updateTurns.get(path) ?? Promise.resolve()).then(run, run)
  updateTurns.set(path, next)
  const done = (): void => {
    if (updateTurns.get(path) === next) updateTurns.delete(path)
  }
  next.then(done, done)
  return next
}

async function update(body: Record<string, unknown>, base: string, options: EmbedRouteOptions): Promise<RouteReply> {
  if (body.consent !== true) return fail("no-consent", "local embeddings are off: turn them on first")
  const spec = embeddingModel(body.model)
  if (!spec) return fail("unsupported", "unknown embedding model")
  const entries = entriesOf(body.entries)
  if (!entries) return fail("bad-request", "entries must be a list of {id, text}")

  const path = indexPath(base, spec.id)
  // One at a time: a retry, or another OpenCode, sends the same entries while the first update still installs or embeds.
  return inTurn(path, () => updateIndex(path, spec, entries, base, options))
}

async function updateIndex(path: string, spec: ModelSpec, entries: readonly EmbedEntry[], base: string, options: EmbedRouteOptions): Promise<RouteReply> {
  let index: EmbedIndexFile = loadEmbedIndex(path, spec.id, spec.dim!)
  let plan = planUpdate(index, entries)
  if (plan.missing.length > 0) {
    // Only here: a query never installs, and the caller's consent was checked above.
    if (!installed(base)) await (options.install ?? installRuntime)(true, base)
    const embedder = await (options.embedder ?? defaultEmbedder)(spec.id, true, base, false)
    // A first run takes minutes to get here: plan again from the index as it is now.
    index = loadEmbedIndex(path, spec.id, spec.dim!)
    plan = planUpdate(index, entries)
    // One bulk job per batch: a dictation queued during the reindex runs after the batch in flight, not after all of it.
    const items: { id: string; hash: string; vector: Float32Array }[] = []
    for (const batch of batchesOf(plan.missing)) {
      const vectors = await embedder.embed(
        batch.map((item) => item.text),
        "passage",
        "bulk",
      )
      batch.forEach((item, i) => items.push({ id: item.id, hash: item.hash, vector: vectors[i]! }))
    }
    index = withVectors(index, items, plan.removed)
  } else if (plan.removed.length > 0) {
    index = withVectors(index, [], plan.removed)
  }
  saveEmbedIndex(path, index)
  indexCache.delete(path)
  const stats = indexStatus(index, currentHashes(entries))
  return {
    status: 200,
    body: { model: spec.id, dim: spec.dim, embedded: plan.missing.length, removed: plan.removed.length, indexed: stats.indexed, stale: stats.stale },
  }
}

async function query(body: Record<string, unknown>, base: string, options: EmbedRouteOptions): Promise<RouteReply> {
  if (body.consent !== true) return fail("no-consent", "local embeddings are off: turn them on first")
  const spec = embeddingModel(body.model)
  if (!spec) return fail("unsupported", "unknown embedding model")
  const text = body.query
  if (typeof text !== "string" || text.trim() === "" || text.length > MAX_QUERY_CHARS) return fail("bad-request", "query must be a short text")
  const limit = typeof body.limit === "number" && body.limit >= 1 ? Math.min(Math.floor(body.limit), MAX_LIMIT) : DEFAULT_LIMIT
  // Current {id, hash} pairs: a record whose hash differs (stale) is never returned.
  const current = hashesOf(body.entries)
  if (!current) return fail("bad-request", "entries must be a list of {id, hash}")

  const started = performance.now()
  const index = cachedIndex(indexPath(base, spec.id), spec.id, spec.dim!)
  if (Object.keys(index.records).length === 0) return { status: 200, body: { model: spec.id, ids: [], ms: 0 } }
  // `noFetch` (the recall hook sends it): a missing or damaged model answers `not-installed`, never a download.
  const embedder = await (options.embedder ?? defaultEmbedder)(spec.id, true, base, body.noFetch === true)
  const [vector] = await embedder.embed([text], "query")
  const ids = searchIndex(index, vector!, limit, current)
  return { status: 200, body: { model: spec.id, ids, ms: Math.round(performance.now() - started) } }
}

async function install(body: Record<string, unknown>, base: string, options: EmbedRouteOptions): Promise<RouteReply> {
  if (body.consent !== true) return fail("no-consent", "local embeddings are off: turn them on first")
  await (options.install ?? installRuntime)(true, base)
  await warmRuntimeSizes(base)
  return { status: 200, body: { runtime: runtimeStatus(base) } }
}

function remove(base: string): RouteReply {
  removeRuntime(base)
  return { status: 200, body: { removed: true, runtime: runtimeStatus(base) } }
}

/** Requests being served. An install or a download goes on after its client gave up, so the daemon asks before it exits. */
let serving = 0
export const embedRequests = (): number => serving

/** Route handler for `/workbench/embed/…` (daemon/routes.ts). Null for any path it does not own. */
export function createEmbedRoute(options: EmbedRouteOptions = {}) {
  return async (method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null> => {
    if (!pathname.startsWith(PREFIX) || method !== "POST") return null
    const base = options.base ?? stateDirectory()
    serving++
    try {
      switch (pathname.slice(PREFIX.length)) {
        case "status":
          return await status(body, base)
        case "update":
          return await update(body, base, options)
        case "query":
          return await query(body, base, options)
        case "install":
          return await install(body, base, options)
        case "remove":
          return remove(base)
        default:
          return null
      }
    } catch (err) {
      if (err instanceof RuntimeNotAllowed) return fail("no-consent", err.message)
      if (err instanceof ModelNotInstalled) return fail("not-installed", err.message)
      if (err instanceof RuntimeInstallFailed) return fail("install-failed", err.message)
      if (err instanceof ModelDownloadFailed) return fail("download-failed", err.message)
      return fail("failed", "embedding failed")
    } finally {
      serving--
    }
  }
}

export const embedRoute = createEmbedRoute()
