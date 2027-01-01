/**
 * What the risk classes in report mode would have asked (core/risk-classes.ts), for `/apex-risk`. One JSONL file per
 * class under `<state>/apex/risk/`, capped like the permission record (core/permission-record.ts).
 *
 * A row holds the time, the class, the agent, the action and a static label of what was seen. Never a command, a path, an
 * address, an input or a session: names that do not look like names are written as OTHER_ACTION.
 *
 * Writes go through a promise chain the permission path does not wait for; a failed one is swallowed.
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { appendRecordLine, OTHER_ACTION, type RecordWriter } from "./permission-record.js"
import { REPORT_CLASSES, RISK_CLASSES, type RiskClassId } from "./risk-mark.js"
import { stateDirectory } from "./server-endpoint.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/risk-text.js"

const say = personSay(EN, ES)

export interface RiskRow {
  readonly at: number
  readonly id: RiskClassId
  readonly agent: string
  readonly action: string
  readonly rule: string
  /** An enforced class already asked for this call. */
  readonly asked: boolean
}

export interface RiskSeen {
  readonly id: RiskClassId
  readonly agent?: string
  readonly action: string
  readonly rule: string
  readonly asked: boolean
}

const NAME = /^[\w.:-]{1,100}$/
const name = (value: string | undefined): string => (value && NAME.test(value) ? value : OTHER_ACTION)

export function riskFile(id: RiskClassId, base: string = stateDirectory()): string {
  return join(base, "apex", "risk", `${id}.jsonl`)
}

let chain: Promise<void> = Promise.resolve()

/** Queues one row. Returns at once and never throws. */
export function recordRisk(seen: RiskSeen, options: { base?: string; writer?: RecordWriter; now?: number } = {}): void {
  const row: RiskRow = { at: options.now ?? Date.now(), id: seen.id, agent: name(seen.agent), action: name(seen.action), rule: seen.rule, asked: seen.asked }
  chain = chain.then(() => (options.writer ?? appendRecordLine)(riskFile(row.id, options.base), JSON.stringify(row))).catch(() => {})
}

/** Resolves when the queued rows are written (tests). */
export function riskWritten(): Promise<void> {
  return chain
}

export async function readRisk(id: RiskClassId, base?: string): Promise<RiskRow[]> {
  let text: string
  try {
    text = await readFile(riskFile(id, base), "utf8")
  } catch {
    return []
  }
  return text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line) as Partial<RiskRow>
      if (typeof row.at !== "number" || typeof row.rule !== "string") return []
      return [{ at: row.at, id, agent: name(row.agent), action: name(row.action), rule: row.rule, asked: row.asked === true }]
    } catch {
      return []
    }
  })
}

/** Most rules listed per class in the summary. */
const TOP_RULES = 8

/** `/apex-risk [class]`: how often each class would have asked and for what. */
export async function riskReport(argument: string, modes: Readonly<Record<RiskClassId, string>>, base?: string): Promise<string> {
  const wanted = argument.trim()
  if (wanted && !(RISK_CLASSES as readonly string[]).includes(wanted)) return say("unknown", { name: wanted, list: RISK_CLASSES.join(", ") })
  const lines = [say("head"), say("modes", { list: RISK_CLASSES.map((id) => `${id}=${modes[id]}`).join(", ") })]
  for (const id of wanted ? [wanted as RiskClassId] : REPORT_CLASSES) {
    const rows = await readRisk(id, base)
    const first = rows.reduce((low, row) => Math.min(low, row.at), Number.POSITIVE_INFINITY)
    lines.push("", rows.length === 0 ? say("none", { id }) : say("count", { id, n: rows.length, asked: rows.filter((row) => row.asked).length, since: new Date(first).toISOString().slice(0, 10) }))
    const counts = new Map<string, number>()
    for (const row of rows) {
      const key = `${row.rule} · ${row.agent}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    for (const [key, n] of top.slice(0, TOP_RULES)) lines.push(`  ${n} × ${key}`)
    if (top.length > TOP_RULES) lines.push(`  ${say("more", { n: top.length - TOP_RULES })}`)
  }
  lines.push("", say("how"))
  return lines.join("\n")
}
