/**
 * On-demand model runtime of the daemon (WORKBENCH D9, D11; W14): transformers.js in WASM, installed only after the
 * person turned a local engine on. Nothing here runs at import time and nothing is added to package.json.
 *
 * Layout under `<stateDirectory>/apex/runtime/`:
 *   package.json, package-lock.json, node_modules/   the runtime: `npm ci --ignore-scripts` from the shipped lockfile
 *                                                    (daemon/runtime-lock.json, integrity hashes, no registry resolution)
 *   models/<repo>/…                                  model files, downloaded once with a consented fetch, each checked
 *                                                    against its pinned sha256 and size before it is renamed into place
 *
 * Every entry point takes `allowed`: false throws `RuntimeNotAllowed` before any download or install. The daemon has
 * no plugin config (daemon/routes.ts), so the plugin sends `consent: true` only when the embeddings mode is not off or
 * a local speech engine is chosen.
 *
 * Races: one flight per runtime install and per model file (`singleFlight`), so concurrent callers share one npm run
 * or one download. Temp files get unique names. The install child gets a stripped environment (`installEnv`).
 *
 * Inference: embeddings and Whisper run in a Worker (daemon/model-worker.ts), never on the daemon's main thread. The
 * embedder is built once per model and reused. Loading: the web build of transformers.js with onnxruntime-web (WASM).
 * Bun reports `process.release.name === "node"`, which makes the build pick the node binding (no WASM device), so the
 * name is swapped for the import only.
 */

import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Readable, Transform } from "node:stream"
import { readdir, stat } from "node:fs/promises"
import { pipeline } from "node:stream/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { stateDirectory } from "../core/server-endpoint.js"
import type { WhisperOutput, WhisperPipeline, WhisperRuntime } from "../core/voice/local-whisper.js"
import type { Lane, ModelJob } from "./model-worker.js"

/** Rough download of the runtime itself (npm ci of transformers.js + onnxruntime-web), for the consent text only. An estimate, not a pin. */
export const RUNTIME_DOWNLOAD_ESTIMATE_BYTES = 60 * 1024 * 1024

export const RUNTIME_PACKAGE = "@huggingface/transformers"
/** Pinned: the WASM build and the file list below were probed on this version (WORKBENCH risk 8). */
export const RUNTIME_VERSION = "3.8.1"
/** The lockfile shipped with the package: `npm ci` installs exactly these packages, with their integrity hashes. */
export const RUNTIME_LOCK = fileURLToPath(new URL("./runtime-lock.json", import.meta.url))
const INSTALL_TIMEOUT_MS = 15 * 60_000
/** One model file: a slow metered link still gets 30 minutes for the largest file (about 120 MB). */
const FILE_TIMEOUT_MS = 30 * 60_000
/** One worker call: a query or one clip. The first call also loads the pipeline (WASM). */
const CALL_TIMEOUT_MS = 120_000
const HUB = "https://huggingface.co"
/** The only environment the install child gets: npm needs PATH and HOME (for ~/.npmrc). No tokens, no daemon env. */
const INSTALL_ENV_KEYS = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL"]

export class RuntimeNotAllowed extends Error {
  constructor() {
    super("local model runtime is off: turn a local engine on first")
    this.name = "RuntimeNotAllowed"
  }
}

/** Injection points, for tests: process spawn, fetch, timers, the model check and the worker. Production passes none. */
export interface RuntimeIO {
  readonly spawn?: typeof spawn
  readonly fetch?: typeof fetch
  /** Env the install is run with, filtered by `installEnv` (default: this process's). */
  readonly env?: NodeJS.ProcessEnv
  readonly installTimeoutMs?: number
  readonly fileTimeoutMs?: number
  readonly callTimeoutMs?: number
  /** Replaces `ensureModel` inside `createEmbedder` and `createWhisperRuntime`. */
  readonly ensure?: (id: string, allowed: boolean, base: string) => Promise<unknown>
  /** Runs the inference jobs (default: the shared worker, daemon/model-worker.ts). */
  readonly runner?: ModelRunner
}

export interface ModelRunner {
  call(job: ModelJob, timeoutMs: number, lane?: Lane): Promise<unknown>
}

export interface FileSum {
  /** Exact size in bytes. */
  readonly size: number
  /** Hex sha256 of the file. */
  readonly sha256: string
}

