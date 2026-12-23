/**
 * Worker of the local model runtime (WORKBENCH D9, W14): embeddings and Whisper inference run here, never on the
 * daemon's main thread (daemon/usage-worker.ts has the same reason: a WASM call would stall the tunnels and the
 * callbacks). One job in, one reply out (`id` pairs them).
 *
 * The client (`ModelWorkerClient`, the shared one is `modelWorker`) runs one job at a time. Interactive jobs (a dictation,
 * a recall query) run before the bulk ones (reindex batches) that wait; a job in flight is never interrupted, so an
 * interactive job waits for at most the bulk job in flight. Each job has a timeout; a
 * timeout or a crash ends the worker, the jobs waiting on it fail, and the next job starts a new worker (a WASM call
 * cannot be interrupted, so a stuck worker is replaced, not waited for). Pipelines are cached per model inside the
 * worker: a query never reloads the model.
 *
 * Replies carry fixed error text only: the query, the clip and the transcript never appear in an error.
 */

import { isMainThread } from "node:worker_threads"
import { loadPipeline, modelSpec, type Pipe } from "./model-runtime.js"

export type ModelJob =
  | { readonly op: "embed"; readonly base: string; readonly model: string; readonly texts: readonly string[] }
  | { readonly op: "asr"; readonly base: string; readonly model: string; readonly audio: Float32Array; readonly opts: Record<string, unknown> }

export type ModelRequest = ModelJob & { readonly id: number }

export type ModelReply = { readonly id: number; readonly ok: true; readonly value: unknown } | { readonly id: number; readonly ok: false; readonly code: string; readonly error: string }

export class ModelWorkerError extends Error {
  constructor(
    readonly code: "timeout" | "worker-failed" | "failed",
    message: string,
  ) {
    super(message)
    this.name = "ModelWorkerError"
  }
}

const pipes = new Map<string, Promise<Pipe>>()

function pipeFor(base: string, model: string): Promise<Pipe> {
  const key = `${base}\u0000${model}`
  let loading = pipes.get(key)
  if (!loading) {
    loading = loadPipeline(model, base)
    pipes.set(key, loading)
    loading.catch(() => pipes.delete(key))
  }
  return loading
}

/** One job, in the worker: an embedding batch (vectors cut to the model's dimension) or one Whisper clip. */
export async function handleJob(job: ModelJob): Promise<unknown> {
  const pipe = await pipeFor(job.base, job.model)
  if (job.op === "asr") return pipe(job.audio, job.opts)
  const dim = modelSpec(job.model).dim!
  const out: Float32Array[] = []
  for (const text of job.texts) {
    const v = (await pipe(text, { pooling: "mean", normalize: true })) as { data: Float32Array }
    out.push(Float32Array.from(v.data.subarray(0, dim)))
  }
  return out
}

interface Waiting {
  readonly id: number
  readonly resolve: (value: unknown) => void
  readonly reject: (error: ModelWorkerError) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/** `interactive`: a dictation or a recall query, a person waits for it. `bulk`: reindex batches, which wait for nobody. */
export type Lane = "interactive" | "bulk"

interface Queued {
  readonly job: ModelJob
  readonly timeoutMs: number
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
}

/**
 * Runs jobs in one worker, one at a time. `url` is the worker script (tests pass a fake one). The worker is started on
 * the first job and restarted after a timeout or a crash.
 */
export class ModelWorkerClient {
  private worker: Worker | null = null
  private seq = 0
  private running = false
  private readonly interactive: Queued[] = []
  private readonly bulk: Queued[] = []
  private waiting: Waiting | null = null

  constructor(private readonly url: URL = new URL("./model-worker.ts", import.meta.url)) {}

  /**
   * Queues the job: the interactive lane goes first, then the bulk lane, each in order. Rejects with a ModelWorkerError
   * on timeout, crash or a failed job. The timeout starts when the job starts, not when it is queued.
   */
  call(job: ModelJob, timeoutMs: number, lane: Lane = "interactive"): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const queue = lane === "interactive" ? this.interactive : this.bulk
      queue.push({ job, timeoutMs, resolve, reject })
      this.pump()
    })
  }

  private pump(): void {
    if (this.running) return
    const next = this.interactive.shift() ?? this.bulk.shift()
    if (!next) return
    this.running = true
    Promise.resolve()
      .then(() => this.once(next.job, next.timeoutMs))
      .then(next.resolve, next.reject)
      .finally(() => {
        this.running = false
        this.pump()
      })
  }

  private once(job: ModelJob, timeoutMs: number): Promise<unknown> {
    const current = this.start()
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.drop(new ModelWorkerError("timeout", "local model call timed out")), timeoutMs)
      this.waiting = { id, resolve, reject, timer }
      current.postMessage({ ...job, id } satisfies ModelRequest)
    })
  }

  private start(): Worker {
    if (this.worker) return this.worker
    const created = new Worker(this.url)
    created.onmessage = (event: MessageEvent<ModelReply>) => {
      const reply = event.data
      const waiting = this.waiting
      if (!waiting || waiting.id !== reply.id) return
      this.waiting = null
      clearTimeout(waiting.timer)
      if (reply.ok) waiting.resolve(reply.value)
      else waiting.reject(new ModelWorkerError("failed", reply.error))
    }
    created.onerror = () => {
      if (this.worker === created) this.drop(new ModelWorkerError("worker-failed", "local model worker failed"))
    }
    // The worker must not keep the process alive by itself: a pending call's timer does that.
    created.unref()
    this.worker = created
    return created
  }

  /** Ends the worker and fails the job waiting on it. The next job starts a new worker. */
  private drop(error: ModelWorkerError): void {
    const current = this.worker
    this.worker = null
    current?.terminate()
    const waiting = this.waiting
    this.waiting = null
    if (waiting) {
      clearTimeout(waiting.timer)
      waiting.reject(error)
    }
  }
}

/** The daemon's shared worker (created on first use, no worker is started until then). */
export const modelWorker = new ModelWorkerClient()

/** The worker's own global scope (`self` is not in this project's lib typings). */
interface WorkerScope {
  onmessage: ((event: MessageEvent<ModelRequest>) => void) | null
  postMessage(message: ModelReply): void
}

if (!isMainThread) {
  const scope = globalThis as unknown as WorkerScope
  scope.onmessage = (event) => {
    const request = event.data
    handleJob(request).then(
      (value) => scope.postMessage({ id: request.id, ok: true, value }),
      () => scope.postMessage({ id: request.id, ok: false, code: "failed", error: "local model call failed" }),
    )
  }
}
