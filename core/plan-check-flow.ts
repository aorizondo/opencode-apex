/**
 * Step checks at the end of a turn (plan.checks, 2.4.12): when a root session's run ends, run the checks that are due
 * (core/plan-checks.ts), record each result on its step and tell the model about a failure. No model is involved in
 * running or judging a check.
 *
 * Rules kept here: one run per root at a time; a run waits for the session to be really idle first (the end of a run is
 * announced slightly before `time.idle` is written) and is aborted the moment the session runs again; a failing check
 * is not rerun until its files change or the step is marked done again (core/plan-checks.ts, checkDue).
 */
import { idleMillis } from "./advisor-session.js"
import { sendNote } from "./notes.js"
import { MAX_WAKES, applyCheckResult, checkLine, dueSteps, runCheck, wakesModel } from "./plan-checks.js"
import type { PlanEnv } from "./plan-env.js"
import { commitPlan, processState, readPlan } from "./plan-store.js"
import { patchStep, type PlanState, type StepCheck } from "./plan-tree.js"
import { Effect } from "effect"

const dirtyMap = (): Map<string, Set<number>> => (processState().checkDirty ??= new Map())
const checkingMap = () => (processState().checking ??= new Map())

/** An edit touched these steps' files: their checks are due at the end of the turn. */
export function markDirty(rootID: string, ids: readonly number[]): void {
  if (ids.length === 0) return
  const set = dirtyMap().get(rootID) ?? new Set<number>()
  for (const id of ids) set.add(id)
  dirtyMap().set(rootID, set)
}

/** Takes (and clears) the dirty steps of a root. */
export function takeDirty(rootID: string): Set<number> {
  const set = dirtyMap().get(rootID) ?? new Set<number>()
  dirtyMap().delete(rootID)
  return set
}

/** The session runs again: a check in flight for this root stops, and one is queued for the end of that run. */
export function sessionRunning(rootID: string): void {
  const flight = checkingMap().get(rootID)
  if (!flight) return
  flight.again = true
  flight.abort.abort()
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createCheckFlow(env: PlanEnv) {
  const { ctx, config, redactText } = env
  const timeoutMs = Math.min(600, Math.max(5, config.checkTimeoutSec ?? 120)) * 1000

  /** `time.busy` is never cleared when a run ends: running means the last start is after the last end. */
  const sessionBusy = async (sid: string): Promise<{ busy: boolean; child: boolean } | undefined> => {
    try {
      const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as {
        parentID?: string
        time?: { busy?: unknown; idle?: unknown }
      }
      const started = idleMillis(info.time?.busy)
      const ended = idleMillis(info.time?.idle)
      return { child: Boolean(info.parentID), busy: started !== undefined && (ended === undefined || started > ended) }
    } catch {
      return undefined
    }
  }

  /** The end of a run is announced before `time.idle` is written: look again for a few seconds before giving up. */
  const waitIdle = async (sid: string, signal: AbortSignal): Promise<boolean> => {
    for (let i = 0; i < 16; i++) {
      if (signal.aborted) return false
      const state = await sessionBusy(sid)
      if (!state || state.child) return false
      if (!state.busy) return true
      await sleep(250)
    }
    return false
  }

  /** Writes the result on its step. Returns what it did, or undefined when the step or its check is no longer the same. */
  const record = (rootID: string, id: number, command: string, result: StepCheck): ReturnType<typeof applyCheckResult> | undefined => {
    let applied: ReturnType<typeof applyCheckResult> | undefined
    commitPlan(rootID, (plan) => {
      const step = plan?.steps.find((s) => s.id === id)
      // The check changed while it ran: the result proves something else.
      if (!plan || !step || step.check !== command) return plan
      applied = applyCheckResult(step, result)
      const { checked, reopen } = applied
      let next: PlanState = patchStep(plan, id, { checked, ...(reopen ? { status: "in-progress" as const } : {}) })
      if (reopen && !next.active) {
        const { closedAt: _closedAt, ...open } = next
        next = { ...open, active: true }
      }
      return next
    })
    return applied
  }

  const runOnce = async (rootID: string, flight: { abort: AbortController; again: boolean }): Promise<void> => {
    const signal = flight.abort.signal
    if (!(await waitIdle(rootID, signal))) return
    const plan = readPlan(rootID)
    if (!plan) return
    const dirty = takeDirty(rootID)
    const due = dueSteps(plan, dirty)
    if (due.length === 0) return
    const failed: string[] = []
    // Told at the next turn, without waking the model.
    const quiet: string[] = []
    for (const id of due) {
      if (signal.aborted) {
        // Not run: its files stay marked, so the next end of turn runs it.
        markDirty(rootID, [id])
        continue
      }
      const step = readPlan(rootID)?.steps.find((s) => s.id === id)
      if (!step?.check || !step.checkBy) continue
      // Between two checks the session may have started again (the event can be missed): ask the server.
      const state = await sessionBusy(rootID)
      if (!state || state.busy || signal.aborted) {
        markDirty(rootID, [id])
        continue
      }
      const command = step.check
      const result = await runCheck({ ctx, command, by: step.checkBy, timeoutMs, signal, redact: redactText })
      if (signal.aborted && result.state === "not-run") {
        markDirty(rootID, [id])
        continue
      }
      const applied = record(rootID, id, command, result)
      if (!applied || result.state === "pass") continue
      if (wakesModel(applied)) failed.push(checkLine(id, result))
      else if ((applied.checked.fails ?? 0) > MAX_WAKES && applied.reopen)
        quiet.push(`${checkLine(id, result)}\nIt failed ${applied.checked.fails} times in a row; the step is open again. Tell the person what blocks it before trying more.`)
      else quiet.push(checkLine(id, result))
    }
    if (failed.length > 0) {
      // The step is open again; this wakes the model once with the end of the output. Not rerun until something changes.
      await sendNote(ctx, rootID, {
        kind: "plan",
        text: `[apex · plan] ${failed.join("\n")}\nThe step is open again. Fix it and mark it done; apex reruns the check when its files change or it is marked done.`,
        mode: "idle",
      })
    }
    if (quiet.length > 0) {
      void sendNote(ctx, rootID, { kind: "plan-check", text: `[apex · plan] ${quiet.join("\n")}`, mode: "next-turn" }).catch(() => undefined)
    }
  }

  return {
    /** A root's run ended: run what is due. Never throws; a second call while one runs queues one more pass. */
    turnEnded(rootID: string): void {
      const flights = checkingMap()
      const current = flights.get(rootID)
      if (current) {
        current.again = true
        return
      }
      const flight = { abort: new AbortController(), again: false }
      flights.set(rootID, flight)
      void (async () => {
        try {
          // `again` is set by a new run starting (which also aborted this one) or by another end of turn meanwhile.
          for (let pass = 0; pass < 3; pass++) {
            flight.again = false
            await runOnce(rootID, flight)
            if (!flight.again) break
            flight.abort = new AbortController()
            if (pass === 2) break
          }
        } catch (error) {
          console.error(`[apex.plan] checks failed, ignored: ${String(error)}`)
        } finally {
          flights.delete(rootID)
        }
      })()
    },
  }
}
