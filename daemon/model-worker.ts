/**
 * Worker of the local model runtime (WORKBENCH D9, W14): embeddings and Whisper inference run here, never on the
 * daemon's main thread (daemon/usage-worker.ts has the same reason: a WASM call would stall the tunnels and the
 * callbacks). One job in, one reply out (`id` pairs them).
 *
 * The client (`ModelWorkerClient`, the shared one is `modelWorker`) runs one job at a time. Each job has a timeout; a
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

/**
 * Runs jobs in one worker, one at a time. `url` is the worker script (tests pass a fake one). The worker is started on
 * the first job and restarted after a timeout or a crash.
 */
export class ModelWorkerClient {
  private worker: Worker | null = null
  private seq = 0
  private tail: Promise<unknown> = Promise.resolve()
  private waiting: Waiting | null = null

  constructor(private readonly url: URL = new URL("./model-worker.ts", import.meta.url)) {}

  /** Queues the job behind the ones before it. Rejects with a ModelWorkerError on timeout, crash or a failed job. */
  call(job: ModelJob, timeoutMs: number): Promise<unknown> {
    const run = () => this.once(job, timeoutMs)
    const next = this.tail.then(run, run)
    this.tail = next.catch(() => undefined)
    return next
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
