/**
 * Judge pre-labels for recall deliveries (WORKBENCH D9 / open question 3, W14). A cheap model marks which candidate
 * memory entries a delivery should have carried; the person's labels (memory.label) override it.
 *
 * Input pack, JSONL, one delivery per line (built locally from the recall ledger and the wiki; the query and the
 * entry text are needed here and are not in the ledger):
 *   {"deliveryAt": 1765000000000, "sessionID": "ses_…", "query": "…", "candidates": [{"id": "…", "text": "…"}]}
 *
 * Output labels, JSONL, the memory.label shape plus the source (read by scripts/recall-eval.ts through the cases file):
 *   {"deliveryAt": 1765000000000, "sessionID": "ses_…", "id": "…", "relevant": true, "source": "judge", "model": "…", "at": 1765…}
 *
 * DRY RUN IS THE DEFAULT: it reads the pack, skips what the person already labelled (--person), and prints how many
 * candidates and characters would be sent. It sends nothing and writes nothing. Sending needs both `--send-remote`
 * and `--model`, and `--out` for the labels. Memory text leaves the machine only then.
 *
 * Judge transport: not wired yet (open part, see the W14 report). With `--send-remote` and no judge the run stops
 * with exit 3 before any request.
 *
 * Usage: bun scripts/recall-label.ts <pack.jsonl> [--person labels.jsonl] [--out labels.jsonl] [--send-remote --model <id>]
 */

import { existsSync, readFileSync } from "node:fs"

export interface Candidate {
  readonly id: string
  readonly text: string
}

export interface Delivery {
  readonly deliveryAt: number
  readonly sessionID: string
  readonly query: string
  readonly candidates: readonly Candidate[]
}

export interface Label {
  readonly deliveryAt: number
  readonly sessionID: string
  readonly id: string
  readonly relevant: boolean
  readonly source: "judge" | "person"
  readonly model?: string
  readonly at: number
}

/** A judge: prompt in, model text out. Injected; the CLI wires none yet. */
export type Judge = (prompt: string, model: string) => Promise<string>

const key = (d: { deliveryAt: number; sessionID: string }, id: string): string => `${d.sessionID}|${d.deliveryAt}|${id}`

/** Prompt for one delivery. Asks for JSON only: {"relevant": ["id", …]}. */
export function buildPrompt(delivery: Delivery): string {
  const lines = delivery.candidates.map((c) => `- id ${c.id}: ${c.text}`)
  return [
    "You judge which memory entries help with a request.",
    "Reply with JSON only: {\"relevant\": [\"<id>\", …]} listing the ids that would help. Use [] when none would.",
    "",
    `Request: ${delivery.query}`,
    "Candidate entries:",
    ...lines,
  ].join("\n")
}

/** Ids the judge marked relevant, limited to the candidates. Null when the reply is not that JSON. */
export function parseVerdict(text: string, candidateIds: readonly string[]): Set<string> | null {
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(match[0])
  } catch {
    return null
  }
  const relevant = (parsed as { relevant?: unknown }).relevant
  if (!Array.isArray(relevant) || !relevant.every((v) => typeof v === "string")) return null
  const known = new Set(candidateIds)
  return new Set((relevant as string[]).filter((id) => known.has(id)))
}

export function parseDeliveries(text: string): Delivery[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      let raw: Record<string, unknown>
      try {
        raw = JSON.parse(line) as Record<string, unknown>
      } catch {
        throw new Error(`pack line ${i + 1}: not JSON`)
      }
      const candidates = Array.isArray(raw.candidates) ? (raw.candidates as Candidate[]) : undefined
      if (typeof raw.deliveryAt !== "number" || typeof raw.sessionID !== "string" || typeof raw.query !== "string" || !candidates) {
        throw new Error(`pack line ${i + 1}: wrong shape`)
      }
      return { deliveryAt: raw.deliveryAt, sessionID: raw.sessionID, query: raw.query, candidates }
    })
}

/** The person's labels, by key: the judge never overrides them. */
export function personKeys(text: string): Set<string> {
  const keys = new Set<string>()
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    const raw = JSON.parse(line) as Partial<Label>
    if (raw.source === "person" && typeof raw.sessionID === "string" && typeof raw.deliveryAt === "number" && typeof raw.id === "string") {
      keys.add(key({ deliveryAt: raw.deliveryAt, sessionID: raw.sessionID }, raw.id))
    }
  }
  return keys
}

/** Deliveries with the candidates the person has not labelled yet. */
export function pending(deliveries: readonly Delivery[], person: ReadonlySet<string>): Delivery[] {
  return deliveries
    .map((d) => ({ ...d, candidates: d.candidates.filter((c) => !person.has(key(d, c.id))) }))
    .filter((d) => d.candidates.length > 0)
}

/** Labels for every pending delivery, through the judge. Unparseable replies leave the delivery unlabelled. */
export async function labelPack(deliveries: readonly Delivery[], judge: Judge, model: string, now: () => number = Date.now): Promise<{ labels: Label[]; unparsed: number }> {
  const labels: Label[] = []
  let unparsed = 0
  for (const delivery of deliveries) {
    const ids = delivery.candidates.map((c) => c.id)
    const verdict = parseVerdict(await judge(buildPrompt(delivery), model), ids)
    if (!verdict) {
      unparsed++
      continue
    }
    for (const id of ids) {
      labels.push({ deliveryAt: delivery.deliveryAt, sessionID: delivery.sessionID, id, relevant: verdict.has(id), source: "judge", model, at: now() })
    }
  }
  return { labels, unparsed }
}

function main(): void {
  const args = process.argv.slice(2)
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  const file = args.find((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1]!.startsWith("--")))
  if (!file) {
    console.error("usage: bun scripts/recall-label.ts <pack.jsonl> [--person labels.jsonl] [--out labels.jsonl] [--send-remote --model <id>]")
    process.exit(2)
  }
  const deliveries = parseDeliveries(readFileSync(file, "utf8"))
  const personFile = flag("--person")
  const person = personFile && existsSync(personFile) ? personKeys(readFileSync(personFile, "utf8")) : new Set<string>()
  const todo = pending(deliveries, person)
  const candidates = todo.reduce((n, d) => n + d.candidates.length, 0)
  const chars = todo.reduce((n, d) => n + buildPrompt(d).length, 0)

  if (!args.includes("--send-remote")) {
    console.log(`dry run: ${todo.length} deliveries, ${candidates} candidates to label (${person.size} person labels skipped)`)
    console.log(`would send ${chars} characters of query and memory text to a remote model. Nothing sent, nothing written.`)
    console.log("to label: --send-remote --model <id> --out <labels.jsonl>")
    return
  }
  const model = flag("--model")
  const out = flag("--out")
  if (!model || !out) {
    console.error("--send-remote needs --model and --out")
    process.exit(2)
  }
  console.error("no judge transport is wired in this build: nothing was sent")
  process.exit(3)
}

if (import.meta.main) main()
