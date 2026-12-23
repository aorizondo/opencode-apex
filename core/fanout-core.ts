/**
 * Fan-out from Code Mode (2.4.13, `swarm.fanout.*`, opt-in): the pure parts. No Effect, no I/O, so tests run without a host.
 *
 * What lives here: the settings and their clamps, the limiter (children at once and children per hour, per root session),
 * the JSON-schema check of a child's answer, the text a child is given, and the choice of its model. core/fanout.ts wires
 * them to OpenCode.
 */

import { JsonSchema, Result, Schema, SchemaIssue, SchemaRepresentation } from "effect"
import { formatModel, parseModel, refOf, resolveSpeed, type Catalog, type ModelChoice } from "./model-tiers.js"

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface FanoutConfig {
  readonly enabled?: boolean
  readonly maxConcurrent?: number
  readonly maxPerHour?: number
  readonly deadlineMinutes?: number
  readonly overflow?: "queue" | "fail"
  readonly llm?: { readonly enabled?: boolean; readonly maxPerHour?: number }
  readonly workers?: { readonly enabled?: boolean; readonly idleMinutes?: number }
}

export interface FanoutSettings {
  readonly enabled: boolean
  readonly maxConcurrent: number
  readonly maxPerHour: number
  readonly deadlineMs: number
  readonly overflow: "queue" | "fail"
  readonly llm: { readonly enabled: boolean; readonly maxPerHour: number }
  readonly workers: { readonly enabled: boolean; readonly idleMs: number }
}

const MIN = 60_000
const HOUR = 60 * MIN

const clamp = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback

/** The settings with their defaults and limits applied. A 2.4.12 config (no `fanout`) is `enabled: false`. */
export function resolveFanout(config: FanoutConfig | undefined): FanoutSettings {
  return {
    enabled: config?.enabled === true,
    maxConcurrent: Math.floor(clamp(config?.maxConcurrent, 4, 1, 16)),
    maxPerHour: Math.floor(clamp(config?.maxPerHour, 30, 1, 500)),
    deadlineMs: clamp(config?.deadlineMinutes, 15, 0.1, 240) * MIN,
    overflow: config?.overflow === "fail" ? "fail" : "queue",
    llm: { enabled: config?.llm?.enabled !== false, maxPerHour: Math.floor(clamp(config?.llm?.maxPerHour, 60, 1, 2000)) },
    workers: { enabled: config?.workers?.enabled !== false, idleMs: clamp(config?.workers?.idleMinutes, 10, 0.05, 240) * MIN },
  }
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export interface Lease {
  /** Gives the slot back. Safe to call twice. */
  release(): void
}
export type Acquired = { readonly ok: true; readonly lease: Lease } | { readonly ok: false; readonly message: string }

interface Waiter {
  readonly resolve: (result: Acquired) => void
  readonly timer: ReturnType<typeof setTimeout> | undefined
  readonly onAbort: (() => void) | undefined
  readonly signal: AbortSignal | undefined
  readonly count?: boolean
}

const utc = (ms: number) => new Date(ms).toISOString().slice(11, 16)

/**
 * Children per root session: at most `maxConcurrent` run at once and at most `maxPerHour` start in any rolling hour.
 * Over the concurrency limit a call waits its turn (`overflow: "queue"`, at most `queueWaitMs`) or fails at once; over the
 * hourly limit it always fails, saying when the next slot opens. Aborting a waiting call (its signal) takes it out of the queue.
 */
export class FanoutLimiter {
  private readonly running = new Map<string, number>()
  private readonly queues = new Map<string, Waiter[]>()
  private readonly starts = new Map<string, number[]>()

  constructor(
    private readonly options: { maxConcurrent: number; maxPerHour: number; overflow: "queue" | "fail"; queueWaitMs?: number; now?: () => number },
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private recent(rootID: string): number[] {
    const cutoff = this.now() - HOUR
    const list = (this.starts.get(rootID) ?? []).filter((at) => at > cutoff)
    this.starts.set(rootID, list)
    return list
  }

  /** Why a start is refused for the hourly cap, or undefined. */
  private hourly(rootID: string): string | undefined {
    const list = this.recent(rootID)
    if (list.length < this.options.maxPerHour) return undefined
    const opens = (list[0] ?? this.now()) + HOUR
    return `The hourly limit is reached: this session already started ${list.length} fan-out children in the last hour (swarm.fanout.maxPerHour ${this.options.maxPerHour}). The next slot opens at ${utc(opens)} UTC.`
  }

  private grant(rootID: string, count = true): Lease {
    this.running.set(rootID, (this.running.get(rootID) ?? 0) + 1)
    if (count) this.recent(rootID).push(this.now())
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        const left = (this.running.get(rootID) ?? 1) - 1
        if (left <= 0) this.running.delete(rootID)
        else this.running.set(rootID, left)
        this.next(rootID)
      },
    }
  }

  private next(rootID: string): void {
    const queue = this.queues.get(rootID)
    while (queue && queue.length > 0 && (this.running.get(rootID) ?? 0) < this.options.maxConcurrent) {
      const waiter = queue.shift()!
      if (waiter.timer) clearTimeout(waiter.timer)
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort)
      const refused = waiter.count === false ? undefined : this.hourly(rootID)
      waiter.resolve(refused ? { ok: false, message: refused } : { ok: true, lease: this.grant(rootID, waiter.count !== false) })
    }
    if (queue && queue.length === 0) this.queues.delete(rootID)
  }

  /**
   * `count: false` takes a slot without counting a start for the hourly cap: a worker counts once when it starts, and each of its
   * asks only holds a slot while it runs.
   */
  acquire(rootID: string, signal?: AbortSignal, count = true): Promise<Acquired> {
    const refused = count ? this.hourly(rootID) : undefined
    if (refused) return Promise.resolve({ ok: false, message: refused })
    if ((this.running.get(rootID) ?? 0) < this.options.maxConcurrent) return Promise.resolve({ ok: true, lease: this.grant(rootID, count) })
    if (this.options.overflow === "fail")
      return Promise.resolve({
        ok: false,
        message: `The concurrency limit is reached: ${this.running.get(rootID)} fan-out children are already running for this session (swarm.fanout.maxConcurrent ${this.options.maxConcurrent}). Wait for one to finish, or launch fewer at a time.`,
      })
    if (signal?.aborted) return Promise.resolve({ ok: false, message: "The call was aborted while it waited for a free slot." })
    return new Promise<Acquired>((resolve) => {
      const queue = this.queues.get(rootID) ?? []
      this.queues.set(rootID, queue)
      const waitMs = this.options.queueWaitMs ?? 10 * MIN
      const drop = (message: string) => {
        const at = queue.indexOf(waiter)
        if (at >= 0) queue.splice(at, 1)
        if (queue.length === 0 && this.queues.get(rootID) === queue) this.queues.delete(rootID)
        if (waiter.timer) clearTimeout(waiter.timer)
        resolve({ ok: false, message })
      }
      const onAbort = signal ? () => drop("The call was aborted while it waited for a free slot.") : undefined
      const timer = setTimeout(
        () => drop(`No slot opened in ${Math.round(waitMs / MIN)} minutes (swarm.fanout.maxConcurrent ${this.options.maxConcurrent}): the call gave up waiting.`),
        waitMs,
      )
      timer.unref?.()
      const waiter: Waiter = { resolve, timer, onAbort, signal, count }
      if (signal && onAbort) signal.addEventListener("abort", onAbort, { once: true })
      queue.push(waiter)
    })
  }

  /** For the status line: how many run, wait and started in the last hour. */
  stats(rootID: string): { running: number; queued: number; lastHour: number } {
    return { running: this.running.get(rootID) ?? 0, queued: this.queues.get(rootID)?.length ?? 0, lastHour: this.recent(rootID).length }
  }

  /** Empties every queue, e.g. when the plugin unloads: waiting calls fail instead of hanging. */
  drain(message = "The plugin was reloaded; the call did not start."): void {
    for (const queue of this.queues.values()) for (const waiter of queue.splice(0)) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.resolve({ ok: false, message })
    }
    this.queues.clear()
  }
}

/** Only the hourly cap (apex_llm has no concurrency limit: one request, no tools). Same message shape as the limiter's. */
export class HourlyCap {
  private readonly starts = new Map<string, number[]>()
  constructor(private readonly options: { maxPerHour: number; label: string; now?: () => number }) {}