export interface ModelSpec {
  /** Name used in config (`advisor.learn.recall.embeddings.model`, the local whisper model). */
  readonly id: string
  /** Hugging Face repo. The revision is `main`: no commit SHA is pinned, the per-file sums below are the check. */
  readonly repo: string
  readonly task: "feature-extraction" | "automatic-speech-recognition"
  readonly dtype: "q8" | "q4" | "fp32"
  /** Files fetched into `models/<repo>/`, relative to the repo root. */
  readonly files: readonly string[]
  /** Pinned size and sha256 of every file in `files` (keyed by the same path). A mismatch is refused. */
  readonly sums: Readonly<Record<string, FileSum>>
  /** Output dimension, for embedding models. */
  readonly dim?: number
  /** Input prefixes (e5 expects them). */
  readonly prefix?: { readonly query: string; readonly passage: string }
}

/** Models the runtime knows. Probed offline on transformers.js 3.8.1, WASM (see WORKBENCH §3 W14 probe notes). */
export const MODELS: Readonly<Record<string, ModelSpec>> = {
  "multilingual-e5-small": {
    id: "multilingual-e5-small",
    repo: "Xenova/multilingual-e5-small",
    task: "feature-extraction",
    dtype: "q8",
    files: ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"],
    sums: {
      "config.json": { size: 658, sha256: "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1" },
      "tokenizer.json": { size: 17082730, sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39" },
      "tokenizer_config.json": { size: 443, sha256: "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b" },
      "onnx/model_quantized.onnx": { size: 118308185, sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193" },
    },
    dim: 384,
    prefix: { query: "query: ", passage: "passage: " },
  },
  /**
   * hindsight-ai/hs-embed-1 (2.4.16): ModernBERT, 384 dim, 8192 tokens, mean pooling, L2-normalised, NO query/passage prefixes.
   * Pinned to commit 241c31fa81801ed1fedc5370a008b89d8ccba025 of the Hugging Face API: LFS files by the sha256 the API reports,
   * the small files by their own sha256 (fetched, under 2 KB). The repo ships only an fp32 ONNX (152 MB) and a 34 MB tokenizer,
   * so this is a ~186 MB download (the default model is ~135 MB).
   * NOT PROVEN to run on transformers.js 3.8.1: `modernbert` is in its model map (ModernBertModel) and the tokenizer is
   * tokenizer.json; but `tokenizer_class` is "TokenizersBackend" (a transformers v5 name 3.8.1 does not know, it falls back to the
   * generic tokenizer) and its normalizer/pre-tokenizer were not inspected (the 34 MB file was not downloaded). Opt-in only.
   */
  "hs-embed-1": {
    id: "hs-embed-1",
    repo: "hindsight-ai/hs-embed-1",
    task: "feature-extraction",
    dtype: "fp32",
    files: ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model.onnx"],
    sums: {
      "config.json": { size: 1636, sha256: "2085fb758dee656c5081c0273b64b450c2b07c71178a5e9478eac322ce43b4c0" },
      "tokenizer.json": { size: 34363286, sha256: "f34b44a6dc8a0eef651bfa10e8325057530152606a69d9c3b6ae02efb1558f0a" },
      "tokenizer_config.json": { size: 613, sha256: "57fe0be2dd693c002ded76d476e3e4f280f8756f7a9c130bc9d7c6005044dda8" },
      "onnx/model.onnx": { size: 152245964, sha256: "ad880bb19889113774d139ca02c20d4eeda936ebefb3e0d647492b20968ce432" },
    },
    dim: 384,
    prefix: { query: "", passage: "" },
  },
  "whisper-base": {
    id: "whisper-base",
    repo: "onnx-community/whisper-base",
    task: "automatic-speech-recognition",
    dtype: "q4",
    files: [
      "config.json",
      "generation_config.json",
      "preprocessor_config.json",
      "tokenizer.json",
      "tokenizer_config.json",
      "onnx/encoder_model_q4.onnx",
      "onnx/decoder_model_merged_q4.onnx",
    ],
    sums: {
      "config.json": { size: 2243, sha256: "f4d0608f7d918166da7edb3e188de5ef1bfe70d9802e785d271fd88111e9cf4b" },
      "generation_config.json": { size: 3832, sha256: "61070cf8de25b1e9256e8e102ded49d8d24a8369ed36ef84fdf21549e68125a0" },
      "preprocessor_config.json": { size: 339, sha256: "a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d" },
      "tokenizer.json": { size: 2480466, sha256: "27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566" },
      "tokenizer_config.json": { size: 282682, sha256: "2e036e4dbacfdeb7242c7d4ec4149f4a16e86026048f94d1637e3a8ee9c6a573" },
      "onnx/encoder_model_q4.onnx": { size: 18772451, sha256: "9d4e9c31e8559e71de3e0e49d60b830951484699ef53747a4a06261bbbc8cb88" },
      "onnx/decoder_model_merged_q4.onnx": { size: 123602419, sha256: "09f83b71ceedc97dab1d90b914715dc532a646a147abda11d83c64867b7c319c" },
    },
  },
}

export function modelSpec(id: string): ModelSpec {
  const spec = MODELS[id]
  if (!spec) throw new Error(`unknown local model "${id}"`)
  return spec
}

export const runtimeDirectory = (base: string = stateDirectory()): string => join(base, "apex", "runtime")
const modelsDirectory = (base: string): string => join(runtimeDirectory(base), "models")
const packageDirectory = (base: string): string => join(runtimeDirectory(base), "node_modules", ...RUNTIME_PACKAGE.split("/"))
const installed = (base: string): boolean => existsSync(join(packageDirectory(base), "package.json"))

/** Bytes of every file under `dir` (0 when missing). */
export function treeBytes(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    total += entry.isDirectory() ? treeBytes(path) : statSync(path).size
  }
  return total
}

export interface RuntimeStatus {
  readonly installed: boolean
  readonly version: string
  /** Size of the installed runtime (node_modules), bytes. */
  readonly runtimeBytes: number
  /** `complete`: every file is on disk with its pinned size (the sha256 is checked when a model is fetched). */
  readonly models: readonly { readonly id: string; readonly complete: boolean; readonly bytes: number; /** Pinned total of the model files (0 when not pinned). */ readonly totalBytes: number }[]
}

/** Bytes of every file under `dir`, walked with async I/O so the event loop keeps serving (0 when missing). */
export async function treeBytesAsync(dir: string): Promise<number> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  const sizes = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return treeBytesAsync(path)
      return stat(path).then((s) => s.size, () => 0)
    }),
  )
  return sizes.reduce((sum, n) => sum + n, 0)
}

