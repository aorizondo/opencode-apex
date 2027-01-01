/**
 * Fan-out from Code Mode (2.4.13, `swarm.fanout.enabled`, opt-in): a script launches swarm subagents and waits for them.
 *
 * OpenCode's own `codemode_agents` flag gives a script `agent()`, which starts any model on any agent outside the swarm's rules.
 * apex stays off that flag and offers its own tools instead, so roles, lanes, permissions and quota still decide:
 *
 *   apex_agent   one child session of the CALLER, awaited. Roles: the swarm's subagents, writers included.
 *   apex_return  (internal) how a child launched with a `schema` hands its answer back, validated.
 *
 * Who may launch what is not decided here: the call asks OpenCode for the `subagent` permission of the caller's own session
 * (`ctx.permission.assert`, the same check the native `subagent` tool makes). That check runs through the swarm's lanes
 * (core/swarm-policy.ts): build and plan may delegate, every other role is denied, and a person's own `subagent` rules apply on top.
 * The child is created like a native one (role, its permissions, no extra), so it can never do more than a native delegation.
 *
 * Nothing runs on its own and nothing outlives its call: a call that is aborted (the script stopped, the turn interrupted, the person
 * stopping the session) interrupts its child; a deadline per child, and a finalizer on unload, stop the rest.
 */

import { Effect, Fiber, Result, Stream } from "effect"
import type { Scope } from "effect"
import { Tool } from "@opencode/plugin/effect"
import type { Plugin } from "@opencode/plugin/effect"
import { resolveRootSessionID } from "./advisor-session.js"
import {
  FanoutLimiter,
  RETURN_TOOL,
  checkAnswer,
  HourlyCap,
  childPrompt,
  chooseModel,
  compileSchema,
  extractJson,
  lastReplyText,
  llmPrompt,
  llmRetry,
  retriesOf,
  returnReminder,
  roleProblem,
  type CompiledSchema,
  type FanoutSettings,
  type Lease,
} from "./fanout-core.js"
import { FANOUT_METADATA_KEY, markFanoutAnswered, markFanoutChild } from "./fanout-registry.js"
import { formatModel, type Catalog, type ModelChoice } from "./model-tiers.js"
import { featureOff, hostHas } from "./compat.js"
import { pluginLog } from "./plugin-log.js"
import { noteTask } from "./typed-ledger.js"
import { outboundRedact, redactHandler } from "../redact.js"
import { serverRequest } from "./memory-fork.js"

export interface FanoutDeps {
  readonly settings: FanoutSettings
  /** The swarm's subagent roles that are not disabled: what `apex_agent` may start. */
  readonly roles: readonly string[]
  /** The model the swarm resolved for a role now (quota blocks already skipped), or null. */
  readonly roleModel: (role: string) => ModelChoice | null
  readonly catalog: () => Catalog | null
  /** Providers out of quota and until when (ms). */
  readonly blocks: () => Record<string, number>
  /** The fast tier's model: what `apex_llm` uses without `model`. */
  readonly fastModel?: () => ModelChoice | null
  /** Redactor for text bound for a model; undefined = no engine, nothing is sent. Tests inject theirs. */
  readonly redact?: (text: string) => string | undefined
}

/** A failure the script sees as the rejection of its call. */
class FanoutError extends Error {}

const fail = (message: string): never => {
  throw new FanoutError(message)
}

/** An error out of a promise, as the tool's failure. */
const toolError = (error: unknown): Tool.Error =>
  error instanceof Tool.Error ? error : new Tool.Error({ message: error instanceof Error ? error.message : String(error) })

interface Terminal {
  readonly kind: "succeeded" | "failed" | "interrupted"
  readonly error?: { readonly type?: string }
}

/** A child this plugin started and still holds. */
interface Child {
  readonly id: string
  readonly role: string
  readonly caller: string
  readonly root: string
  readonly kind: "agent" | "worker"
  model: string
  /** The schema of the turn in flight: `apex_return` is visible to the child only while it is set. */
  compiled?: CompiledSchema
  retries: number
  invalid: number
  lastErrors?: string
  answer?: { readonly value: unknown }
  exhausted?: string
  /** Wakes the parent's wait when an answer or the exhaustion of corrections is recorded. */
  wake?: () => void
  lease?: Lease
  closed: boolean
  /** Clears what a worker keeps besides the session (its idle timers). */
  dispose?: () => void
}

/** Milliseconds as minutes, one decimal at most. */
const minutes = (ms: number): number => Math.round(ms / 6000) / 10

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true })
  })

/** The `apex_return` call of this turn whose input passes the schema, read back from the child's messages. */
export function recordedAnswer(messages: readonly unknown[], afterID: string | undefined, compiled: CompiledSchema): { value: unknown } | undefined {
  let start = 0
  if (afterID !== undefined) {
    const at = messages.findIndex((message) => (message as { id?: unknown })?.id === afterID)
    start = at >= 0 ? at + 1 : 0
  }
  for (let i = messages.length - 1; i >= start; i--) {
    const message = messages[i] as { type?: unknown; content?: ReadonlyArray<{ type?: unknown; name?: unknown; state?: { status?: unknown; input?: unknown } }> }
    if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
    for (const part of [...message.content].reverse()) {
      if (part?.type !== "tool" || part.name !== RETURN_TOOL || part.state?.status !== "completed") continue
      const checked = checkAnswer(compiled, part.state.input)
      if (Result.isSuccess(checked)) return { value: checked.success }
    }
  }
  return undefined
}

