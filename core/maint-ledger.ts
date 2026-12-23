/**
 * Maintenance ledger (WORKBENCH.md §2, "Recording"). One JSON line per decision in
 * `<dir>/maint/ledger-YYYY-MM.jsonl` (UTC month). Append-only: lines are never rewritten.
 * `dir` is a parameter: the watcher passes the apex state directory.
 *
 * `result`: "ok" (executed), "shadow" (simulated, mode shadow), "pending" (waiting for the person),
 * "gated" (unattended, shadow gate closed), or "error: <message>". The stuck rules count "ok" and "shadow" rows
 * with `wouldAct` as done.
 * Review rows (`maint.review`): mode "review", `reviewOf` = the shadow row's `at`, `signal`/`rung`/`target` copied from
 * that row, `result` = the verdict ("true-positive" or "false-positive"). A detection is identified by
 * sessionID + at + signal + rung + target (`detectionKey`, stuck-rules.ts). The latest review of a detection counts.
 * Reviews written before this key (sessionID + at) are read the same way: they carry the copied fields.
 * A review may judge an action the watcher took (mode "unattended"), not only a shadow row (gate "open"); `by: "auto"`
 * marks the verdicts the watcher wrote itself.
 * Gate rows (mode "gate", signal "gate"): `result` "closed" when the open gate closed itself, "open" when the person
 * reopened it (`maint.gate`).
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { GATE_MODE, GATE_SIGNAL, RUNG_ACTION, SIGNALS, type Detection } from "./stuck-rules.js"

export const LEDGER_SUBDIR = "maint"
/** Keeps one line well under the 2 KB append size used by the other ledgers. */
export const LINE_MAX_BYTES = 2048

export interface MaintEntry {
  at: number
  sessionID: string
  rootID: string
  agent: string
  signal: string
  rung: number
  action: string
  mode: string
  wouldAct: boolean
  result: string
  target?: string
  /** Review rows only: the `at` of the row they judge (a shadow row, or an action the watcher took). */
  reviewOf?: number
  /** Review rows only: "auto" when the watcher judged it (the person stopped, reverted or wrote in the session right after). */
  by?: "auto"
}

/** `YYYY-MM` in UTC. */
export function ledgerMonth(at: number): string {
  return new Date(at).toISOString().slice(0, 7)
}

/** Ledger file for the month of `at`: `<dir>/maint/ledger-YYYY-MM.jsonl`. */
export function ledgerPath(dir: string, at: number): string {
  return join(dir, LEDGER_SUBDIR, `ledger-${ledgerMonth(at)}.jsonl`)
}

/** Throws on a malformed entry. Never writes a partial line. */
export function validateEntry(entry: MaintEntry): void {
  const bad = (why: string): never => {
    throw new TypeError(`maint ledger: ${why}`)
  }
  if (!Number.isFinite(entry.at)) bad("at must be a finite number")
  if (!entry.sessionID) bad("sessionID is required")
  // Gate rows (the open gate closed itself, or the person reopened it) belong to no signal.
  if (entry.mode === GATE_MODE ? entry.signal !== GATE_SIGNAL : !(SIGNALS as readonly string[]).includes(entry.signal)) bad(`unknown signal ${entry.signal}`)
  if (!Number.isInteger(entry.rung) || entry.rung < 1 || entry.rung > 6) bad("rung must be 1..6")
  if (typeof entry.wouldAct !== "boolean") bad("wouldAct must be a boolean")
  if (!entry.result) bad("result is required")
}

/** Appends one entry. Throws on an invalid entry or an oversized line. */
export function appendEntry(dir: string, entry: MaintEntry): void {
  validateEntry(entry)
  const line = `${JSON.stringify(entry)}\n`
  if (Buffer.byteLength(line, "utf8") > LINE_MAX_BYTES) throw new RangeError("maint ledger: line over 2 KB")
  mkdirSync(join(dir, LEDGER_SUBDIR), { recursive: true })
  appendFileSync(ledgerPath(dir, entry.at), line, "utf8")
}

/** Reads every month, oldest file first, in file order. Unreadable or truncated lines are skipped. */
export function readEntries(dir: string): MaintEntry[] {
  let files: string[]
  try {
    files = readdirSync(join(dir, LEDGER_SUBDIR))
      .filter((f) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(f))
      .sort()
  } catch {
    return []
  }
  const out: MaintEntry[] = []
  for (const file of files) {
    let text: string
    try {
      text = readFileSync(join(dir, LEDGER_SUBDIR, file), "utf8")
    } catch {
      continue
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as MaintEntry
        validateEntry(entry)
        out.push(entry)
      } catch {
        // A truncated or foreign line is skipped; the rest still counts.
      }
    }
  }
  return out
}

/** The ledger row for a detection. `mode` is the configured mode; `result` says what happened. */
export function entryOf(d: Detection, mode: string, result: string, at: number): MaintEntry {
  return {
    at,
    sessionID: d.sessionID,
    rootID: d.rootID,
    agent: d.agent,
    signal: d.signal,
    rung: d.rung,
    action: RUNG_ACTION[d.rung],
    mode,
    wouldAct: d.wouldAct,
    result,
    ...(d.target !== undefined ? { target: d.target } : {}),
  }
}