  /** Counts one start for the root, or says why not. */
  take(rootID: string): { ok: true } | { ok: false; message: string } {
    const now = (this.options.now ?? Date.now)()
    const list = (this.starts.get(rootID) ?? []).filter((at) => at > now - HOUR)
    if (list.length >= this.options.maxPerHour) {
      this.starts.set(rootID, list)
      return {
        ok: false,
        message: `The hourly limit is reached: this session already made ${list.length} ${this.options.label} calls in the last hour (limit ${this.options.maxPerHour}). The next slot opens at ${utc((list[0] ?? now) + HOUR)} UTC.`,
      }
    }
    list.push(now)
    this.starts.set(rootID, list)
    return { ok: true }
  }
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export interface CompiledSchema {
  /** What the child sees as the input of `apex_return`. Its root is always an object; any other root is wrapped as `{ value }`. */
  readonly json: JsonSchema.JsonSchema
  readonly wrapped: boolean
  readonly codec: Schema.Codec<unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

const formatter = SchemaIssue.makeFormatterStandardSchemaV1()

function compile(json: JsonSchema.JsonSchema, wrapped: boolean): Result.Result<CompiledSchema, string> {
  // Patterns guide the model but are not enforced: a regex written by one model and run on another's answer could block the server.
  const codec = Result.try(() =>
    Schema.make<Schema.Codec<unknown>>(SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(json), { patterns: "ignore" }).ast),
  )
  if (Result.isFailure(codec)) return Result.fail(`schema is not a JSON Schema this runtime can validate against: ${String(codec.failure)}`)
  return Result.succeed({ json, wrapped, codec: codec.success })
}

/** A script's JSON schema, ready to show a child and to check its answer against. A non-object root is wrapped as `{ value }`. */
export function compileSchema(schema: unknown): Result.Result<CompiledSchema, string> {
  if (!isRecord(schema)) return Result.fail("schema must be a JSON Schema object.")
  const json = schema as JsonSchema.JsonSchema
  if (json.type === "object") return compile(json, false)
  // `$ref`s resolve against the root, so the definitions move up to the wrapper with the root-only keywords.
  const { $schema, $id, $defs, definitions, ...value } = json as Record<string, unknown>
  return compile(
    {
      ...($schema === undefined ? {} : { $schema }),
      ...($id === undefined ? {} : { $id }),
      type: "object",
      properties: { value },
      required: ["value"],
      additionalProperties: false,
      ...($defs === undefined ? {} : { $defs }),
      ...(definitions === undefined ? {} : { definitions }),
    } as JsonSchema.JsonSchema,
    true,
  )
}

/** Checks an answer. The failure lists what to fix, written for the child to correct it. */
export function checkAnswer(compiled: CompiledSchema, value: unknown): Result.Result<unknown, string> {
  const decoded = Schema.decodeUnknownResult(compiled.codec)(value, { errors: "all" })
  if (Result.isSuccess(decoded)) return Result.succeed(compiled.wrapped && isRecord(decoded.success) ? decoded.success.value : decoded.success)
  const issues = formatter(decoded.failure.issue).issues
  const lines = issues.slice(0, 8).map((issue) => {
    const path = (issue.path ?? [])
      .map((segment) => (typeof segment === "object" ? segment.key : segment))
      .slice(compiled.wrapped ? 1 : 0)
      .reduce<string>((text, key) => (typeof key === "number" ? `${text}[${key}]` : text === "" ? String(key) : `${text}.${String(key)}`), "")
    return `- ${path || "root"}: ${issue.message}`
  })
  if (issues.length > 8) lines.push(`- ...and ${issues.length - 8} more`)
  return Result.fail(lines.join("\n"))
}

/** `retries`: 0 to 3, default 1. */
export const retriesOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.min(3, Math.max(0, Math.floor(value))) : 1)

// ---------------------------------------------------------------------------
// The child's text
// ---------------------------------------------------------------------------

/** The tool a child launched with a schema answers through. Only those children see it. */
export const RETURN_TOOL = "apex_return"

/**
 * What the child is told. The task comes first, unchanged: its first line may be `[step N]`, which the plan reads from the
 * child's first message (core/plan-tracking.ts). The rules go after it.
 */
export function childPrompt(task: string, structured: boolean): string {
  return [
    task,
    "",
    "---",
    "You were started by a Code Mode script through apex_agent. The script reads your answer as data as soon as you stop; no person reads it.",
    "- Do the task above, and only that task.",
    structured
      ? `- When you are done, call the \`${RETURN_TOOL}\` tool once with your result. Its input is the shape the script needs. Do not put the result in a text reply, and do nothing after the call. A call that does not match is sent back to you with what to fix.`
      : "- End with the result itself as your final message: no greetings, no confirmation and no summary of what you did. If asked for JSON, reply with only the JSON, without a code fence.",
  ].join("\n")
}

/** `apex_llm` with a schema: the model has no tool to answer through, so it writes the JSON itself. */
export function llmPrompt(prompt: string, compiled: CompiledSchema | undefined): string {
  if (!compiled) return prompt
  return `${prompt}\n\nAnswer with ONLY a JSON value that matches this JSON schema: no prose, no code fence.\n${JSON.stringify(compiled.json)}`
}

