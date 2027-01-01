/**
 * Replay of unattended learning (`advisor.learn.autoApply: "wiki"`) over proposals that were really made: what would have been
 * written with nobody looking, with the code that runs (core/learn-auto.ts `decideAuto`, the scanner, the judge).
 *
 * Usage:
 *   bun scripts/learn-replay.ts <proposals.json> <wiki dir> <opencode.db> --out <dir>
 *       [--level wiki|quoted] [--judge-cmd "<shell command>"] [--judge-model <name>] [--max-calls 120]
 *
 *   - proposals.json: the learn store's file. wiki dir: the memory (entities/, log/, orders.json). opencode.db: the sessions the
 *     proposals came from. All three are only read.
 *   - --judge-cmd: gets the judge's (redacted) request on stdin and prints the answer, as plain text or as the JSON of
 *     `claude -p --output-format json` (then its tokens are counted). Without it nothing that needs the judge is written.
 *   - --max-calls: judge calls in all, over every run with the same --out (`judge-cache.json` keeps the count and the answers,
 *     so a second run only pays for what changed).
 *
 * Writes `summary.md` (numbers), `review.md` (each write, for the person's yes or no, in Spanish) and `outcomes.json` into --out.
 * They hold the person's words, redacted: keep --out outside any repository.
 *
 * How it goes back in time:
 *   - Items go in the order they were made. The memory each one meets is a copy that only holds the log entries older than it, the
 *     entity lines whose proposal had been saved by then, and what the replay itself has written. Entity lines with no date
 *     are left out (the summary counts them). Standing orders by their creation date, whatever their project.
 *   - The conversation of an item is its session up to the item, through core/activity.ts as the live pass does. The cursor of the
 *     pass was not kept: the last part of the conversation is tried first, then all of it.
 *   - The daily caps and "the same item already waits" run on what the replay decided; the person's real answers clear the queue.
 *   - Not reproduced: the librarian. These items were written with the instructions of their day. An item counts as never proposed
 *     when its session had too little activity for a pass by then (from its start: the cursor is not known, so this is the least),
 *     or when its evidence was the person's line then and is now an `[event]` line, which the librarian may not take as his.
 */

import { Database } from "bun:sqlite"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

// The memory code looks up OpenCode's state folder (moved memories, locks): give it an empty one, never the live one.
const scratch = mkdtempSync(join(tmpdir(), "apex-replay-"))
process.env.XDG_STATE_HOME = join(scratch, "state")
// A key of its own for the redaction engine: not the person's, and nothing it hides is meant to be read again.
process.env.APEX_REDACT_KEY = `base64:${randomBytes(32).toString("base64")}`
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }))

const { activityItems, countAfter } = await import("../core/activity.js")
const { APEX_DELIVERED_META, isAutomationMessage } = await import("../core/apex-prompts.js")
const { decideAuto, evidenceContext, JUDGE_CALLS_PER_DAY } = await import("../core/learn-auto.js")
const { evidenceSource, foldTarget } = await import("../core/learn-proposals.js")
const { scanProposal } = await import("../core/learn-scan.js")
const { appendLog, logHasTitle } = await import("../core/wiki.js")
const { readOrders } = await import("../core/memory-orders.js")
const { searchRecall } = await import("../core/wiki-recall.js")
const { compileRedactConfig } = await import("../redact.js")
const { apexConfigSchema } = await import("../core/config.js")
import type { AutoDecision } from "../core/learn-auto.js"
import type { JudgeModel } from "../core/learn-judge.js"
import type { StoredProposal } from "../core/learn-store.js"

/** The newest part of the conversation a pass carries (`advisor.feed.maxChars` and its neighbours), generous. */
const WINDOW_CHARS = 16_000

// --- Arguments ---------------------------------------------------------------------------------------------------------------

const argv = process.argv.slice(2)
const option = (name: string): string | undefined => {
  const at = argv.indexOf(name)
  return at < 0 ? undefined : argv.splice(at, 2)[1]
}
const out = option("--out")
const level = option("--level") ?? "wiki"
const judgeCmd = option("--judge-cmd")
const judgeName = option("--judge-model") ?? "judge-cmd"
const maxCalls = Number(option("--max-calls") ?? 120)
const [proposalsFile, wikiDir, database] = argv
if (!proposalsFile || !wikiDir || !database || !out || !Number.isFinite(maxCalls) || (level !== "wiki" && level !== "quoted")) {
  console.error("usage: bun scripts/learn-replay.ts <proposals.json> <wiki dir> <opencode.db> --out <dir> [--level wiki|quoted] [--judge-cmd <command>] [--judge-model <name>] [--max-calls 120]")
  process.exit(2)
}
mkdirSync(out, { recursive: true, mode: 0o700 })

