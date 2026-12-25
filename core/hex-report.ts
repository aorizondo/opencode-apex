/** The figures of the Hex tuner as text for `/apex-hex status` (docs/HEX.md): counts and words, never sentences. */
import type { Pair } from "./hex-diff.js"
import { DAY_MS, type HexState } from "./hex-store.js"

/** Monday of the local week of a `YYYY-MM-DD` day, as `YYYY-MM-DD`. */
export function weekOf(day: string): string {
  const d = new Date(`${day}T12:00:00`)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

export function weekly(state: HexState): { week: string; words: number; wrong: number; clips: number; rate: number }[] {
  const weeks = new Map<string, { words: number; wrong: number; clips: number }>()
  for (const [day, x] of Object.entries(state.days)) {
    const w = weekOf(day)
    const t = weeks.get(w) ?? { words: 0, wrong: 0, clips: 0 }
    weeks.set(w, { words: t.words + x.words, wrong: t.wrong + x.wrong, clips: t.clips + x.clips })
  }
  return [...weeks].sort().map(([week, t]) => ({ week, ...t, rate: t.words > 0 ? t.wrong / t.words : 0 }))
}

export interface ReportInput {
  readonly state: HexState
  readonly now: number
  readonly pairs: readonly Pair[]
  readonly pending: number
  readonly vocabulary?: number
  readonly transcriber: string
  readonly mode: string
  readonly minFailures: number
}

export function report(input: ReportInput): string {
  const { state, now } = input
  const clips = Object.values(state.clips)
  const count = (s: string): number => clips.filter((c) => c.status === s).length
  const total = Object.values(state.days).reduce((sum, d) => sum + d.words, 0)
  const weeks = weekly(state).slice(-6)
  const rested = Object.entries(state.pauses).filter(([, until]) => until > now)
  const hour = state.usage.filter((u) => u.at > now - 3_600_000).reduce((s, u) => s + u.seconds, 0)
  const day = state.usage.filter((u) => u.at > now - DAY_MS).reduce((s, u) => s + u.seconds, 0)
  const learned = state.learned.filter((l) => !l.undoneAt)
  return [
    `[apex · hex] mode ${input.mode}${state.paused ? " · STOPPED (/apex-hex run)" : ""} · model ${input.transcriber || "none chosen"}${input.vocabulary !== undefined ? ` · ${input.vocabulary} terms in Hex` : ""}`,
    `Recordings: ${count("done")} compared, ${count("queued")} waiting, ${count("broken")} dropped as unreliable, ${count("skipped")} skipped · ${input.pending} proposal(s) waiting`,
    `Words dictated and compared: ${total} · audio sent: ${Math.round(hour / 60)} min this hour, ${Math.round(day / 60)} min today${rested.length ? ` · resting: ${rested.map(([m, u]) => `${m} until ${new Date(u).toISOString().slice(11, 16)}`).join(", ")}` : ""}`,
    ...(weeks.length > 0 ? [`Estimated error rate by week: ${weeks.map((w) => `${w.week.slice(5)} ${(w.rate * 100).toFixed(1)}% (${w.words} words)`).join(" · ")}`] : []),
    ...(input.pairs.length > 0 ? [`Most repeated failures (known terms): ${input.pairs.slice(0, 8).map((p) => `“${p.heard}” for ${p.term} ×${p.clips.length}${p.clips.length >= input.minFailures ? "" : " (not yet)"}`).join(", ")}`] : []),
    ...(learned.length > 0 ? [`Learned: ${learned.slice(-8).map((l) => `“${l.heard}” → ${l.term} (wrong words ${l.gain.before} → ${l.gain.after} on ${l.gain.clips} recordings${l.replaced ? `, replaced ${l.replaced}` : ""})`).join("; ")}`] : []),
    ...(state.last ? [`Last pass ${new Date(state.last.at).toISOString().slice(0, 16).replace("T", " ")}: ${state.last.text}`] : []),
  ].join("\n")
}