export const llmRetry = (errors: string) => `Your answer did not match the schema:\n${errors}\nAnswer again with ONLY the corrected JSON value.`

/** The JSON in a model's text: the whole text, or the first fenced block, or the outermost object/array. */
export function extractJson(text: string): Result.Result<unknown, string> {
  const candidates = [text.trim()]
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fenced?.[1]) candidates.push(fenced[1].trim())
  for (const [open, close] of [["{", "}"], ["[", "]"]] as const) {
    const from = text.indexOf(open)
    const to = text.lastIndexOf(close)
    if (from >= 0 && to > from) candidates.push(text.slice(from, to + 1))
  }
  for (const candidate of candidates) {
    try {
      return Result.succeed(JSON.parse(candidate) as unknown)
    } catch {
      // try the next candidate
    }
  }
  return Result.fail("the answer is not valid JSON")
}

export const returnReminder = `You ended without calling ${RETURN_TOOL}. Call it now with your result, and do nothing else.`

// ---------------------------------------------------------------------------
// Roles and models
// ---------------------------------------------------------------------------

/** Why a role cannot be fanned out, or undefined when it can. `fanoutRoles` are the swarm's subagent roles that are not disabled. */
export function roleProblem(role: string | undefined, fanoutRoles: readonly string[]): string | undefined {
  if (!role) return `Pass role: one of ${fanoutRoles.join(", ")}.`
  if (fanoutRoles.includes(role)) return undefined
  if (role === "build" || role === "plan") return `The ${role} role is a primary agent and cannot run as a fan-out child. Use one of ${fanoutRoles.join(", ")}.`
  return `Unknown role "${role}": apex_agent runs the swarm's subagent roles only (${fanoutRoles.join(", ")}), not custom agents.`
}

export type ChosenModel =
  | { readonly ok: true; readonly model: ModelChoice | null; readonly notice?: string }
  | { readonly ok: false; readonly message: string }

/**
 * The model of a child: the one asked for, or the role's. A model whose provider is out of quota is not used: the child runs
 * on the role's model (the swarm's normal fallback) and the answer says so. A model that is not in the catalogue, or has no
 * such variant, is an error with what exists. `roleModel` is already the pick that skips blocked providers.
 */
export function chooseModel(input: {
  requested: string | undefined
  roleModel: ModelChoice | null
  catalog: Catalog | null
  blocks: Readonly<Record<string, number>>
  now?: number
  /** What ran on the fallback, for the notice. */
  who?: string
}): ChosenModel {
  const now = input.now ?? Date.now()
  if (!input.requested?.trim()) return { ok: true, model: input.roleModel }
  const wanted = parseModel(input.requested)
  if (!wanted) return { ok: false, message: `model "${input.requested}" is not provider/model#variant.` }
  if (input.catalog) {
    const variants = input.catalog.get(refOf(wanted))
    if (!variants) return { ok: false, message: `model ${refOf(wanted)} is not in the catalogue (apex_swarm_models action=status lists the models).` }
    if (wanted.variant && !variants.includes(wanted.variant))
      return { ok: false, message: `model ${refOf(wanted)} has no variant "${wanted.variant}" (it has: ${variants.join(", ") || "none"}).` }
  }
  const until = input.blocks[wanted.providerID]
  if (until !== undefined && until > now) {
    return {
      ok: true,
      model: input.roleModel,
      notice: `Model ${formatModel(wanted)} was not used: provider ${wanted.providerID} is out of quota until ${utc(until)} UTC. ${input.who ?? "The child"} ran on ${input.roleModel ? formatModel(input.roleModel) : "the session's model"}, the role's normal fallback.`,
    }
  }
  return { ok: true, model: resolveSpeed(wanted, input.catalog) }
}

/** The text of the answer a child leaves: the text parts of its last assistant message. */
export function lastReplyText(messages: readonly unknown[], afterID?: string): { text: string; error?: { type?: string; message?: string } } | undefined {
  let start = 0
  if (afterID !== undefined) {
    const at = messages.findIndex((message) => (message as { id?: unknown })?.id === afterID)
    start = at >= 0 ? at + 1 : 0
  }
  for (let i = messages.length - 1; i >= start; i--) {
    const message = messages[i] as { type?: unknown; error?: unknown; content?: ReadonlyArray<{ type?: unknown; text?: unknown }> }
    if (message?.type !== "assistant") continue
    const parts = Array.isArray(message.content) ? message.content : []
    const text = parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n").trim()
    const error = message.error as { type?: string; message?: string } | undefined | null
    return { text, ...(error ? { error } : {}) }
  }
  return undefined
}
