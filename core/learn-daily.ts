/**
 * State of the daily review pass (2.4.16, `advisor.learn.daily`): one run per local day, one run at a time across OpenCode
 * processes (a lock inside the state file that expires), catching up once after the machine was off.
 * Pure of OpenCode: the file path and the clock are injected.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "./registry.js"
import { writeAtomic } from "./learn-store.js"

export interface DailyState {
  /** Local day (`YYYY-MM-DD`) of the last completed run. */
  lastRunDay?: string
  /** Epoch ms until which another process holds the pass. */
  runningUntil?: number
  lastResult?: string
}

/** A run that dies without finishing frees the pass after this long. */
export const DAILY_LOCK_MS = 30 * 60_000

export const dailyFile = (learnDir: string): string => join(learnDir, "daily.json")

export function dayKey(now: number): string {
  const d = new Date(now)
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function readDaily(file: string): DailyState {
  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as DailyState
      if (raw && typeof raw === "object") return raw
    }
  } catch {
    // unreadable: as if never run (a corrupt file would otherwise stop the pass forever)
  }
  return {}
}

/**
 * Due when the last planned time (today at `hour`, or yesterday's while that has not come) passed with no run since that day.
 * A machine that was off then catches up as soon as it is on, whatever the hour; off for days, it runs once, not once per day.
 */
export function dailyDue(state: DailyState, now: number, hour: number): boolean {
  const at = new Date(now)
  if (at.getHours() >= hour) return state.lastRunDay !== dayKey(now)
  // Before today's hour: only to make up for a day that was missed, never on a first install.
  if (state.lastRunDay === undefined) return false
  at.setDate(at.getDate() - 1)
  return state.lastRunDay < dayKey(at.getTime())
}

/** Takes the pass for `lockMs` if nobody holds it. False: another run is in progress. */
export function acquireDaily(file: string, now: number, lockMs: number = DAILY_LOCK_MS): boolean {
  return withFileLock(file, () => {
    const state = readDaily(file)
    if ((state.runningUntil ?? 0) > now) return false
    writeAtomic(file, `${JSON.stringify({ ...state, runningUntil: now + lockMs }, null, 2)}\n`)
    return true
  })
}

/** Frees the pass without marking the day: nothing could be sent (the librarian was busy or not available), so a later tick tries again. */
export function releaseDaily(file: string): void {
  withFileLock(file, () => {
    const { runningUntil: _held, ...state } = readDaily(file)
    writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`)
  })
}

/** Ends the run: today counts as done (also after a failure, so a broken pass is not retried every tick) and the lock is freed. */
export function finishDaily(file: string, now: number, result: string): void {
  withFileLock(file, () => {
    writeAtomic(file, `${JSON.stringify({ lastRunDay: dayKey(now), lastResult: result.slice(0, 300) }, null, 2)}\n`)
  })
}