/**
 * The size of the installed runtime's node_modules (thousands of files) changes only on install, prune or remove, so it
 * is walked once and remembered. A status call used to walk it again every time, on the daemon's main thread. The
 * stamp (its directory's mtime) catches a change made outside apex; install, prune and remove also clear it. Models
 * are small and their bytes grow while downloading (the progress the person sees), so those are always read fresh.
 */
const runtimeSizes = new Map<string, { stamp: number; bytes: number }>()
const stampOf = (dir: string): number => {
  try {
    return statSync(dir).mtimeMs
  } catch {
    return -1
  }
}
const nodeModules = (base: string): string => join(runtimeDirectory(base), "node_modules")
const rememberedRuntimeBytes = (base: string): number | undefined => {
  const hit = runtimeSizes.get(nodeModules(base))
  return hit && hit.stamp === stampOf(nodeModules(base)) ? hit.bytes : undefined
}
const forgetRuntimeSizes = (base: string): void => void runtimeSizes.delete(nodeModules(base))

/**
 * Walks the runtime's node_modules without blocking the event loop and remembers the size, so the next
 * `runtimeStatus` answers from memory. The async routes (embed status, install, remove) call it first.
 */
export async function warmRuntimeSizes(base: string = stateDirectory()): Promise<void> {
  if (!installed(base) || rememberedRuntimeBytes(base) !== undefined) return
  const dir = nodeModules(base)
  const stamp = stampOf(dir)
  runtimeSizes.set(dir, { stamp, bytes: await treeBytesAsync(dir) })
}