const defaults = apexConfigSchema.parse({})
const engine = compileRedactConfig({ ...defaults.redact, mode: "strict" } as never).engine
const redact = (text: string): string => engine.redactText(text, "outbound")

// --- The memory as it was ----------------------------------------------------------------------------------------------------

const proposals = (JSON.parse(readFileSync(resolve(proposalsFile), "utf8")) as StoredProposal[]).map((item, index) => ({ item, index })).sort((a, b) => a.item.createdAt - b.item.createdAt || a.index - b.index).map(({ item }) => item)
const byId = new Map(proposals.map((item) => [item.id, item]))
const entityKey = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim()
const byBullet = new Map(proposals.filter((item) => item.status === "applied").map((item) => [entityKey(`${item.title}: ${item.body}`), item]))

interface Past {
  readonly at: number
  readonly file: string
  readonly text: string
}

/** Log entries with the time they were written. One that came from a proposal is as old as the proposal's approval. */
function pastLog(dir: string): Past[] {
  const found: Past[] = []
  for (const name of existsSync(join(dir, "log")) ? readdirSync(join(dir, "log")).filter((file) => file.endsWith(".md")).sort() : []) {
    for (const block of readFileSync(join(dir, "log", name), "utf8").split(/^(?=## )/m)) {
      const head = /^## (\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))? · /.exec(block)
      if (!head) continue
      const own = byId.get(/^Source: .*?(prop_\w+)/m.exec(block)?.[1] ?? "")
      // A date without an hour counts from the end of that day.
      const at = own ? own.updatedAt : new Date(+head[1]!, +head[2]! - 1, +head[3]!, head[4] ? +head[4] : 23, head[5] ? +head[5] : 59, 59).getTime()
      found.push({ at, file: `log/${name}`, text: block })
    }
  }
  return found
}

let undated = 0
/** Entity lines whose proposal is known, with the time it was saved. */
function pastEntities(dir: string): Past[] {
  const found: Past[] = []
  for (const name of existsSync(join(dir, "entities")) ? readdirSync(join(dir, "entities")).filter((file) => file.endsWith(".md") && !file.startsWith("_")).sort() : []) {
    let section = "facts"
    for (const line of readFileSync(join(dir, "entities", name), "utf8").split("\n")) {
      section = /^## (\S+)/.exec(line)?.[1] ?? section
      if (!line.startsWith("- ")) continue
      const source = byBullet.get(entityKey(line.slice(2).replace(/ ⟨src:[^⟩]*⟩$/, "")))
      if (source) found.push({ at: source.updatedAt, file: `entities/${name}`, text: `## ${section}\n${line}\n` })
      else undated++
    }
  }
  return found
}

const wiki = join(scratch, "wiki")
mkdirSync(join(wiki, "log"), { recursive: true })
mkdirSync(join(wiki, "entities"), { recursive: true })
const past = [...pastLog(resolve(wikiDir)), ...pastEntities(resolve(wikiDir))].sort((a, b) => a.at - b.at)
const orders = readOrders(resolve(wikiDir))
let pastAt = 0
/** Brings the copy up to `now`. */
function advance(now: number): void {
  for (; pastAt < past.length && past[pastAt]!.at < now; pastAt++) {
    const entry = past[pastAt]!
    const path = join(wiki, entry.file)
    writeFileSync(path, `${existsSync(path) ? readFileSync(path, "utf8") : `# ${basename(entry.file, ".md")}\n\n`}${entry.text}`)
  }
}

// --- The conversations -------------------------------------------------------------------------------------------------------

const db = new Database(resolve(database), { readonly: true })
const query = db.query("select id, type, time_created, data from session_message where session_id = ? order by seq")
// Newer databases keep what the agent wrote (texts and tool calls) apart from the message.
const hasParts = db.query("select 1 from sqlite_master where type = 'table' and name = 'session_part'").get() !== null
const partsOf = hasParts ? db.query("select message_id, data from session_part where session_id = ? order by message_id, ordinal") : undefined
interface Turn {
  readonly id: string
  readonly at: number
  readonly lines: readonly string[]
  /** The same message with every user message labelled as the person's, as before `ownWords`. */
  readonly plain: readonly string[]
}
const sessions = new Map<string, Turn[]>()
function conversation(rootID: string): Turn[] {
  const known = sessions.get(rootID)
  if (known) return known
  const parts = new Map<string, unknown[]>()
  for (const row of (partsOf?.all(rootID) ?? []) as { message_id: string; data: string }[]) parts.set(row.message_id, [...(parts.get(row.message_id) ?? []), JSON.parse(row.data)])
  const messages = (query.all(rootID) as { id: string; type: string; time_created: number; data: string }[]).map((row) => {
    const content = parts.get(row.id)
    return { ...(JSON.parse(row.data) as { metadata?: unknown }), ...(content ? { content } : {}), id: row.id, type: row.type, at: row.time_created }
  })
  const times = new Map(messages.map((message) => [message.id, message.at]))
  const isEvent = (message: { readonly metadata?: unknown }) => (message.metadata as Record<string, unknown> | undefined)?.[APEX_DELIVERED_META] !== undefined || isAutomationMessage(message)
  const plain = new Map(activityItems(messages, redact, isEvent).map((item) => [item.id, item.lines]))
  const made = activityItems(messages, redact, isEvent, { ownWords: true }).map((item) => ({ ...item, at: times.get(item.id) ?? 0, plain: plain.get(item.id) ?? [] }))
  sessions.set(rootID, made)
  return made
}
function deltaOf(item: StoredProposal): string {
  const lines = conversation(item.rootID).filter((entry) => entry.at < item.createdAt).flatMap((entry) => entry.lines)
  let from = lines.length
  for (let size = 0; from > 0 && size < WINDOW_CHARS; from--) size += lines[from - 1]!.length + 1
  const recent = lines.slice(from).join("\n")
  return evidenceSource(recent, item.evidence) === undefined ? lines.join("\n") : recent
}

/** Why the librarian would not have offered this item, or undefined when it would. */
function neverProposed(item: StoredProposal, delta: string): string | undefined {
  const before = conversation(item.rootID).filter((entry) => entry.at < item.createdAt)
  const counts = countAfter(before, undefined)
  const { minUserTurns, minToolCalls } = defaults.advisor.learn
  if (before.length > 0 && counts.userTurns < minUserTurns && counts.toolCalls < minToolCalls) return "too few turns for a pass"
  if (evidenceSource(delta, item.evidence) !== "event") return undefined
  return evidenceSource(before.flatMap((entry) => entry.plain).join("\n"), item.evidence) === "user" ? "its evidence is no longer the person's line" : undefined
}

// --- The judge ---------------------------------------------------------------------------------------------------------------

interface Cache {
  calls: number
  input: number
  output: number
  answers: Record<string, { ref: string; text: string }>
}
const cacheFile = join(out, "judge-cache.json")
const cache: Cache = existsSync(cacheFile) ? (JSON.parse(readFileSync(cacheFile, "utf8")) as Cache) : { calls: 0, input: 0, output: 0, answers: {} }
let callsNow = 0
let reused = 0

const REF = /"ref":"([0-9a-f]{8})","kind":"…"/
const runCommand = (command: string, input: string, signal: AbortSignal): Promise<string> =>
  new Promise((done, fail) => {
    const child = spawn("sh", ["-c", command], { stdio: ["pipe", "pipe", "pipe"], cwd: scratch, signal })
    let text = ""
    let errors = ""
    child.stdout.on("data", (chunk) => (text += String(chunk)))
    child.stderr.on("data", (chunk) => (errors += String(chunk)))
    child.on("error", fail)
    child.on("close", (code) => (code === 0 ? done(text) : fail(new Error(`judge command exited with ${code}: ${errors.slice(0, 200)}`))))
    child.stdin.end(input)
  })

const judge: JudgeModel | undefined = judgeCmd
  ? async (prompt, signal) => {
      const ref = REF.exec(prompt)?.[1] ?? ""
      const key = createHash("sha256").update(prompt.replaceAll(ref, "REF")).digest("hex")
      const before = cache.answers[key]
      if (before) {
        reused++
        return { text: before.text.replaceAll(before.ref, ref), model: judgeName }
      }
      if (cache.calls >= maxCalls) throw new Error("replay: no judge calls left (--max-calls)")
      cache.calls++
      callsNow++
      let text = ""
      try {
        text = await runCommand(judgeCmd, prompt, signal)
      } finally {
        writeFileSync(cacheFile, JSON.stringify(cache))
      }
      try {
        const reply = JSON.parse(text) as { result?: unknown; usage?: Record<string, number> }
        if (typeof reply.result === "string") {
          text = reply.result
          cache.input += (reply.usage?.input_tokens ?? 0) + (reply.usage?.cache_creation_input_tokens ?? 0) + (reply.usage?.cache_read_input_tokens ?? 0)
          cache.output += reply.usage?.output_tokens ?? 0
        }
      } catch {
        // Plain text: the answer itself.
      }
      cache.answers[key] = { ref, text }
      writeFileSync(cacheFile, JSON.stringify(cache))
      return { text, model: judgeName }
    }
  : undefined

// --- The replay --------------------------------------------------------------------------------------------------------------

interface Outcome {
  readonly item: StoredProposal
  readonly decision: AutoDecision
  readonly line: string
  readonly never?: string
}
const day = (at: number): string => new Date(at).toLocaleDateString("sv")
const isEntity = (target: string | undefined): boolean => {
  const name = /^(?:entities\/)?([^/\\]+?)(?:\.md)?$/.exec(target?.trim() ?? "")?.[1]
  return name !== undefined && name.toLowerCase() !== "log"
}

const outcomes: Outcome[] = []
/** Judge calls taken per local day, as core/learn-store.ts `takeJudgeCall` counts them live. */
const judgeCalls = new Map<string, number>()
for (const item of proposals) {
  const now = item.createdAt
  advance(now)
  writeFileSync(join(wiki, "orders.json"), JSON.stringify(orders.filter((order) => order.createdAt < now)))
  const scan = scanProposal({ title: item.title, body: item.body, evidence: item.evidence }, redact)
  const delta = deltaOf(item)
  const never = neverProposed(item, delta)
  if (never) {
    outcomes.push({ item, decision: { action: "stage", reason: never }, line: "", never })
    continue
  }
  const decision: AutoDecision = scan.reject
    ? { action: "stage", reason: `scanner rejected: ${scan.reject}` }
    : item.staged?.note?.startsWith("kept as a lesson")
      ? { action: "stage", reason: "skill kept as a lesson" }
      : await decideAuto(
          { type: item.type, title: item.title, body: item.body, evidence: item.evidence, flags: scan.flags, hasEntity: isEntity(item.staged?.target) },
          {
            level,
            delta,
            redactActive: true,
            wikiApply: true,
            takeJudgeCall: () => {
              const date = day(now)
              const taken = judgeCalls.get(date) ?? 0
              if (taken >= JUDGE_CALLS_PER_DAY) return false
              judgeCalls.set(date, taken + 1)
              return true
            },
            titleInLog: (title, monthsBack) => logHasTitle(wiki, title, new Date(now), monthsBack),
            // Still waiting then: the replay left it for the person, and his real answer came later.
            waiting: (title, type) =>
              foldTarget(
                outcomes.filter((entry) => entry.decision.action === "stage" && !entry.never && entry.item.updatedAt > now).map((entry) => ({ ...entry.item, status: "staged" as const })),
                title,
                type,
              ) !== undefined,
            known: (text, limit) => searchRecall(wiki, text, { now, limit }),
            orders: () => readOrders(wiki).map((order) => `${order.topic}: ${order.instruction}`),
            ...(judge ? { judge } : {}),
            redact,
            now: () => now,
          },
        )
  if (decision.action === "write") appendLog(wiki, `${item.title}\n${item.body}\nEvidence: ${item.evidence}`, new Date(now), `${decision.source} · ${item.id}`)
  const around = evidenceContext(delta, item.evidence, decision.action === "write" ? decision.source : "agent")
  outcomes.push({ item, decision, line: around.find((text) => evidenceSource(text, item.evidence) !== undefined) ?? "" })
}

// --- The reports -------------------------------------------------------------------------------------------------------------

const writes = outcomes.filter((entry) => entry.decision.action === "write")
const days = [...new Set(outcomes.map((entry) => day(entry.item.createdAt)))].sort()
const perDay = days.map((date) => writes.filter((entry) => day(entry.item.createdAt) === date).length)
const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const half = sorted.length >> 1
  return sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2
}
const count = (labels: readonly string[]): string[] => {
  const totals = new Map<string, number>()
  for (const label of labels) totals.set(label, (totals.get(label) ?? 0) + 1)
  return [...totals].sort((a, b) => b[1] - a[1]).map(([label, total]) => `| ${label} | ${total} |`)
}
const voucher = (entry: Outcome): string => (entry.decision.action === "write" ? entry.decision.source : "")
/** The reason without what is particular to one item, so equal causes add up. */
const cause = ({ decision, never }: Outcome): string => {
  if (never) return `never proposed: ${never}`
  if (decision.action === "write") return `write (${decision.source}${decision.judge ? ", judged" : ""})`
  if (decision.judge) return `judge: ${decision.judge.verdict} (${decision.judge.kind ?? decision.judge.reason.slice(0, 60)})`
  return decision.action === "discard" ? `discard: ${decision.note}` : `wait: ${decision.reason.split(/: | \(/)[0]}${decision.reason.startsWith("sensitive topic") ? `: ${decision.reason.split(": ")[1]}` : ""}`
}

writeFileSync(
  join(out, "summary.md"),
  [
    "# Learn replay",
    "",
    `${outcomes.length} proposals, ${days.length} days with proposals (${days[0]} to ${days.at(-1)}).`,
    level === "wiki" ? `Level wiki. Every write needs the judge's yes; ${JUDGE_CALLS_PER_DAY} judge calls a day. What only the agent vouches for waits.` : "Level quoted. No judge.",
    "",
    "| | |",
    "|---|---|",
    `| Writes | ${writes.length} |`,
    `| Waiting for the person | ${outcomes.filter((entry) => entry.decision.action === "stage" && !entry.never).length} |`,
    `| Discarded as duplicates | ${outcomes.filter((entry) => entry.decision.action === "discard").length} |`,
    `| Never proposed | ${outcomes.filter((entry) => entry.never).length} |`,
    `| By the person's words | ${writes.filter((entry) => voucher(entry) === "user").length} |`,
    `| By an agent line, judged | ${writes.filter((entry) => voucher(entry) === "agent").length} |`,
    `| Writes a day, median | ${median(perDay)} |`,
    `| Writes a day, most | ${Math.max(0, ...perDay)} |`,
    `| Judge calls in this run | ${callsNow} (and ${reused} answers reused) |`,
    `| Judge calls in all runs | ${cache.calls} |`,
    `| Judge tokens in all runs | ${cache.input} in, ${cache.output} out |`,
    `| Entity lines without a date, left out | ${undated} |`,
    `| Proposals whose session has no messages left | ${proposals.filter((item) => conversation(item.rootID).length === 0).length} |`,
    "",
    "## Writes a day",
    "",
    "| Day | Proposals | Writes |",
    "|---|---|---|",
    ...days.map((date, index) => `| ${date} | ${outcomes.filter((entry) => day(entry.item.createdAt) === date).length} | ${perDay[index]} |`),
    "",
    "## Outcomes",
    "",
    "| Outcome | Proposals |",
    "|---|---|",
    ...count(outcomes.map(cause)),
    "",
  ].join("\n"),
)

const quoteBlock = (text: string): string => redact(text).split("\n").map((line) => `> ${line}`).join("\n")
writeFileSync(
  join(out, "review.md"),
  [
    "# Lo que apex habría guardado solo",
    "",
    `Son ${writes.length} notas de ${outcomes.length} propuestas reales. Marca en cada una **sí** si la querrías en la memoria sin que te pregunten, o **no** si no. Con los «no», di si es falsa, inútil, repetida o algo que debía preguntarte.`,
    "",
    ...writes.flatMap(({ item, decision, line }, index) => [
      `## ${index + 1}. ${redact(item.title)}`,
      "",
      `${new Date(item.createdAt).toLocaleString("es")} · \`${item.id}\` · entonces la ${item.status === "applied" ? "guardaste o se guardó" : item.status === "rejected" ? "rechazaste" : "dejaste sin decidir"}`,
      "",
      "Lo que se guardaría:",
      "",
      quoteBlock(item.body),
      "",
      decision.action === "write" && decision.source === "user" ? "Se apoya en palabras tuyas:" : "Se apoya en lo que dijo el agente:",
      "",
      quoteBlock(item.evidence),
      "",
      ...(line ? ["Línea de la conversación:", "", quoteBlock(line), ""] : []),
      ...(decision.judge ? [`El juez la aceptó por esto (en inglés): ${redact(decision.judge.reason)}`, ""] : []),
      "- [ ] sí",
      "- [ ] no, porque:",
      "",
    ]),
  ].join("\n"),
)

writeFileSync(join(out, "outcomes.json"), JSON.stringify(outcomes.map(({ item, decision }) => ({ id: item.id, type: item.type, title: redact(item.title), was: item.status, ...decision })), null, 1))
console.log(readFileSync(join(out, "summary.md"), "utf8"))