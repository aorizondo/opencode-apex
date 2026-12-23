/**
 * `idleCompact.mode: "hold"`: prepare the compaction while the cache is still warm, apply it only if it is worth it.
 *
 * LIFE OF A SUMMARY (the states are in core/hold-summary.ts; `Held.state` is only held → applying → delivering):
 *   1. The session goes idle (`arm`). At 90 % of the cache life, if EVERYTHING checks out (root, idle, ≥ minTokens, nothing
 *      pending, cache really used, not OpenCode's own idle_compaction, under the daily cap, one per idle period) the memory
 *      dump runs (if learn is on) and a copy of the session writes the summary (`prepare`). It is HELD in memory: nothing
 *      in the session changes.
 *   2. The person comes back while the cache is warm → `activity` discards it. Nothing happened.
 *   3. The person comes back with the cache cold → the `prompt` hook (`onPrompt`) runs BEFORE their message is admitted and
 *      asks for a steered compaction; OpenCode handles a pending compaction before it promotes any prompt, so the message is
 *      processed after it (see docs/CONFIG.md "Idle compact" for the sources). The `compaction` hook (`provide`) gives
 *      OpenCode the held summary as `result`, which skips the model call.
 *   4. Any other compaction of the session while it is held (OpenCode's automatic one, `/compact`) is served the same way.
 *   5. `applyOn: "expiry"` (the fallback): nothing is done at the prompt; when the cache expires the summary is applied then.
 * Every doubt discards the summary (`discard`): OpenCode's own compaction still works without it.
 *
 * Pure of Effect and I/O: everything the world gives comes through `HoldDeps`, so the tests drive it with fakes.
 *
 * Run: bun test/idle-compact-hold.test.ts
 */

import {
  buildSummaryPrompt,
  checkCoverage,
  coverOf,
  describeSpent,
  holdCell,
  MIN_CACHE_MINUTES,
  modelKey,
  PREPARE_AT,
  previousCompactionOf,
  refundDaily,
  reserveDaily,
  resolveCacheLife,
  summaryProblem,
  totalSpent,
  type FlagState,
  type Held,
  type Msg,
  type Spent,
} from "./hold-summary.js"
import { idleMillis } from "./advisor-session.js"
import type { SummaryOutcome } from "./summary-fork.js"

export interface HoldSession {
  parentID?: unknown
  model?: unknown
  revert?: unknown
  time?: { idle?: unknown; busy?: unknown; archived?: unknown }
}

export interface HoldConfig {
  /** Context size below which nothing is prepared. */
  minTokens: number
  /** `idleCompact.cacheMinutes`: overrides the model's and the default cache life. */
  cacheMinutes?: number
  applyOn: "resume" | "expiry"
  /** Summaries prepared per UTC day in this process. */
  maxPerDay: number
}

export interface HoldDeps {
  config: HoldConfig
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  log(line: string): void
  /** `session.get`; null when the session is gone. Throws when it cannot be read. */
  getSession(sessionID: string): Promise<HoldSession | null>
  /** `session.context`. Throws when it cannot be read. */
  messages(sessionID: string): Promise<readonly Msg[]>
  /** Size of the current context (`contextTokensOf`). */
  tokensOf(messages: readonly Msg[]): number | undefined
  /** What the catalog says about the session's model: its `cache.ttl` and whether it compacts natively. Undefined: unknown. */
  modelInfo(model: unknown): Promise<{ cacheTtl?: string; native?: boolean } | undefined>
  /** OpenCode's own `idle_compaction` flag. */
  hostFlag(): Promise<FlagState>
  /** What is still pending (running child, job, shell, permission, form), or undefined when nothing is. Throws on doubt. */
  pending(sessionID: string): Promise<string | undefined>
  /** apex's own helper sessions (advisor, librarian, memory copies, tour). */
  isHelper(sessionID: string): Promise<boolean>
  /** Memory dump before the summary (learn on). `ms` is the longest it may take. Never blocks longer. */
  dump?(sessionID: string, ms: number): Promise<void>
  /** Longest the dump may take, ms (the learn config's `beforeCompact.timeoutMinutes`). */
  dumpMs?: number
  /** Runs the summary in a copy of the session. */
  summarize(sessionID: string, prompt: string, timeoutMs: number): Promise<SummaryOutcome>
  /** The redaction apex applies to any text it stores; undefined when there is no engine (then nothing is held). */
  redact(text: string): string | undefined
  /** `session.compact` with delivery "steer". */
  compact(sessionID: string): Promise<void>
  /** The learning dump already ran for this compaction: skip the one after it. */
  markPredumped?(sessionID: string): void
  /** Is a dump of apex going on in the session (its events are not the person's activity). */
  isDumping?(sessionID: string): boolean
  stat(key: string, n?: number): void
}