export function registerFanout(ctx: Plugin.Context, deps: FanoutDeps): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { settings } = deps
    const limiter = new FanoutLimiter({
      maxConcurrent: settings.maxConcurrent,
      maxPerHour: settings.maxPerHour,
      overflow: settings.overflow,
    })
    const children = new Map<string, Child>()
    const waiting = new Map<string, Set<(terminal: Terminal) => void>>()

    // --- Small wrappers over ctx.session (Promise side) -------------------------------------------------------------------
    const run = <A>(effect: Effect.Effect<A, unknown>): Promise<A> => Effect.runPromise(effect)
    const sessionInfo = (id: string) =>
      run(ctx.session.get({ sessionID: id as never }) as Effect.Effect<unknown, unknown>).then(
        (info) =>
          info as {
            id?: string
            parentID?: string
            agent?: unknown
            model?: { providerID?: unknown; id?: unknown; variant?: unknown }
            time?: { busy?: unknown; idle?: unknown }
            outcome?: unknown
          },
      )
    const messagesOf = (id: string): Promise<readonly unknown[]> =>
      run(ctx.session.context({ sessionID: id as never }) as Effect.Effect<unknown, unknown>).then(
        (messages) => messages as readonly unknown[],
        () => [] as readonly unknown[],
      )
    const lastAssistantID = async (id: string): Promise<string | undefined> => {
      const messages = await messagesOf(id)
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i] as { type?: unknown; id?: unknown }
        if (message?.type === "assistant") return typeof message.id === "string" ? message.id : undefined
      }
      return undefined
    }
    /** Interrupts a child's run. Never throws: a child that is already idle or gone needs nothing. */
    const stopRun = (id: string): Promise<void> =>
      run(ctx.session.interrupt({ sessionID: id as never } as never) as Effect.Effect<unknown, unknown>).then(
        () => undefined,
        () => undefined,
      )

    // --- Runs: when did the child's turn end? -------------------------------------------------------------------------------
    // The bus announces it (`session.execution.succeeded|failed|interrupted`). A poll of the session backs it up for the time a
    // plugin instance misses an event (a reload in between): `time.idle` is written a little after the announcement, so a session
    // counts as finished once its idle time is not before its busy time and that busy time is newer than the run before the prompt.
    const settle = (sessionID: string, terminal: Terminal) => {
      const set = waiting.get(sessionID)
      if (!set) return
      waiting.delete(sessionID)
      for (const resolve of set) resolve(terminal)
    }
    yield* ctx.event.subscribe({ types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] } as never).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          const e = event as { type?: string; data?: { sessionID?: unknown; error?: { type?: string } } }
          const sessionID = typeof e.data?.sessionID === "string" ? e.data.sessionID : undefined
          if (!sessionID || !waiting.has(sessionID)) return
          const kind = e.type === "session.execution.succeeded" ? "succeeded" : e.type === "session.execution.failed" ? "failed" : "interrupted"
          settle(sessionID, { kind, ...(e.data?.error ? { error: e.data.error } : {}) })
        }),
      ),
      Effect.forkScoped,
    )

    /** Registers before the prompt is sent, so a run that ends at once cannot be missed. `previous`: start of the child's last run. */
    const watchRun = (id: string, previous: number): { done: Promise<Terminal>; cancel: () => void } => {
      let resolve!: (terminal: Terminal) => void
      const done = new Promise<Terminal>((r) => (resolve = r))
      const set = waiting.get(id) ?? new Set()
      set.add(resolve)
      waiting.set(id, set)
      const poll = setInterval(() => {
        void sessionInfo(id).then(
          (info) => {
            const busy = typeof info.time?.busy === "number" ? info.time.busy : undefined
            const idle = typeof info.time?.idle === "number" ? info.time.idle : undefined
            if (busy === undefined || idle === undefined || busy <= previous || idle < busy) return
            const outcome = info.outcome === "failed" ? "failed" : info.outcome === "interrupted" ? "interrupted" : "succeeded"
            settle(id, { kind: outcome })
          },
          () => undefined,
        )
      }, 3000)
      poll.unref?.()
      return {
        done,
        cancel: () => {
          clearInterval(poll)
          const left = waiting.get(id)
          left?.delete(resolve)
          if (left && left.size === 0) waiting.delete(id)
        },
      }
    }

    // --- Limits on depth -----------------------------------------------------------------------------------------------------
    // OpenCode's `experimental.subagent_depth` (default 2): another generation of children is refused when the caller already has
    // that many ancestors (session/subagent-depth.ts). Read from the config documents the server holds, cached a minute.
    let depthCache: { at: number; limit: number } | undefined
    const depthLimit = async (): Promise<number> => {
      if (depthCache && Date.now() - depthCache.at < 60_000) return depthCache.limit
      let limit = 2
      const reply = await serverRequest(ctx, "GET", "/api/config")
      const list = Array.isArray(reply.json) ? reply.json : Array.isArray((reply.json as { data?: unknown } | undefined)?.data) ? (reply.json as { data: unknown[] }).data : []
      for (const entry of list) {
        const value = (entry as { info?: { experimental?: { subagent_depth?: unknown } } })?.info?.experimental?.subagent_depth
        if (typeof value === "number" && Number.isInteger(value) && value >= 0) limit = value
      }
      depthCache = { at: Date.now(), limit }
      return limit
    }
    const depthProblem = async (callerID: string): Promise<string | undefined> => {
      const limit = await depthLimit()
      let current = await sessionInfo(callerID)
      for (let depth = 0; depth < limit; depth++) {
        if (!current.parentID) return undefined
        current = await sessionInfo(current.parentID)
      }
      return `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`
    }

    // --- A child: create, ask, close ---------------------------------------------------------------------------------------
    const modelRef = (model: ModelChoice) => ({ providerID: model.providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) })

    /** The checks every launch passes, in order: role, depth, the caller's `subagent` permission (the lanes), the limits, the model. */
    const admit = async (
      input: { role?: string; model?: string },
      context: Tool.Context,
      signal: AbortSignal,
    ): Promise<{ root: string; model: ModelChoice | null; notice?: string; lease: Lease; callerModel: ModelChoice | null }> => {
      const problem = roleProblem(input.role, deps.roles)
      if (problem) fail(problem)
      const role = input.role!
      const depth = await depthProblem(String(context.sessionID))
      if (depth) fail(depth)
      // The same check the native `subagent` tool makes, for the caller's own session and agent: the swarm's lanes, then the
      // person's rules. A caller that may not delegate to this role by those rules may not here either.
      await run(
        ctx.permission
          .assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "subagent",
            resources: [role],
            save: [role],
            source: { type: "tool", messageID: String(context.messageID), id: String(context.id) },
          } as never)
          .pipe(Effect.mapError((error) => new FanoutError(`Subagent denied: ${role}. ${(error as { message?: string })?.message ?? ""}`.trim()))) as Effect.Effect<void, unknown>,
      )
      const root = await resolveRootSessionID(ctx, String(context.sessionID))
      const acquired = await limiter.acquire(root, signal)
      if (!acquired.ok) return fail(acquired.message)
      try {
        const callerInfo = await sessionInfo(String(context.sessionID))
        const callerModel: ModelChoice | null =
          callerInfo.model?.providerID && callerInfo.model.id
            ? { providerID: String(callerInfo.model.providerID), id: String(callerInfo.model.id), ...(callerInfo.model.variant ? { variant: String(callerInfo.model.variant) } : {}) }
            : null
        const chosen = chooseModel({ requested: input.model, roleModel: deps.roleModel(role), catalog: deps.catalog(), blocks: deps.blocks() })
        if (!chosen.ok) return fail(chosen.message)
        return { root, model: chosen.model ?? callerModel, ...(chosen.notice ? { notice: chosen.notice } : {}), lease: acquired.lease, callerModel }
      } catch (error) {
        acquired.lease.release()
        throw error
      }
    }

    const createChild = async (
      spec: { kind: "agent" | "worker"; role: string; title: string; caller: string; root: string; model: ModelChoice | null; retries: number; lease: Lease },
    ): Promise<Child> => {
      const created = (await run(
        ctx.session.create({
          parentID: spec.caller as never,
          title: spec.title,
          agent: spec.role as never,
          ...(spec.model ? { model: modelRef(spec.model) as never } : {}),
          // Durable: the stuck watcher reads it from the session list (a fan-out child never sends the native subagent report).
          metadata: { [FANOUT_METADATA_KEY]: { kind: spec.kind, role: spec.role } } as never,
          // Like OpenCode's own structured output: a deny-by-default role such as explore strips tools outside its list, and
          // apex_return is how the child answers. The tool is shown only while a turn has a schema (the context hook below).
          permissions: [{ action: RETURN_TOOL, resource: "*", effect: "allow" }] as never,
        } as never) as Effect.Effect<unknown, unknown>,
      )) as { id: string }
      const id = String(created.id)
      markFanoutChild(id)
      const child: Child = {
        id,
        role: spec.role,
        caller: spec.caller,
        root: spec.root,
        kind: spec.kind,
        model: formatModel(spec.model),
        retries: spec.retries,
        invalid: 0,
        lease: spec.lease,
        closed: false,
      }
      children.set(id, child)
      return child
    }

    /** Stops a child's run and gives its slot back. Idempotent. */
    const closeChild = async (child: Child, why: string): Promise<void> => {
      if (child.closed) return
      child.closed = true
      children.delete(child.id)
      child.compiled = undefined
      child.dispose?.()
      child.lease?.release()
      child.lease = undefined
      await stopRun(child.id)
      pluginLog("info", `[apex.fanout] ${child.kind} ${child.id} (${child.role}) closed: ${why}`)
    }

    /**
     * One turn of a child: send the text, wait for the answer, and for a schema keep asking until a valid answer comes or the
     * corrections run out. Returns the checked value, or the text of the child's last message.
     */
    const turn = async (child: Child, text: string, options: { compiled?: CompiledSchema; retries: number; signal: AbortSignal; deadlineAt: number }): Promise<{ value?: unknown; text?: string }> => {
      child.compiled = options.compiled
      child.retries = options.retries
      child.invalid = 0
      child.answer = undefined
      child.exhausted = undefined
      child.lastErrors = undefined
      let sent = text
      try {
        for (let reminders = 0; ; reminders++) {
          if (options.signal.aborted) return fail("The call was aborted.")
          const before = await lastAssistantID(child.id)
          const last = (await sessionInfo(child.id).catch(() => undefined))?.time?.busy
          const woken = new Promise<"wake">((resolve) => (child.wake = () => resolve("wake")))
          const aborted = new Promise<"abort">((resolve) => options.signal.addEventListener("abort", () => resolve("abort"), { once: true }))
          const remaining = options.deadlineAt - Date.now()
          if (remaining <= 0) return fail(`The child did not finish before its deadline (swarm.fanout.deadlineMinutes ${minutes(settings.deadlineMs)}). It was stopped.`)
          const timer = new Promise<"deadline">((resolve) => {
            const handle = setTimeout(() => resolve("deadline"), remaining)
            handle.unref?.()
            options.signal.addEventListener("abort", () => clearTimeout(handle), { once: true })
          })
          let outcome: Terminal | "wake" | "abort" | "deadline"
          const watch = watchRun(child.id, typeof last === "number" ? last : 0)
          try {
            noteTask(child.id, sent)
            await run(ctx.session.prompt({ sessionID: child.id as never, text: sent } as never) as Effect.Effect<unknown, unknown>)
            outcome = await Promise.race([watch.done, woken, aborted, timer])
          } catch (error) {
            // The prompt was not taken: nothing will end this watch.
            watch.cancel()
            throw error
          } finally {
            child.wake = undefined
          }
          try {
            if (outcome === "abort") return fail("The call was aborted; its child was stopped.")
            if (outcome === "deadline") return fail(`The child did not finish before its deadline (swarm.fanout.deadlineMinutes ${minutes(settings.deadlineMs)}). It was stopped.`)
            // Read through the object: the checker narrows `child.answer` to what this function assigned above.
            const state: Pick<Child, "answer" | "exhausted"> = child
            if (state.answer) {
              // The answer is in. The child normally ends its turn at once; give it a few seconds, then stop it.
              if (outcome === "wake" && (await Promise.race([watch.done, sleep(8000, options.signal)])) === undefined) {
                // Waited for, so that a worker's next ask does not take the end of this run for its own.
                await stopRun(child.id)
                await Promise.race([watch.done, sleep(2000, options.signal)])
              }
              markFanoutAnswered(child.id)
              return { value: state.answer.value }
            }
            if (state.exhausted) return fail(`The child's answer did not match the schema after ${options.retries} correction(s):\n${state.exhausted}`)
            if (outcome === "wake") return fail("Internal error: the child was woken with no answer recorded.")
            const terminal = outcome as Terminal
            if (terminal.kind === "failed") {
              const type = terminal.error?.type ?? "error"
              return fail(`The child failed (${type}). ${/quota|limit|budget/.test(type) ? "Its provider is out of quota: the swarm moves the role to another provider, so launching it again uses that." : ""}`.trim())
            }
            if (terminal.kind === "interrupted") return fail("The child was interrupted (its session was stopped).")
            const messages = await messagesOf(child.id)
            const reply = lastReplyText(messages, before)
            if (reply?.error) return fail(`The child failed: ${reply.error.message ?? reply.error.type ?? "error"}.`)
            if (!options.compiled) return { text: reply?.text ?? "" }
            const recorded = recordedAnswer(messages, before, options.compiled)
            if (recorded) {
              markFanoutAnswered(child.id)
              return { value: recorded.value }
            }
            if (reminders >= options.retries) return fail(`The child ended without a valid answer through ${RETURN_TOOL}${child.lastErrors ? `:\n${child.lastErrors}` : "."}`)
            sent = returnReminder
          } finally {
            watch.cancel()
          }
        }
      } finally {
        child.compiled = undefined
      }
    }

    // --- Tool: apex_return (the child's side) ------------------------------------------------------------------------------
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: RETURN_TOOL,
        options: { codemode: false },
        description:
          "Return your final result to the script that started you. Call it once when your work is done; the result is checked against the shape the script needs.",
        // Each child is shown its own schema by the context hook below.
        input: { type: "object" },
        execute: (input: unknown, toolContext: Tool.Context) =>
          Effect.gen(function* () {
            if (toolContext.codemode === true) return yield* new Tool.Error({ message: `${RETURN_TOOL} must be called directly, not inside execute.` })
            const child = children.get(String(toolContext.sessionID))
            if (!child?.compiled) return yield* new Tool.Error({ message: `${RETURN_TOOL} only works in an agent started by apex_agent with a schema.` })
            const checked = checkAnswer(child.compiled, input)
            if (Result.isFailure(checked)) {
              child.invalid++
              child.lastErrors = checked.failure
              if (child.invalid > child.retries) {
                child.exhausted = checked.failure
                child.wake?.()
                return yield* new Tool.Error({ message: `The result does not match the required schema and the corrections are used up:\n${checked.failure}\nStop here: end your turn without another call.` })
              }
              return yield* new Tool.Error({
                message: `The result does not match the required schema:\n${checked.failure}\n\nCall ${RETURN_TOOL} again with a corrected result (correction ${child.invalid} of ${child.retries}).`,
              })
            }
            child.answer = { value: checked.success }
            child.wake?.()
            return { content: "Result recorded and returned to the script. Do nothing else." }
          }),
      } as never)
    })

    // The child sees apex_return only in a turn that has a schema, and with that schema as its input; every other session loses it.
    const shape = (event: { sessionID: unknown; tools: Record<string, { description: string; input: unknown }> }) =>
      Effect.sync(() => {
        const tool = event.tools[RETURN_TOOL]
        if (!tool) return
        const compiled = children.get(String(event.sessionID))?.compiled
        if (!compiled) {
          delete event.tools[RETURN_TOOL]
          return
        }
        tool.input = compiled.json
      })
    yield* ctx.session.hook("context", shape as never)
    yield* ctx.session.hook("compaction", shape as never)
    yield* ctx.session.hook("generate", shape as never)

    // --- Tool: apex_agent --------------------------------------------------------------------------------------------------
    const roleList = deps.roles.join(", ")
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_agent",
        description:
          `Run one swarm subagent as a child session of yours and wait for its result. Roles: ${roleList}. Without \`model\` it runs on the role's own model; ` +
          "`model` is provider/model#variant. With `schema` (a JSON schema) the child answers through a validated tool and the result is that value; " +
          "without it the result is its final text. The child starts with no context: put everything it needs in `prompt` " +
          "(start with `[step N]` to tie it to your plan). Several calls started before awaiting run in parallel, within the session's limits. " +
          "A child that writes files needs files of its own: two writers must not touch the same one.",
        input: {
          type: "object",
          properties: {
            role: { type: "string", enum: [...deps.roles], description: "The swarm subagent to run" },
            prompt: { type: "string", description: "The whole task: the child has no other context" },
            schema: { type: "object", description: "JSON schema of the answer; the result is a value that matches it" },
            label: { type: "string", description: "Short title for the child session" },
            retries: { type: "integer", minimum: 0, maximum: 3, description: "Corrections the child gets for an invalid answer (default 1)" },
            model: { type: "string", description: "provider/model#variant, instead of the role's model" },
          },
          required: ["role", "prompt"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            result: { description: "The child's text, or the value that matches `schema`" },
            sessionID: { type: "string", description: "The child session" },
            role: { type: "string" },
            model: { type: "string", description: "The model the child ran on" },
            notice: { type: "string", description: "Set when the model asked for was not used (its provider is out of quota)" },
          },
          required: ["result", "sessionID", "role", "model"],
          additionalProperties: false,
        },
        execute: (rawInput: unknown, context: Tool.Context) =>
          Effect.tryPromise({
            try: async (effectSignal) => {
              const input = (rawInput ?? {}) as { role?: string; prompt?: string; schema?: unknown; label?: string; retries?: number; model?: string }
              const prompt = typeof input.prompt === "string" ? input.prompt : ""
              if (!prompt.trim()) fail("apex_agent needs a non-empty prompt.")
              let compiled: CompiledSchema | undefined
              if (input.schema !== undefined) {
                const result = compileSchema(input.schema)
                if (Result.isFailure(result)) return fail(`apex_agent(): ${result.failure}`)
                compiled = result.success
              }
              const retries = retriesOf(input.retries)
              // The call's own abort: the script stopped, the turn interrupted, the person stopping the session (context.cancel).
              const controller = new AbortController()
              effectSignal.addEventListener("abort", () => controller.abort(), { once: true })
              const watchCancel = context.cancel ? Effect.runFork(context.cancel.pipe(Effect.andThen(Effect.sync(() => controller.abort())))) : undefined
              let child: Child | undefined
              let admitted: Awaited<ReturnType<typeof admit>> | undefined
              let notice: string | undefined
              try {
                admitted = await admit(input, context, controller.signal)
                notice = admitted.notice
                const title = input.label?.trim() || (prompt.trim().split("\n", 1)[0] ?? "").slice(0, 60) || input.role!
                child = await createChild({
                  kind: "agent",
                  role: input.role!,
                  title,
                  caller: String(context.sessionID),
                  root: admitted.root,
                  model: admitted.model,
                  retries,
                  lease: admitted.lease,
                })
                admitted = undefined
                // A call aborted at any point from here on stops its child right away, also while this function is awaiting something.
                const made = child
                controller.signal.addEventListener("abort", () => void closeChild(made, "call aborted"), { once: true })
                const result = await turn(child, childPrompt(prompt, compiled !== undefined), { compiled, retries, signal: controller.signal, deadlineAt: Date.now() + settings.deadlineMs })
                const value = compiled ? result.value : (result.text ?? "")
                return {
                  output: {
                    result: value,
                    sessionID: child.id,
                    role: child.role,
                    model: child.model,
                    ...(notice ? { notice } : {}),
                  },
                }
              } catch (error) {
                if (child) await closeChild(child, error instanceof Error ? error.message.split("\n")[0]! : "failed")
                throw error
              } finally {
                admitted?.lease.release()
                if (child) await closeChild(child, "done")
                if (watchCancel) void Effect.runPromise(Fiber.interrupt(watchCancel))
              }
            },
            catch: toolError,
          }),
      } as never)
    })

    // --- Tool: apex_llm ----------------------------------------------------------------------------------------------------
    // One generation, no tools, no session: cheaper than a child when the job is "turn this text into that". The prompt is text
    // bound for a model like any other, so it goes through the redactor first; no engine means nothing is sent.
    const generateText = hostHas(ctx, "experimental.generate.text")
    if (settings.llm.enabled && !generateText) featureOff("swarm.fanout.llm", "this OpenCode has no ctx.experimental.generate.text (needs 2.6.0+)")
    if (settings.llm.enabled && generateText) {
      const llmCap = new HourlyCap({ maxPerHour: settings.llm.maxPerHour, label: "apex_llm" })
      const redact = deps.redact ?? ((text: string) => outboundRedact?.(text) ?? redactHandler?.({ text, mode: "strict" })?.redacted)
      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: "apex_llm",
          description:
            "One text generation with no tools and no session, on the fast tier unless `model` (provider/model#variant) says otherwise. " +
            "With `schema` the result is a value that matches it (the answer is checked and corrected once). The prompt is redacted before it is sent. Cheap: use it to classify, extract or rewrite text a script already has.",
          input: {
            type: "object",
            properties: {
              prompt: { type: "string", description: "The whole request: it has no other context" },
              schema: { type: "object", description: "JSON schema of the answer" },
              model: { type: "string", description: "provider/model#variant, instead of the fast tier" },
            },
            required: ["prompt"],
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: {
              result: { description: "The text, or the value that matches `schema`" },
              model: { type: "string" },
              notice: { type: "string", description: "Set when the model asked for was not used (its provider is out of quota)" },
            },
            required: ["result", "model"],
            additionalProperties: false,
          },
          execute: (rawInput: unknown, context: Tool.Context) =>
            Effect.tryPromise({
              try: async (signal) => {
                const input = (rawInput ?? {}) as { prompt?: string; schema?: unknown; model?: string }
                const asked = typeof input.prompt === "string" ? input.prompt : ""
                if (!asked.trim()) fail("apex_llm needs a non-empty prompt.")
                let compiled: CompiledSchema | undefined
                if (input.schema !== undefined) {
                  const result = compileSchema(input.schema)
                  if (Result.isFailure(result)) return fail(`apex_llm(): ${result.failure}`)
                  compiled = result.success
                }
                const chosen = chooseModel({ requested: input.model, roleModel: deps.fastModel?.() ?? null, catalog: deps.catalog(), blocks: deps.blocks(), who: "The generation" })
                if (!chosen.ok) return fail(chosen.message)
                const root = await resolveRootSessionID(ctx, String(context.sessionID))
                const taken = llmCap.take(root)
                if (!taken.ok) return fail(taken.message)
                let text = llmPrompt(asked, compiled)
                const generate = (prompt: string) => {
                  const safe = redact(prompt)
                  if (safe === undefined) return fail("No redaction engine is available, so nothing was sent to the model.")
                  return Effect.runPromise(
                    (ctx.experimental.generate.text({ prompt: safe, ...(chosen.model ? { model: modelRef(chosen.model) } : {}) } as never) as Effect.Effect<{ text: string }, unknown>),
                    { signal },
                  )
                }
                for (let attempt = 0; ; attempt++) {
                  const reply = await generate(text)
                  if (!compiled) return { output: { result: reply.text, model: chosen.model ? formatModel(chosen.model) : "default", ...(chosen.notice ? { notice: chosen.notice } : {}) } }
                  const parsed = extractJson(reply.text)
                  const checked = Result.isSuccess(parsed) ? checkAnswer(compiled, parsed.success) : parsed
                  if (Result.isSuccess(checked)) return { output: { result: checked.success, model: chosen.model ? formatModel(chosen.model) : "default", ...(chosen.notice ? { notice: chosen.notice } : {}) } }
                  if (attempt >= 1) return fail(`The answer did not match the schema after a correction:\n${checked.failure}`)
                  text = `${llmPrompt(asked, compiled)}\n\n${llmRetry(String(checked.failure))}`
                }
              },
              catch: toolError,
            }),
        } as never)
      })
    }

    // --- Tool: apex_worker -------------------------------------------------------------------------------------------------
    // A child that keeps its context across asks. It holds a concurrency slot only while an ask runs and counts once toward the
    // hourly cap, when it starts. It closes after `workers.idleMinutes` without an ask, after its caller's turn ended and did not
    // come back within that time, when its caller is stopped, and on unload.
    interface Worker {
      readonly child: Child
      asking: boolean
      /** The caller asked to stop the ask in flight: the worker stays open. */
      stopping?: boolean
      idleTimer?: ReturnType<typeof setTimeout>
      turnTimer?: ReturnType<typeof setTimeout>
    }
    const workers = new Map<string, Worker>()
    if (settings.workers.enabled) {
      const clearTimers = (worker: Worker) => {
        if (worker.idleTimer) clearTimeout(worker.idleTimer)
        if (worker.turnTimer) clearTimeout(worker.turnTimer)
        worker.idleTimer = worker.turnTimer = undefined
      }
      const idleClose = (worker: Worker, why: string) => {
        const handle = setTimeout(() => void closeChild(worker.child, why), settings.workers.idleMs)
        handle.unref?.()
        return handle
      }
      const touch = (worker: Worker) => {
        if (worker.idleTimer) clearTimeout(worker.idleTimer)
        worker.idleTimer = idleClose(worker, `idle for ${minutes(settings.workers.idleMs)} minutes`)
      }
      // The caller's turn: when it ends, the worker waits for it to come back; when it starts, the wait is over.
      yield* ctx.event.subscribe({ types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed"] } as never).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            const e = event as { type?: string; data?: { sessionID?: unknown } }
            const sessionID = e.data?.sessionID
            if (typeof sessionID !== "string") return
            for (const worker of workers.values()) {
              if (worker.child.caller !== sessionID || worker.asking) continue
              if (worker.turnTimer) clearTimeout(worker.turnTimer)
              worker.turnTimer = e.type === "session.execution.started" ? undefined : idleClose(worker, `its caller ended its turn and did not come back in ${minutes(settings.workers.idleMs)} minutes`)
            }
          }),
        ),
        Effect.forkScoped,
      )
      const ownWorker = (id: unknown, context: Tool.Context): Worker => {
        const worker = typeof id === "string" ? workers.get(id) : undefined
        if (!worker || worker.child.closed) return fail(`There is no open worker "${String(id)}" (it may have closed after ${minutes(settings.workers.idleMs)} idle minutes). Start another with action "start".`)
        if (worker.child.caller !== String(context.sessionID)) return fail(`Worker ${worker.child.id} belongs to another session.`)
        return worker
      }
      const answer = (worker: Worker, result: unknown, extra: Record<string, unknown> = {}) => ({
        output: { worker: worker.child.id, role: worker.child.role, model: worker.child.model, state: "open", ...(result !== undefined ? { result } : {}), ...extra },
      })
      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: "apex_worker",
          description:
            `A swarm subagent that keeps its context over several asks. action "start" {role (${roleList}), label?, model?, prompt?}: opens it (and asks \`prompt\` at once if given) and returns \`worker\`. ` +
            'action "ask" {worker, prompt, schema?, retries?}: one more question, same context; with `schema` the answer is validated like apex_agent. ' +
            `action "stop" {worker}: interrupts a running ask and keeps the worker. action "close" {worker}: ends it. A worker closes by itself after ${minutes(settings.workers.idleMs)} idle minutes. ` +
            "One ask at a time per worker; it counts once toward the hourly limit and takes a concurrency slot while it runs.",
          input: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["start", "ask", "stop", "close"] },
              worker: { type: "string", description: "The id start returned (ask, stop, close)" },
              role: { type: "string", enum: [...deps.roles], description: "start: the swarm subagent to open" },
              prompt: { type: "string", description: "start (optional) or ask: the request" },
              schema: { type: "object", description: "ask: JSON schema of the answer" },
              retries: { type: "integer", minimum: 0, maximum: 3 },
              label: { type: "string", description: "start: short title for the session" },
              model: { type: "string", description: "start: provider/model#variant, instead of the role's model" },
            },
            required: ["action"],
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: {
              worker: { type: "string" },
              role: { type: "string" },
              model: { type: "string" },
              state: { type: "string", description: "open or closed" },
              result: { description: "The answer, when a prompt was asked" },
              notice: { type: "string" },
            },
            required: ["worker", "role", "model", "state"],
            additionalProperties: false,
          },
          execute: (rawInput: unknown, context: Tool.Context) =>
            Effect.tryPromise({
              try: async (effectSignal) => {
                const input = (rawInput ?? {}) as { action?: string; worker?: string; role?: string; prompt?: string; schema?: unknown; retries?: number; label?: string; model?: string }
                const controller = new AbortController()
                effectSignal.addEventListener("abort", () => controller.abort(), { once: true })
                const watchCancel = context.cancel ? Effect.runFork(context.cancel.pipe(Effect.andThen(Effect.sync(() => controller.abort())))) : undefined
                try {
                  if (input.action === "close" || input.action === "stop") {
                    const worker = ownWorker(input.worker, context)
                    if (input.action === "close") {
                      await closeChild(worker.child, "closed by its caller")
                      return answer(worker, undefined, { state: "closed" })
                    }
                    if (worker.asking) worker.stopping = true
                    await stopRun(worker.child.id)
                    return answer(worker, undefined)
                  }
                  const ask = async (worker: Worker, text: string, schema: unknown, retriesInput: unknown) => {
                    if (worker.asking) return fail(`Worker ${worker.child.id} is still answering an earlier ask; wait for it.`)
                    let compiled: CompiledSchema | undefined
                    if (schema !== undefined) {
                      const result = compileSchema(schema)
                      if (Result.isFailure(result)) return fail(`apex_worker(): ${result.failure}`)
                      compiled = result.success
                    }
                    const slot = await limiter.acquire(worker.child.root, controller.signal, false)
                    if (!slot.ok) return fail(slot.message)
                    worker.asking = true
                    clearTimers(worker)
                    const stopOnAbort = () => void stopRun(worker.child.id)
                    controller.signal.addEventListener("abort", stopOnAbort, { once: true })
                    try {
                      const retries = retriesOf(retriesInput)
                      const result = await turn(worker.child, childPrompt(text, compiled !== undefined), { compiled, retries, signal: controller.signal, deadlineAt: Date.now() + settings.deadlineMs })
                      return compiled ? result.value : (result.text ?? "")
                    } catch (error) {
                      // A run that was stopped, ran out of time or failed leaves the session in an unknown state: end the worker.
                      const message = error instanceof Error ? error.message : ""
                      const kept = worker.stopping === true && !controller.signal.aborted && /interrupted/.test(message)
                      if (!kept && (controller.signal.aborted || /deadline|interrupted|The child failed/.test(message))) await closeChild(worker.child, message.split("\n")[0] || "ask failed")
                      throw error
                    } finally {
                      controller.signal.removeEventListener("abort", stopOnAbort)
                      worker.asking = false
                      worker.stopping = false
                      slot.lease.release()
                      if (!worker.child.closed) touch(worker)
                    }
                  }
                  if (input.action === "ask") {
                    const worker = ownWorker(input.worker, context)
                    if (typeof input.prompt !== "string" || !input.prompt.trim()) fail("apex_worker ask needs a non-empty prompt.")
                    return answer(worker, await ask(worker, input.prompt!, input.schema, input.retries))
                  }
                  if (input.action !== "start") return fail('apex_worker: action must be "start", "ask", "stop" or "close".')
                  // Own cap: idle workers cost little, but each one is a session.
                  const open = [...workers.values()].filter((w) => w.child.caller === String(context.sessionID)).length
                  if (open >= Math.max(settings.maxConcurrent, 1)) return fail(`This session already has ${open} open workers (swarm.fanout.maxConcurrent ${settings.maxConcurrent}). Close one first.`)
                  const admitted = await admit(input, context, controller.signal)
                  // The start counted toward the hourly cap; the slot is given back, an ask takes its own.
                  admitted.lease.release()
                  const child = await createChild({
                    kind: "worker",
                    role: input.role!,
                    title: input.label?.trim() || `worker ${input.role}`,
                    caller: String(context.sessionID),
                    root: admitted.root,
                    model: admitted.model,
                    retries: 1,
                    lease: { release: () => undefined },
                  })
                  const worker: Worker = { child, asking: false }
                  workers.set(child.id, worker)
                  child.dispose = () => {
                    clearTimers(worker)
                    workers.delete(child.id)
                  }
                  touch(worker)
                  const notice = admitted.notice ? { notice: admitted.notice } : {}
                  if (typeof input.prompt === "string" && input.prompt.trim()) return answer(worker, await ask(worker, input.prompt, undefined, undefined), notice)
                  return answer(worker, undefined, notice)
                } finally {
                  if (watchCancel) void Effect.runPromise(Fiber.interrupt(watchCancel))
                }
              },
              catch: toolError,
            }),
        } as never)
      })
    }

    // --- Stop what is left when the plugin unloads or a session is stopped -----------------------------------------------------
    // A session the person stops ends its turn as `interrupted`: its children stop with it, whatever their call was doing.
    yield* ctx.event.subscribe({ types: ["session.execution.interrupted", "session.deleted"] } as never).pipe(
      Stream.runForEach((event) =>
        Effect.promise(async () => {
          const sessionID = (event as { data?: { sessionID?: unknown } }).data?.sessionID
          if (typeof sessionID !== "string") return
          for (const child of [...children.values()]) if (child.caller === sessionID) await closeChild(child, `caller ${sessionID} was stopped`)
        }),
      ),
      Effect.forkScoped,
    )
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        limiter.drain()
        await Promise.all([...children.values()].map((child) => closeChild(child, "plugin unloaded")))
      }),
    )
  })
}