export function runtimeStatus(base: string = stateDirectory()): RuntimeStatus {
  const isInstalled = installed(base)
  // Not installed (or mid-install): the tree is small and in flux, read it fresh. Installed: from memory when warm.
  let runtimeBytes = isInstalled ? rememberedRuntimeBytes(base) : undefined
  if (runtimeBytes === undefined) {
    runtimeBytes = treeBytes(nodeModules(base))
    if (isInstalled) runtimeSizes.set(nodeModules(base), { stamp: stampOf(nodeModules(base)), bytes: runtimeBytes })
  }
  return {
    installed: isInstalled,
    version: RUNTIME_VERSION,
    runtimeBytes,
    models: Object.values(MODELS).map((spec) => ({
      id: spec.id,
      complete: spec.files.every((file) => sizeOf(join(modelsDirectory(base), spec.repo, file)) === spec.sums[file]!.size),
      bytes: treeBytes(join(modelsDirectory(base), spec.repo)),
      totalBytes: spec.files.reduce((sum, file) => sum + (spec.sums[file]?.size ?? 0), 0),
    })),
  }
}

function assertAllowed(allowed: boolean): void {
  if (!allowed) throw new RuntimeNotAllowed()
}

/** Size of a file, -1 when missing. */
const sizeOf = (path: string): number => (existsSync(path) ? statSync(path).size : -1)

/**
 * One flight per key: concurrent callers share the promise of the first one (an npm run, a model file). The entry is
 * removed when the flight settles, so a failed flight is retried by the next caller.
 */
const flights = new Map<string, Promise<unknown>>()
export function singleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
  const current = flights.get(key) as Promise<T> | undefined
  if (current) return current
  const next = run().finally(() => flights.delete(key))
  flights.set(key, next)
  return next
}

/**
 * The environment the install child gets: only what npm needs to run and read ~/.npmrc. Everything else (tokens,
 * the daemon's own variables, npm_config_* overrides) is left out.
 */
export function installEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const key of INSTALL_ENV_KEYS) if (source[key] !== undefined) out[key] = source[key]
  return out
}

/** Packages the WASM build never loads. npm `overrides` point them at local stubs, so they are never downloaded:
 * onnxruntime-node (208 MB of native binaries for darwin, linux and win32) and sharp (image codecs, with @img/*). */
export const STUBBED_PACKAGES = ["onnxruntime-node", "sharp"] as const

/** Transformers' node builds: the web build is the only one loaded, so these are deleted after install. */
const NODE_BUILDS = ["transformers.node.cjs", "transformers.node.mjs", "transformers.node.min.cjs", "transformers.node.min.mjs"]

const stubDirectory = (base: string, name: string): string => join(runtimeDirectory(base), "stubs", name)

/** The runtime's package.json: the pinned version (exact), and overrides that replace each stubbed package by a stub. */
export function runtimeManifest(): Record<string, unknown> {
  return {
    name: "apex-local-runtime",
    private: true,
    dependencies: { [RUNTIME_PACKAGE]: RUNTIME_VERSION },
    overrides: Object.fromEntries(STUBBED_PACKAGES.map((name) => [name, `file:./stubs/${name}`])),
  }
}

/** Writes the manifest and one stub package per stubbed name (`stubs/<name>/`, a module that throws when loaded). */
export function writeRuntimeManifest(base: string = stateDirectory()): void {
  const dir = runtimeDirectory(base)
  for (const name of STUBBED_PACKAGES) {
    const stub = stubDirectory(base, name)
    mkdirSync(stub, { recursive: true })
    writeFileSync(join(stub, "package.json"), JSON.stringify({ name, version: "0.0.0-stub", private: true, main: "index.js" }, null, 2))
    writeFileSync(join(stub, "index.js"), `throw new Error("${name} is not installed: the local model runtime is WASM-only");\n`)
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify(runtimeManifest(), null, 2) + "\n")
}

/** Deletes the node builds of transformers (and their maps) after install. Returns the bytes removed. */
export function pruneRuntime(base: string = stateDirectory()): number {
  forgetRuntimeSizes(base)
  const dist = join(packageDirectory(base), "dist")
  let removed = 0
  for (const build of NODE_BUILDS) {
    for (const file of [build, `${build}.map`]) {
      const path = join(dist, file)
      if (!existsSync(path)) continue
      removed += statSync(path).size
      rmSync(path, { force: true })
    }
  }
  return removed
}

/**
 * Installs the pinned runtime with `npm ci --ignore-scripts` from the shipped lockfile (no install scripts, no
 * onnxruntime GPU download, no stubbed package, no resolution of versions the lockfile does not name). Idempotent;
 * concurrent calls share one npm run.
 */