/** How long a delivered summary may wait for `session.compaction.ended` before it is let go. */
const APPLY_TIMEOUT_MS = 5 * 60_000
/** Margin left before the cache expires for the summary to be worth preparing at all. */
const SAFETY_MS = 60_000
const IDLE_TOLERANCE_MS = 1000
/** Waits between looks at a session just announced idle whose row still says busy. */
const SETTLE_MS = [500, 2_000, 10_000]
/** Longest the copy may take, whatever the cache life. */
const MAX_SUMMARY_MS = 4 * 60_000
const MIN_SUMMARY_MS = 30_000

export function createHoldCompactor(deps: HoldDeps) {
  const cell = holdCell()
  const timers = new Map<string, unknown[]>()
  /** Bumped by every `arm` and every real activity: an async step that finds it changed stops. */
  const generation = new Map<string, number>()
  let flagLogged = false

  const stale = (sessionID: string, gen: number) => generation.get(sessionID) !== gen
  const bump = (sessionID: string) => {
    const next = (generation.get(sessionID) ?? 0) + 1
    generation.set(sessionID, next)
    return next
  }
  const clearTimers = (sessionID: string) => {
    for (const handle of timers.get(sessionID) ?? []) deps.clearTimer(handle)
    timers.delete(sessionID)
  }
  const later = (sessionID: string, ms: number, fn: () => void) => {
    const list = timers.get(sessionID) ?? []
    list.push(deps.setTimer(fn, Math.max(0, ms)))
    timers.set(sessionID, list)
  }

  /** Discards the held summary (if any), says why and what it cost. Idempotent. */
  const discard = (sessionID: string, reason: string) => {
    const held = cell.held.get(sessionID)
    cell.applying.delete(sessionID)
    if (!held) return
    cell.held.delete(sessionID)
    deps.stat("discarded")
    deps.log(`${sessionID} held summary discarded: ${reason}; it cost ${describeSpent(held.spent)}; not used`)
  }

  /** Why a session cannot be compacted by apex right now, or undefined. Throws when unreadable (doubt). */
  const blocker = (info: HoldSession | null): string | undefined => {
    if (!info) return "session no longer exists"
    if (info.parentID != null) return "subagent"
    if (info.time?.archived != null) return "archived"
    if (info.revert != null) return "a revert is staged"
    return undefined
  }

  /**
   * Running: the last start is after the last end. `time.busy` is NOT cleared when a run ends (the projector keeps it, ≤ `idle`,
   * packages/core/src/session/projector.ts `terminalSummary`), so its mere presence says nothing.
   */
  const busy = (info: HoldSession): boolean => {
    const started = idleMillis(info.time?.busy)
    if (started === undefined) return false
    const ended = idleMillis(info.time?.idle)
    return ended === undefined || started > ended
  }

  const skip = (sessionID: string, why: string) => deps.log(`${sessionID} nothing prepared: ${why}`)

  /** Plans the preparation: when the cache expires and when the summary is due. */
  const plan = async (sessionID: string, gen: number, attempt = 0) => {
    try {
      const info = await deps.getSession(sessionID)
      if (stale(sessionID, gen)) return
      const why = blocker(info)
      if (why) return skip(sessionID, why)
      if (busy(info!)) {
        // The end of a run is announced before `time.idle` is written (seen live on 2.6.7: every arm found it busy), so
        // look again a little later. A run that really goes on arms again when it ends.
        const wait = SETTLE_MS[attempt]
        if (wait === undefined) return skip(sessionID, "session is busy")
        return later(sessionID, wait, () => void plan(sessionID, gen, attempt + 1))
      }
      if (await deps.isHelper(sessionID)) return skip(sessionID, "helper session")
      const idleAt = idleMillis(info!.time?.idle)
      if (idleAt === undefined) return skip(sessionID, "no idle time to count from")
      const model = await deps.modelInfo(info!.model)
      if (stale(sessionID, gen)) return
      const life = resolveCacheLife({ override: deps.config.cacheMinutes, modelTtl: model?.cacheTtl })
      if (life.ms < MIN_CACHE_MINUTES * 60_000)
        return skip(sessionID, `cache life of ${Math.round(life.ms / 60_000)} min (${life.source}) is under ${MIN_CACHE_MINUTES} min: too short to prepare in time`)
      const prepareAt = idleAt + life.ms * PREPARE_AT
      const now = deps.now()
      if (now > idleAt + life.ms - SAFETY_MS) return skip(sessionID, "the cache is already cold or about to be")
      later(sessionID, prepareAt - now, () => void prepare(sessionID, gen, idleAt, life.ms))
      deps.log(`${sessionID} armed: summary in ${Math.max(0, Math.round((prepareAt - now) / 1000))} s (cache life ${Math.round(life.ms / 60_000)} min, ${life.source})`)
    } catch (error) {
      deps.log(`${sessionID} not armed, doubt: ${String(error)}`)
    }
  }

  /** The checks right before spending anything. Returns the reason to stop, or the facts to go on with. */
  const gate = async (sessionID: string, idleAt: number) => {
    const info = await deps.getSession(sessionID)
    const why = blocker(info)
    if (why) return { stop: why }
    if (busy(info!)) return { stop: "session is busy" }
    const nowIdle = idleMillis(info!.time?.idle)
    if (nowIdle === undefined || nowIdle > idleAt + IDLE_TOLERANCE_MS) return { stop: "there was activity" }
    const flag = await deps.hostFlag()
    if (flag === "on") return { stop: "OpenCode's own idle_compaction flag is on (apex prepares nothing, so the work is not done twice)" }
    if (flag === "unknown") {
      if (!flagLogged) {
        flagLogged = true
        deps.log("cannot tell whether OpenCode's own idle_compaction flag is on (config unreadable): apex prepares nothing until it can")
      }
      return { stop: "cannot tell whether OpenCode's idle_compaction flag is on" }
    }
    const messages = await deps.messages(sessionID)
    const tokens = deps.tokensOf(messages)
    if (tokens === undefined) return { stop: "context not counted" }
    if (tokens < deps.config.minTokens) return { stop: `context of ${tokens} tokens (< ${deps.config.minTokens})` }
    const last = [...messages].reverse().find((message) => message.type === "assistant" && message.tokens)
    const cache = (last?.tokens as { cache?: { read?: unknown; write?: unknown } } | undefined)?.cache
    const cached = (typeof cache?.read === "number" ? cache.read : 0) + (typeof cache?.write === "number" ? cache.write : 0)
    if (cached <= 0) return { stop: "the last response used no prompt cache" }
    // A session with no model of its own runs on the default one: then the model of its last response is the one.
    const answered = modelKey(last?.model)
    const key = modelKey(info!.model) ?? answered
    if (key === undefined || answered !== key) return { stop: "the session changed model after its last response (nothing cached for the new one yet)" }
    const model = await deps.modelInfo(info!.model)
    if (model?.native) return { stop: "native compaction model" }
    const open = await deps.pending(sessionID)
    if (open) return { stop: `pending: ${open}` }
    return { info: info!, messages, tokens, key }
  }

  /** The preparation. At most one per idle period and per process. */
  const prepare = async (sessionID: string, gen: number, idleAt: number, lifeMs: number) => {
    timers.delete(sessionID)
    if (stale(sessionID, gen)) return
    if (cell.held.has(sessionID) || cell.preparing.has(sessionID)) return skip(sessionID, "another instance holds or prepares one")
    if (cell.periodDone.has(sessionID)) return skip(sessionID, "already prepared in this idle period")
    // The day's cap is taken here, with no await in between, and given back if nothing is asked of the model after all.
    if (!reserveDaily(deps.now(), deps.config.maxPerDay)) return skip(sessionID, `daily cap of ${deps.config.maxPerDay} summaries reached`)
    let asked = false
    cell.preparing.add(sessionID)
    try {
      let first
      try {
        first = await gate(sessionID, idleAt)
      } catch (error) {
        return skip(sessionID, `doubt: ${String(error)}`)
      }
      if ("stop" in first) return skip(sessionID, first.stop!)
      cell.periodDone.add(sessionID)
      let expireAt = idleAt + lifeMs
      let snapshot = first
      // Memory first (learn on): what matters is saved before the summary, never for longer than `dumpMs`, nor into the safety margin.
      if (deps.dump) {
        const room = expireAt - SAFETY_MS - deps.now() - MIN_SUMMARY_MS
        const ms = Math.min(deps.dumpMs ?? 3 * 60_000, room)
        if (ms >= 5000) {
          await deps.dump(sessionID, ms).catch((error) => deps.log(`${sessionID} dump failed: ${String(error)}`))
          if (stale(sessionID, gen)) return skip(sessionID, "there was activity during the dump")
          // The dump may have run a turn in the session (the cache was used again): count from its end.
          let after
          try {
            const info = await deps.getSession(sessionID)
            const idleNow = idleMillis(info?.time?.idle)
            if (idleNow !== undefined && idleNow > idleAt) {
              expireAt = idleNow + lifeMs
              after = await gate(sessionID, idleNow)
            } else after = await gate(sessionID, idleAt)
          } catch (error) {
            return skip(sessionID, `doubt after the dump: ${String(error)}`)
          }
          if ("stop" in after) return skip(sessionID, after.stop!)
          snapshot = after
        }
      }
      const covers = coverOf(snapshot.messages)
      if (!covers) return skip(sessionID, "history has a message without id or a compaction in flight")
      const left = expireAt - SAFETY_MS - deps.now()
      if (left < MIN_SUMMARY_MS) return skip(sessionID, "no time left before the cache expires")
      const { update, legacy } = previousCompactionOf(snapshot.messages)
      asked = true
      deps.stat("prepared")
      deps.log(`${sessionID} preparing a summary: ${snapshot.tokens} tokens of context, cache expires in ${Math.round((expireAt - deps.now()) / 1000)} s`)
      const outcome = await deps.summarize(sessionID, buildSummaryPrompt(update, legacy), Math.min(MAX_SUMMARY_MS, left))
      const spent: Spent = outcome.spent ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      deps.stat("summaryTokens", totalSpent(spent))
      const drop = (reason: string): void => {
        deps.stat("discarded")
        deps.log(`${sessionID} summary discarded before holding: ${reason}; it cost ${describeSpent(spent)}; not used`)
      }
      if (!outcome.ok) return drop(outcome.reason)
      if (stale(sessionID, gen)) return drop("there was activity while it was written")
      const problem = summaryProblem(outcome.text, snapshot.tokens)
      if (problem) return drop(problem)
      // Still the same history, still idle: only now is it worth holding.
      let now
      try {
        const info = await deps.getSession(sessionID)
        if (blocker(info) || busy(info!)) return drop("the session changed while it was written")
        now = await deps.messages(sessionID)
      } catch (error) {
        return drop(`doubt: ${String(error)}`)
      }
      const still = checkCoverage(covers, now)
      if (!still.ok || still.tail > 0) return drop(still.ok ? "messages arrived while it was written" : still.reason)
      const text = deps.redact(outcome.text)
      if (text === undefined) return drop("no redaction engine for the text apex stores")
      const held: Held = {
        sessionID,
        text,
        covers,
        model: snapshot.key,
        contextTokens: snapshot.tokens,
        preparedAt: deps.now(),
        idleAt: Math.max(idleAt, expireAt - lifeMs),
        lifeMs,
        spent,
        state: "held",
      }
      cell.held.set(sessionID, held)
      deps.log(`${sessionID} summary held (${text.length} chars, covers ${covers.count} messages up to ${covers.lastID}); it cost ${describeSpent(spent)}`)
      if (deps.config.applyOn === "expiry")
        later(sessionID, held.idleAt + lifeMs - deps.now(), () => void apply(sessionID, "expiry").catch((error) => deps.log(`${sessionID} apply error: ${String(error)}`)))
    } catch (error) {
      deps.log(`${sessionID} preparation error: ${String(error)}`)
    } finally {
      cell.preparing.delete(sessionID)
      if (!asked) refundDaily()
    }
  }

  /** Is the cache of the held summary's session cold now? */
  const isCold = (held: Held) => deps.now() >= held.idleAt + held.lifeMs

  /** Checks the held summary against the session as it is now. Returns the coverage or discards. */
  const validate = async (held: Held, why: string) => {
    let info: HoldSession | null
    let messages: readonly Msg[]
    try {
      info = await deps.getSession(held.sessionID)
      messages = await deps.messages(held.sessionID)
    } catch (error) {
      discard(held.sessionID, `${why}: doubt, could not read the session (${String(error)})`)
      return undefined
    }
    const blocked = blocker(info)
    if (blocked) return void discard(held.sessionID, `${why}: ${blocked}`)
    // Only a model the session names can be compared; one that follows the default is checked through the history (below).
    const named = modelKey(info!.model)
    if (named !== undefined && named !== held.model) return void discard(held.sessionID, `${why}: the session's model changed`)
    const coverage = checkCoverage(held.covers, messages)
    if (!coverage.ok) return void discard(held.sessionID, `${why}: ${coverage.reason}`)
    return coverage
  }

  /** Applies the held summary: asks for the (steered) compaction; the compaction hook delivers the text. */
  const apply = async (sessionID: string, why: "resume" | "expiry") => {
    const held = cell.held.get(sessionID)
    if (!held || held.state !== "held" || cell.applying.has(sessionID)) return
    cell.applying.set(sessionID, deps.now())
    const coverage = await validate(held, why === "resume" ? "cold resume" : "cache expired")
    if (!coverage) return
    held.state = "applying"
    deps.log(`${sessionID} applying the held summary (${why === "resume" ? "the person came back with a cold cache" : "the cache expired"})`)
    try {
      await deps.compact(sessionID)
    } catch (error) {
      return discard(sessionID, `could not request the compaction (${String(error)})`)
    }
    // Memory was saved before the summary: skip the dump that follows a compaction.
    deps.markPredumped?.(sessionID)
    if (why === "expiry") deps.stat("fallback")
    // Not a lock for ever: if the compaction never reports, let it go.
    later(sessionID, APPLY_TIMEOUT_MS, () => {
      if (cell.applying.has(sessionID) && cell.held.get(sessionID)?.state !== "held") discard(sessionID, "the compaction did not report back in 5 min")
    })
  }

  return {
    /** The session went idle: plan the preparation (once per idle period). */
    arm(sessionID: string) {
      clearTimers(sessionID)
      const gen = bump(sessionID)
      if (cell.held.has(sessionID)) return deps.log(`${sessionID} already holds a summary`)
      if (cell.periodDone.has(sessionID)) return deps.log(`${sessionID} skipped: already prepared in this idle period`)
      void plan(sessionID, gen)
    },
    /** Activity of the person (or of anything that is not apex's own work). Warm: the held summary is thrown away. */
    activity(sessionID: string) {
      if (deps.isDumping?.(sessionID)) return
      // The compaction apex itself asked for, and the person's message that triggered it, are not a reason to throw it away.
      if (cell.applying.has(sessionID)) return
      bump(sessionID)
      clearTimers(sessionID)
      cell.periodDone.delete(sessionID)
      const held = cell.held.get(sessionID)
      if (held) discard(sessionID, isCold(held) ? "the person came back, but the summary could not be applied first" : "the person came back while the cache was still warm")
    },
    /** Session deleted or archived. */
    drop(sessionID: string, reason: string) {
      bump(sessionID)
      clearTimers(sessionID)
      cell.periodDone.delete(sessionID)
      discard(sessionID, reason)
    },
    /** `prompt` hook: runs before the message is admitted. Cold cache + held summary → compaction first. Never throws. */
    async onPrompt(sessionID: string) {
      try {
        const held = cell.held.get(sessionID)
        if (!held || held.state !== "held" || deps.config.applyOn !== "resume") return
        if (!isCold(held)) return
        await apply(sessionID, "resume")
      } catch (error) {
        deps.log(`${sessionID} resume error, left as it was: ${String(error)}`)
      }
    },
    /**
     * `compaction` hook: the summary to hand OpenCode, or undefined (OpenCode summarizes as usual). Serves every compaction of a
     * held session: the one apex asked for, OpenCode's automatic one, `/compact`. Never throws.
     */
    async provide(sessionID: string): Promise<{ summary: string; keepID?: string } | undefined> {
      try {
        const held = cell.held.get(sessionID)
        if (!held || held.state === "delivering") return undefined
        const coverage = await validate(held, "compaction")
        if (!coverage) return undefined
        held.state = "delivering"
        cell.applying.set(sessionID, cell.applying.get(sessionID) ?? deps.now())
        deps.log(`${sessionID} handing the held summary to the compaction${coverage.keepID ? ` (${coverage.tail} later message(s) stay verbatim from ${coverage.keepID})` : ""}`)
        return { summary: held.text, ...(coverage.keepID ? { keepID: coverage.keepID } : {}) }
      } catch (error) {
        deps.log(`${sessionID} could not provide the held summary: ${String(error)}`)
        return undefined
      }
    },
    /** `session.compaction.ended`. */
    compactionEnded(sessionID: string) {
      clearTimers(sessionID)
      const held = cell.held.get(sessionID)
      cell.applying.delete(sessionID)
      // The context is new: the next idle period may prepare again.
      cell.periodDone.delete(sessionID)
      if (!held) return
      if (held.state === "delivering") {
        cell.held.delete(sessionID)
        deps.stat("used")
        deps.log(`${sessionID} held summary USED; it had cost ${describeSpent(held.spent)}`)
        return
      }
      discard(sessionID, "another compaction ran first (OpenCode summarized by itself)")
    },
    /** `session.compaction.failed`. */
    compactionFailed(sessionID: string) {
      if (cell.held.has(sessionID)) discard(sessionID, "the compaction failed")
    },
    /** Timers go; the held summary stays in the process-wide cell (a plugin reload keeps it). */
    dispose() {
      for (const handles of timers.values()) for (const handle of handles) deps.clearTimer(handle)
      timers.clear()
    },
    pending: () => [...timers.values()].reduce((sum, list) => sum + list.length, 0),
    heldOf: (sessionID: string) => cell.held.get(sessionID),
  }
}
