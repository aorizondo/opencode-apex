/**
 * State of the scheduled learn passes. Daily review pass (2.4.16, `advisor.learn.daily`): one run per local day, one run at
 * a time across OpenCode processes (a lock inside the state file that expires), catching up once after the machine was off.
 * Nightly pass (2.5.4, `librarian.nightly`): a persisted last run, so a cron time missed while the machine was off runs
 * once at the next tick, never twice. Pure of OpenCode: the file path and the clock are injected.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "./registry.js"
import { writeAtomic } from "./learn-store.js"
import { cronMatches, type CronSpec } from "./cron.js"

/** A run that starts later than this after its planned time is a catch-up (the ticks run every 1 to 10 minutes). */
export const CATCH_UP_GRACE_MS = 20 * 60_000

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

/** The planned time a daily run at `now` stands for: today at `hour`, or yesterday's while today's has not come. */
export function dailyPlannedAt(now: number, hour: number): number {
  const at = new Date(now)
  at.setHours(hour, 0, 0, 0)
  if (at.getTime() > now) at.setDate(at.getDate() - 1)
  return at.getTime()
}

/** Is a daily run now a catch-up (its planned time passed more than CATCH_UP_GRACE_MS ago)? */
export function dailyCatchUp(now: number, hour: number): boolean {
  return now - dailyPlannedAt(now, hour) > CATCH_UP_GRACE_MS
}

// ---------------------------------------------------------------------------
// Nightly pass (2.5.4): persisted last run and catch-up
// ---------------------------------------------------------------------------

export interface NightlyState {
  /** Epoch ms of the last run, or of the first tick that saw no state (a baseline: nothing before it is "missed"). */
  lastRunAt?: number
  lastResult?: string
}

export const nightlyFile = (learnDir: string): string => join(learnDir, "nightly.json")

export function readNightly(file: string): NightlyState {
  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as NightlyState
      if (raw && typeof raw === "object") return raw
    }
  } catch {
    // unreadable: as if never run
  }
  return {}
}

/** The latest minute at or before `now` that the cron matches (local time), looking back at most `maxDays`. */
export function previousCronTime(spec: CronSpec, now: number, maxDays = 366): number | undefined {
  const minuteStart = Math.floor(now / 60_000) * 60_000
  const day = new Date(minuteStart)
  for (let back = 0; back <= maxDays; back++) {
    const date = new Date(day.getFullYear(), day.getMonth(), day.getDate() - back)
    // The day must match on its own (hour and minute aside): test it at the first hour and minute of the spec.
    const probe = new Date(date.getFullYear(), date.getMonth(), date.getDate(), Math.min(...spec.hour), Math.min(...spec.minute))
    if (!cronMatches(spec, probe)) continue
    const hours = [...spec.hour].sort((a, b) => b - a)
    const minutes = [...spec.minute].sort((a, b) => b - a)
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute).getTime()
        if (at <= minuteStart && cronMatches(spec, new Date(at))) return at
      }
    }
  }
  return undefined
}

export type NightlyClaim = { readonly run: false } | { readonly run: true; readonly catchUp: boolean; readonly plannedAt: number }

/**
 * Should the nightly pass run now? Due when the latest cron time is later than the last run. The claim is written before
 * the run, under a file lock: one run per window across processes, and a window missed while the machine was off runs
 * once, at the next tick, however many windows were missed. With no state yet, only the cron minute itself runs; any
 * other tick writes a baseline instead, so turning the pass on never fires a catch-up for a time before it existed.
 */
export function claimNightly(file: string, spec: CronSpec, now: number): NightlyClaim {
  return withFileLock(file, () => {
    const state = readNightly(file)
    const planned = previousCronTime(spec, now)
    if (planned === undefined) return { run: false }
    const onTime = Math.floor(planned / 60_000) === Math.floor(now / 60_000)
    if (state.lastRunAt === undefined && !onTime) {
      writeAtomic(file, `${JSON.stringify({ lastRunAt: now, lastResult: "baseline" }, null, 2)}\n`)
      return { run: false }
    }
    if (state.lastRunAt !== undefined && state.lastRunAt >= planned) return { run: false }
    writeAtomic(file, `${JSON.stringify({ lastRunAt: now, lastResult: "started" }, null, 2)}\n`)
    return { run: true, catchUp: now - planned > CATCH_UP_GRACE_MS, plannedAt: planned }
  })
}

/** Records the result of a nightly run (the claim already moved `lastRunAt`). */
export function finishNightly(file: string, result: string): void {
  withFileLock(file, () => {
    const state = readNightly(file)
    writeAtomic(file, `${JSON.stringify({ ...state, lastResult: result.slice(0, 300) }, null, 2)}\n`)
  })
}

/** `YYYY-MM-DD HH:MM` local, for the catch-up log line. */
export function localStamp(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${dayKey(at)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