export async function installRuntime(allowed: boolean, base: string = stateDirectory(), io: RuntimeIO = {}): Promise<RuntimeStatus> {
  assertAllowed(allowed)
  if (installed(base)) {
    await warmRuntimeSizes(base)
    return runtimeStatus(base)
  }
  return singleFlight(`install:${runtimeDirectory(base)}`, async () => {
    if (installed(base)) {
      await warmRuntimeSizes(base)
      return runtimeStatus(base)
    }
    const dir = runtimeDirectory(base)
    writeRuntimeManifest(base)
    copyFileSync(RUNTIME_LOCK, join(dir, "package-lock.json"))
    const run = io.spawn ?? spawn
    await new Promise<void>((resolve, reject) => {
      const child = run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
        cwd: dir,
        stdio: "ignore",
        env: installEnv(io.env ?? process.env),
      })
      const timer = setTimeout(() => child.kill("SIGKILL"), io.installTimeoutMs ?? INSTALL_TIMEOUT_MS)
      child.on("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on("exit", (code) => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`runtime install failed (exit ${code})`))
      })
    })
    pruneRuntime(base)
    forgetRuntimeSizes(base)
    await warmRuntimeSizes(base)
    return runtimeStatus(base)
  })
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

/** True when the file is on disk with the pinned size and sha256. */
async function verified(path: string, want: FileSum): Promise<boolean> {
  return sizeOf(path) === want.size && (await sha256File(path)) === want.sha256
}

/** Streams the body to `path`, refusing a body larger than the pinned size. Returns the bytes written. */
async function download(body: ReadableStream<Uint8Array>, path: string, size: number): Promise<number> {
  let bytes = 0
  const cap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      done(bytes > size ? new Error(`download is larger than the pinned size (${size} bytes)`) : null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(body as never), cap, createWriteStream(path))
  return bytes
}

/**
 * One model file: verified on disk (then nothing to do), or fetched into a unique temp file, checked against the
 * pinned size and sha256, and renamed into place. A file on disk that fails the check is removed first: it is missing.
 */
async function fetchFile(spec: ModelSpec, file: string, base: string, io: RuntimeIO): Promise<number> {
  const target = join(modelsDirectory(base), spec.repo, file)
  const want = spec.sums[file]
  if (!want) throw new Error(`no pinned size and sha256 for ${spec.id}/${file}`)
  return singleFlight(`model:${target}`, async () => {
    if (existsSync(target) && (await verified(target, want))) return 0
    rmSync(target, { force: true })
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.${randomBytes(6).toString("hex")}.part`
    try {
      const doFetch = io.fetch ?? fetch
      const res = await doFetch(`${HUB}/${spec.repo}/resolve/main/${file}`, { signal: AbortSignal.timeout(io.fileTimeoutMs ?? FILE_TIMEOUT_MS) })
      if (!res.ok || !res.body) throw new Error(`model file ${file} not available (${res.status})`)
      const bytes = await download(res.body, tmp, want.size)
      if (bytes !== want.size || (await sha256File(tmp)) !== want.sha256) {
        throw new Error(`model file ${file} refused: its size or sha256 differ from the pinned build`)
      }
      renameSync(tmp, target)
      return bytes
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
  })
}

/** Downloads a model's files into `models/<repo>/`, each verified before it is kept. Returns the bytes fetched. */
export async function ensureModel(id: string, allowed: boolean, base: string = stateDirectory(), io: RuntimeIO = {}): Promise<number> {
  assertAllowed(allowed)
  const spec = modelSpec(id)
  let fetched = 0
  for (const file of spec.files) fetched += await fetchFile(spec, file, base, io)
  return fetched
}

/** Removes the runtime and every model: the person's opt-out. */
export function removeRuntime(base: string = stateDirectory()): void {
  forgetRuntimeSizes(base)
  rmSync(runtimeDirectory(base), { recursive: true, force: true })
}

type Transformers = {
  pipeline: (task: string, model: string, opts: Record<string, unknown>) => Promise<unknown>
  env: Record<string, any>
}
const loaded = new Map<string, Promise<Transformers>>()

/** The web build, imported once per runtime directory, with the local model directory set. Used by the worker. */
async function transformers(base: string): Promise<Transformers> {
  if (!installed(base)) throw new Error("local model runtime is not installed")
  const key = runtimeDirectory(base)
  const cached = loaded.get(key)
  if (cached) return cached
  const next = (async () => {
    // `process.release` is read-only in the types (and an accessor on some runtimes): swap it through a cast, restore it.
    const proc = process as unknown as { release: NodeJS.ProcessRelease }
    const release = proc.release
    proc.release = { ...release, name: "bun-web" }
    try {
      const mod = (await import(pathToFileURL(join(packageDirectory(base), "dist", "transformers.web.js")).href)) as Transformers
      const env = mod.env
      env.localModelPath = pathToFileURL(modelsDirectory(base)).href + "/"
      env.allowLocalModels = true
      env.allowRemoteModels = false
      env.backends.onnx.wasm.wasmPaths = pathToFileURL(join(runtimeDirectory(base), "node_modules", "onnxruntime-web", "dist")).href + "/"
      return mod
    } finally {
      proc.release = release
    }
  })()
  loaded.set(key, next)
  next.catch(() => loaded.delete(key))
  return next
}

export type Pipe = (input: unknown, opts: Record<string, unknown>) => Promise<any>

/** One pipeline of an installed model, loaded from disk. Called by the worker, once per model (it caches the result). */
export async function loadPipeline(id: string, base: string = stateDirectory()): Promise<Pipe> {
  const spec = modelSpec(id)
  const t = await transformers(base)
  return (await t.pipeline(spec.task, spec.repo, { dtype: spec.dtype, device: "wasm" })) as Pipe
}

/** The embedding interface the index and the daemon use. A fake implements it in tests. */
export interface Embedder {
  readonly model: string
  readonly dim: number
  /** `lane`: `bulk` for reindex batches, so a queued dictation runs first (daemon/model-worker.ts). Default: interactive. */
  embed(texts: readonly string[], kind: "query" | "passage", lane?: Lane): Promise<Float32Array[]>
}

/** The shared worker, loaded on first use (the main thread never imports the worker's code path). */
async function defaultRunner(): Promise<ModelRunner> {
  return (await import("./model-worker.js")).modelWorker
}

const embedders = new Map<string, Promise<Embedder>>()

/**
 * The embedder of a model: built once per (state directory, model), behind one flight. Its inference runs in the
 * worker, one call at a time. Queries reuse it: a query never reloads the model.
 */
export async function createEmbedder(id: string, allowed: boolean, base: string = stateDirectory(), io: RuntimeIO = {}): Promise<Embedder> {
  assertAllowed(allowed)
  const spec = modelSpec(id)
  if (spec.task !== "feature-extraction" || !spec.dim || !spec.prefix) throw new Error(`model "${id}" is not an embedding model`)
  const key = `${base}\u0000${id}`
  const cached = embedders.get(key)
  if (cached) return cached
  const made = (async (): Promise<Embedder> => {
    await (io.ensure ?? ((i, a, b) => ensureModel(i, a, b, io)))(id, allowed, base)
    const runner = io.runner ?? (await defaultRunner())
    const timeout = io.callTimeoutMs ?? CALL_TIMEOUT_MS
    return {
      model: id,
      dim: spec.dim!,
      async embed(texts, kind, lane) {
        if (texts.length === 0) return []
        const prefixed = texts.map((text) => `${spec.prefix![kind]}${text}`)
        return (await runner.call({ op: "embed", base, model: id, texts: prefixed }, timeout, lane)) as Float32Array[]
      },
    }
  })()
  embedders.set(key, made)
  made.catch(() => {
    if (embedders.get(key) === made) embedders.delete(key)
  })
  return made
}

/** The local Whisper runtime: `asr(model)` returns a pipeline, for core/voice/local-whisper.ts (runtimeWhisperLoader). */
export function createWhisperRuntime(allowed: boolean, base: string = stateDirectory(), io: RuntimeIO = {}): WhisperRuntime {
  return {
    async asr(id: string): Promise<WhisperPipeline> {
      assertAllowed(allowed)
      const spec = modelSpec(id)
      if (spec.task !== "automatic-speech-recognition") throw new Error(`model "${id}" is not a speech model`)
      await (io.ensure ?? ((i, a, b) => ensureModel(i, a, b, io)))(id, allowed, base)
      const runner = io.runner ?? (await defaultRunner())
      const timeout = io.callTimeoutMs ?? CALL_TIMEOUT_MS
      return (audio, opts) => runner.call({ op: "asr", base, model: id, audio, opts: { ...opts } }, timeout) as Promise<WhisperOutput>
    },
  }
}
