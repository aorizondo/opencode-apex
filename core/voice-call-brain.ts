/**
 * The call's brain at work (2.4.26): a hidden session with no project (agent `apex-call`, no tools) that reads what the
 * person said and answers with what to say and what to do (core/voice/brain.ts). Here apex carries the actions out, over
 * the server's own HTTP API, and checks them: the model proposes, this file decides what is allowed.
 *
 *   - A permission is allowed only `once`, only after it was read out in this call, and only when the person's own words of
 *     that turn are a clear yes (`isYes`). One that a guard rule forces to ask is for the screen, never for the voice.
 *   - No answer, or one that cannot be read: `turn` says so and the caller sends the words to the session as before.
 *   - Turns run one at a time, so an answer never meets a question it has not seen.
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute } from "node:path"
import { advisorCandidates, chooseAdvisorModel } from "./advisor-failover.js"
import { wasForced } from "./forced-ask.js"
import { ensureHelperDirectory, helpersDirectory } from "./helper-dir.js"
import { defaultStateFile, readState } from "./model-tiers.js"
import { serverJson, type ServerJson } from "./ui-server.js"
import { callHooks, type CallHooks, type CallMemoryInput } from "./voice-call-hooks.js"
import { messagesOf, progressOf, settled } from "./voice/call.js"
import { boardOf, BRAIN_AGENT_ID, callRecordOf, FORMAT_REMINDER, hangUpOf, isNo, isProse, isYes, openingOf, parseBrain, recentOf, REFUSAL, resumeOf, reviewQuestion, shortSay, TRY_IT_NOTE, turnOf, type BoardLine, type BrainAction, type BrainReply } from "./voice/brain.js"
import { risksOf } from "./voice/risk.js"
import { speechOf } from "./voice/spoken.js"

const ASK_POLL_MS = 250
const ASK_MAX_MS = 20_000
/** Lookups come back to the brain before it speaks: this many model calls per turn at most. */
const MAX_ROUNDS = 3
/** Sessions at work at the same time in one call: each one spends on its own. */
export const MAX_BUSY = 6
/** Turns a held order that only reads waits for the person's yes. */
const SOFT_HOLD_TURNS = 3
/** What the opening may wait for (memory, projects) before it goes without them. */
const OPENING_EXTRA_MS = 1500
/** The advisor's time to review a risky order. */
export const REVIEW_MS = 8000
/** The librarian's time to take the call's record before the hidden session goes away. */
const LEARN_MS = 10_000

const clipLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}
/** Said at once when the words can only mean "hang up". */
const BYE_SAY: readonly [string, string] = ["Vale, cuelgo. Hasta luego.", "Okay, hanging up. Bye."]
const HANG_ASK: readonly [string, string] = ["¿Cuelgo la llamada?", "Shall I hang up?"]
/** Said when the person's yes released a held order. */
const CONFIRMED_SAY: readonly [string, string] = ["Vale, lo mando.", "Okay, sending it."]
const DONE_SAY: readonly [string, string] = ["Hecho.", "Done."]
const FAILED_SAY: readonly [string, string] = ["No he podido hacerlo.", "I could not do it."]
/** Said when an order was held back and the brain could not say it itself. */
const HELD_SAY: readonly [string, string] = ["Esa orden necesita que me la confirmes antes. ¿La hago?", "That order needs your confirmation first. Shall I go ahead?"]

/** The work, or `fallback` when it throws or takes longer than `ms` (real time: it bounds the live server, not the model). */
async function soft<T>(work: (() => Promise<T>) | undefined, fallback: T, ms: number): Promise<T> {
  if (!work) return fallback
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work().catch(() => fallback), new Promise<T>((done) => (timer = setTimeout(() => done(fallback), ms)))])
  } finally {
    clearTimeout(timer)
  }
}

export interface Ask {
  readonly id: string
  readonly sessionID: string
  /** One line for the brain. */
  readonly line: string
  /** Only for the screen: a guard rule wants eyes on it. */
  readonly screenOnly?: boolean
}

export interface BrainServer {
  /** Creates the hidden session with the first free model. Null: it could not. */
  open(): Promise<string | null>
  prompt(sessionID: string, text: string): Promise<boolean>
  messages(sessionID: string): Promise<unknown>
  info(sessionID: string): Promise<{ title: string; directory: string } | null>
  permissions(sessionID: string): Promise<Ask[]>
  questions(sessionID: string): Promise<Ask[]>
  allow(sessionID: string, id: string, allow: boolean): Promise<boolean>
  answer(sessionID: string, id: string, answer: Readonly<Record<string, unknown>>): Promise<boolean>
  create(input: { title: string; directory: string; model?: string }): Promise<string | null>
  setModel(sessionID: string, model: string): Promise<boolean>
  /** The model a session uses now, `provider/model[#variant]`, to check that a change took. Absent or null: cannot be read. */
  modelOf?(sessionID: string): Promise<string | null>
  models(query: string): Promise<string[]>
  sessions(query: string): Promise<string[]>
  /** `name | folder`, most recent first. Absent or failing: no project list. */
  projects?(query: string): Promise<string[]>
  /** What apex remembers (core/voice-call-hooks.ts). "" when the memory module is off or has nothing. */
  memory?(input: CallMemoryInput): Promise<string>
  /** The advisor's view of a risky order. Null: it is off or did not answer. */
  review?(sessionID: string, order: { kind: string; text: string; risks: readonly string[]; asked?: readonly string[]; yes?: boolean; question?: string }): Promise<{ ok: boolean; reason: string } | null>
  /** Hands the record of the call to the librarian. False: learning is off or it was not taken. */
  learn?(sessionID: string, label: string, text: string): Promise<boolean>
  stop(sessionID: string): Promise<boolean>
  /** Sessions running a turn right now. Null: unknown. */
  active(): Promise<ReadonlySet<string> | null>
  remove(sessionID: string): Promise<void>
}

export interface BrainDeps {
  readonly server: BrainServer
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  /** Time the advisor has to review a risky order (default REVIEW_MS). */
  readonly reviewMs?: number
}

export interface Sent {
  readonly sessionID: string
  readonly directory: string
  readonly title: string
  /** The request; "" with `watch`: the session was already working and is only followed. */
  readonly text: string
  readonly watch?: boolean
}

export interface TurnResult {
  readonly say: string
  /** Work handed to a session, already sent when it is here: the caller follows it. */
  readonly sent: readonly Sent[]
  readonly hangUp: boolean
  /** The brain wants the results of `sent` back (`resume`) before anyone hears them. */
  readonly then?: string
}

export interface Brain {
  /** What the person said. `heard`: those are their own transcribed words; false: only the voice model's reading, which never allows a permission. Null: no usable answer. */
  turn(words: string, reading: string, heard?: boolean): Promise<TurnResult | null>
  /** All the work of a turn with `then` is back (told with `done`): the next step. Null: no usable answer. */
  resume(then: string): Promise<TurnResult | null>
  /** A session finished; `told`: the person already heard it. Costs no model call. */
  done(sessionID: string, spoken: string, told: boolean): void
  /** A session waits for the person. The spoken question, or null. Each one is asked once. */
  asks(sessionID: string): Promise<string | null>
  /** A permission of that session is known and the person may answer it aloud (not screen-only). */
  canAnswer?(sessionID: string): boolean
  close(): void
}

export function createBrain(deps: BrainDeps, origin: { sessionID: string; directory: string }, lang: string): Brain {
  const { server } = deps
  const news: string[] = []
  const known = new Map<string, Ask & { kind: "permission" | "question"; told: boolean }>()
  const board = new Map<string, BoardLine>()
  const jobs = new Map<string, number>()
  /**
   * Risky orders the review did not clear: by order key, with the turn of the person they were held in and the order itself.
   * `soft`: the only risk is that the words touch credentials (an order that reads); those wait a few turns for a yes and
   * take a mangled one. Orders that delete, publish, spend or send wait for the very next turn and need the word itself.
   */
  const held = new Map<string, { id: string; turn: number; reason: string; action: BrainAction; soft: boolean; line: string }>()
  const live = (h: { turn: number; soft: boolean }): boolean => turnNo - h.turn <= (h.soft ? SOFT_HOLD_TURNS : 1)
  /** The person's own recent words, for the advisor: what they asked, in their words. */
  const asked: string[] = []
  /** What the call last asked the person, when it was a question: the advisor needs it to see that a yes answers it. */
  let backAsked = ""
  /** The turn in which the call asked "hang up?" on its own: a yes in the next one ends it. */
  let hangAsk = -9
  let holds = 0
  /** The order the person has just confirmed: it passes the gate once. */
  let cleared = ""
  /** What happened, for the librarian when the call ends. */
  const record: string[] = []
  let turnNo = 0
  let session: string | null = null
  let closed = false
  /** An order was held back in the answer being carried out. */
  let heldNow = false
  let chain: Promise<unknown> = Promise.resolve()

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work)
    chain = next.catch(() => undefined)
    return next
  }

  async function ask(text: string, again = true): Promise<BrainReply | null> {
    if (session === null || closed || !(await server.prompt(session, text))) return null
    const until = deps.now() + ASK_MAX_MS
    let last = ""
    let same = 0
    while (!closed && deps.now() < until) {
      await deps.sleep(ASK_POLL_MS)
      const progress = progressOf(messagesOf(await server.messages(session)), text)
      if (progress.text !== "" && !progress.running) {
        const reply = parseBrain(progress.text)
        if (reply) return reply
        if (progress.idleAfter && isProse(progress.text)) {
          if (again && !progress.text.includes("?")) return ask(FORMAT_REMINDER, false)
          return { say: speechOf(progress.text, 800, lang), actions: [] }
        }
      }
      same = progress.text === last ? same + 1 : 0
      last = progress.text
      if (settled(progress, same - 8)) return null
    }
    return null
  }

  async function listed(query: string, max: number): Promise<string[]> {
    const [found, active] = await Promise.all([server.sessions(query), server.active()])
    return found.slice(0, max).map((line) => (active?.has(line.split(" | ", 1)[0]!) ? `${line} | working` : line))
  }

  const ready = inTurn(async () => {
    session = await server.open()
    if (session === null) return
    // No origin session (a call from the keyboard shortcut with no session at all, 2.4.32): nothing to read about it.
    const infoNow = origin.sessionID === "" ? Promise.resolve(null) : server.info(origin.sessionID)
    // Memory and projects are read together with the rest, and the opening goes without them if they are slow: it must not wait.
    const [info, messages, others, projects, memory] = await Promise.all([
      infoNow,
      origin.sessionID === "" ? Promise.resolve(null) : server.messages(origin.sessionID),
      listed("", 9).catch(() => []),
      soft(server.projects && (() => server.projects!("")), [], OPENING_EXTRA_MS),
      infoNow.then((i) => soft(origin.sessionID !== "" ? server.memory && (() => server.memory!({ sessionID: origin.sessionID, directory: i?.directory || origin.directory, title: i?.title ?? "", query: "" })) : undefined, "", OPENING_EXTRA_MS)).catch(() => ""),
    ])
    const title = info?.title ?? ""
    if (origin.sessionID !== "") board.set(origin.sessionID, { id: origin.sessionID, title, state: "idle", task: "" })
    await ask(openingOf({ sessionID: origin.sessionID, title, directory: info?.directory || origin.directory, recent: recentOf(messagesOf(messages)), others: others.filter((line) => !line.startsWith(`${origin.sessionID} `)).slice(0, 8), projects: projects.slice(0, 10), memory }, lang))
  }).catch(() => undefined)

  const working = (sent: Sent): Sent => {
    board.set(sent.sessionID, { id: sent.sessionID, title: sent.title, state: "working", task: sent.text })
    jobs.set(sent.sessionID, (jobs.get(sent.sessionID) ?? 0) + 1)
    return sent
  }
  const full = (target?: string): boolean => jobs.size >= MAX_BUSY && !(target !== undefined && jobs.has(target))
  const FULL = { line: `[failed] ${MAX_BUSY} sessions are already at work: wait for one to end`, look: true }

  const orderKey = (kind: string, where: string, text: string): string => `${kind}|${where}|${text.toLowerCase().replace(/\s+/g, " ").trim()}`
  const heldLine = (id: string, risks: readonly string[], reason: string): string =>
    `[held] id ${id}: NOT carried out, it looks risky (${risks.join(", ") || "reviewed"}): ${reason}. Tell the person what it would do and ask. Only after their next words are a clear yes: {"type":"confirm","id":"${id}"}.`

  /**
   * Risky orders only (core/voice/risk.ts): the advisor reviews them once before they go out. An order is held back when the
   * advisor objects, does not answer in time, or is off; it goes out only when the person's words of the turn after the hold
   * are a clear yes and the brain confirms it by id (or repeats that very order). Null: carry it out. Ordinary orders never get here with a risk, so
   * they never wait. In a plan step nobody spoke (`words` is ""): a held order stays held.
   */
  async function gate(action: BrainAction, kind: string, where: string, text: string, words: string): Promise<{ line: string; look: true } | null> {
    const risks = risksOf(text)
    if (risks.length === 0) return null
    const key = orderKey(kind, where, text)
    if (key === cleared) {
      cleared = ""
      return null
    }
    const hold = held.get(key)
    if (hold && !live(hold)) held.delete(key)
    else if (hold) {
      if (words !== "" && hold.turn < turnNo && isYes(words, hold.soft)) {
        held.delete(key)
        return null
      }
      return { line: heldLine(hold.id, risks, hold.reason), look: true }
    }
    let verdict: { ok: boolean; reason: string } | null = null
    if (server.review) {
      let timer: ReturnType<typeof setTimeout> | undefined
      verdict = await Promise.race([server.review(origin.sessionID, { kind, text, risks, asked: asked.slice(-3), yes: words !== "" && isYes(words), ...(backAsked !== "" ? { question: backAsked } : {}) }).catch(() => null), new Promise<null>((done) => (timer = setTimeout(() => done(null), deps.reviewMs ?? REVIEW_MS)))])
      clearTimeout(timer)
    }
    if (verdict?.ok) return null
    const reason = verdict ? verdict.reason || "the advisor objects" : server.review ? "the advisor did not answer in time" : "the advisor is off"
    const id = `h${++holds}`
    held.set(key, { id, turn: turnNo, reason, action, soft: risks.every((r) => r === "touches credentials"), line: clipLine(text, 120) })
    heldNow = true
    return { line: heldLine(id, risks, reason), look: true }
  }

  /** Carries one action out. The line for the brain; `sent` when a session got work; `look` when the brain must read it now. */
  async function act(action: BrainAction, words: string): Promise<{ line: string; sent?: Sent; look?: boolean; hangUp?: boolean }> {
    const target = "session" in action && action.session ? action.session : origin.sessionID
    if (target === "" && (action.type === "send" || action.type === "watch" || action.type === "model")) return { line: "[failed] this call has no session of its own: name the session (see [sessions]) or open one with new_session", look: true }
    switch (action.type) {
      case "send": {
        const info = await server.info(target)
        if (!info) return { line: `[failed] there is no session ${target}`, look: true }
        if (full(target)) return FULL
        const stop = await gate(action, "send", target, action.text, words)
        if (stop) return stop
        return { line: `[done] sent to ${target}`, sent: working({ sessionID: target, directory: info.directory || origin.directory, title: info.title, text: action.text }) }
      }
      case "watch": {
        const info = await server.info(target)
        if (!info) return { line: `[failed] there is no session ${target}`, look: true }
        if (jobs.has(target)) return { line: `[done] ${target} is already followed` }
        if (full()) return FULL
        const active = await server.active()
        if (active === null) return { line: "[failed] it is not possible to know what is running", look: true }
        if (!active.has(target)) return { line: `[session ${target}] not working now\n${recentOf(messagesOf(await server.messages(target)), 3) || "(empty)"}`, look: true }
        return { line: `[done] following ${target}`, sent: working({ sessionID: target, directory: info.directory || origin.directory, title: info.title, text: "", watch: true }) }
      }
      case "new_session": {
        if (full()) return FULL
        const directory = action.directory ? action.directory.replace(/^~(?=\/|$)/, homedir()) : (origin.sessionID === "" ? "" : (await server.info(origin.sessionID))?.directory) || origin.directory
        if (directory === "") return { line: "[failed] there is no folder to take: give one from the projects list", look: true }
        if (!isAbsolute(directory) || !existsSync(directory)) return { line: `[failed] the folder ${directory} does not exist`, look: true }
        if (action.model && !(await server.models(action.model)).includes(action.model)) return { line: `[failed] there is no model ${action.model}`, look: true }
        const title = action.title ?? action.text.slice(0, 60)
        const stop = await gate(action, "new_session", directory, `${title}\n${action.text}`, words)
        if (stop) return stop
        const id = await server.create({ title, directory, ...(action.model ? { model: action.model } : {}) })
        if (!id) return { line: "[failed] the session could not be created", look: true }
        return { line: `[done] new session ${id} in ${directory}`, sent: working({ sessionID: id, directory, title, text: action.text }) }
      }
      case "model": {
        if (!(await server.models(action.model)).includes(action.model)) return { line: `[failed] there is no model ${action.model}`, look: true }
        if (!(await server.setModel(target, action.model))) return { line: `[failed] the model of ${target} did not change`, look: true }
        // Accepted is not changed: read it back, and let the brain speak only after it knows.
        const now = server.modelOf ? await soft(() => server.modelOf!(target), null, OPENING_EXTRA_MS) : null
        const base = (ref: string): string => ref.split("#")[0]!
        if (now === null) return { line: `[done] ${target} was told to use ${action.model}, but apex could not read it back: say you asked for the change, not that it changed`, look: true }
        return base(now) === base(action.model) ? { line: `[done] ${target} now uses ${action.model} (checked)`, look: true } : { line: `[failed] ${target} still uses ${now}: the change did not take; say so`, look: true }
      }
      case "models":
        return { line: `[models]\n${(await server.models(action.query)).slice(0, 25).join("\n") || "(none)"}`, look: true }
      case "sessions":
        return { line: `[sessions] id | title | folder\n${(await listed(action.query, 15)).join("\n") || "(none)"}`, look: true }
      case "projects":
        return { line: `[projects] name | folder\n${(await soft(server.projects && (() => server.projects!(action.query)), [], OPENING_EXTRA_MS)).slice(0, 15).join("\n") || "(none)"}`, look: true }
      case "recall": {
        if (action.query === "") return { line: "[failed] recall needs words to look for", look: true }
        const found = await soft(server.memory && (() => server.memory!({ sessionID: origin.sessionID, directory: origin.directory, title: board.get(origin.sessionID)?.title ?? "", query: action.query })), "", OPENING_EXTRA_MS)
        return { line: `[memory] ${found ? `(data)\n${found}` : "nothing found"}`, look: true }
      }
      case "look":
        return { line: `[session ${target}] ${(await server.active())?.has(target) ? "working" : "not working"}\n${recentOf(messagesOf(await server.messages(target)), 4) || "(empty)"}`, look: true }
      case "stop":
        return (await server.stop(target)) ? { line: `[done] ${target} was stopped` } : { line: `[failed] ${target} was not running` , look: true }
      case "permission": {
        const p = known.get(action.id)
        if (!p || p.kind !== "permission" || !p.told) return { line: `[failed] no permission ${action.id} was read out to the person`, look: true }
        if (action.allow && p.screenOnly) return { line: "[failed] that permission is only for the screen", look: true }
        if (action.allow && !isYes(words)) return { line: "[failed] the person's words are not a clear yes: ask again", look: true }
        const stop = action.allow ? await gate(action, "permission", p.id, p.line, words) : null
        if (stop) return stop
        if (!(await server.allow(p.sessionID, p.id, action.allow))) return { line: "[failed] that permission is no longer waiting", look: true }
        known.delete(p.id)
        return { line: `[done] permission ${action.allow ? "allowed once" : "denied"}` }
      }
      case "answer": {
        const q = known.get(action.id)
        if (!q || q.kind !== "question" || !q.told) return { line: `[failed] there is no question ${action.id}`, look: true }
        if (!(await server.answer(q.sessionID, q.id, action.answer))) return { line: "[failed] the answer does not fit the question's fields, or it is no longer waiting", look: true }
        known.delete(q.id)
        return { line: "[done] answered" }
      }
      case "confirm": {
        const [key, hold] = [...held].find(([, h]) => h.id === action.id) ?? []
        if (key === undefined || !hold || !live(hold) || hold.turn >= turnNo) return { line: `[failed] no order ${action.id} waits for a yes`, look: true }
        if (!isYes(words, hold.soft)) return { line: "[failed] the person's words are not a clear yes: ask again", look: true }
        held.delete(key)
        cleared = key
        const out = await act(hold.action, words)
        cleared = ""
        return out
      }
      case "hang_up":
        return { line: "[done] hanging up", hangUp: true }
    }
  }

  /** One answer of the brain carried out, lookups included. `words` is "" when nobody spoke. */
  const run = (words: string, prompt: () => string, heard = true): Promise<TurnResult | null> =>
      inTurn(async () => {
        await ready
        if (words !== "") {
          turnNo++
          record.push(`person said (machine transcription, may be misheard): ${clipLine(words, 400)}`)
          asked.push(clipLine(words, 300))
          if (asked.length > 6) asked.shift()
        }
        for (const [key, h] of held) if (!live(h)) held.delete(key)
        const sent: Sent[] = []
        let hangUp = false
        let then: string | undefined
        const result = (say: string): TurnResult => ({ say, sent, hangUp, ...(then !== undefined && sent.length > 0 ? { then } : {}) })
        if (words !== "") {
          // Decided by code, no model call: the end of the call, and the yes or no to an order that waits for one.
          if (hangUpOf(words) === "sure") {
            hangUp = true
            return result(said(BYE_SAY[spanish ? 0 : 1]))
          }
          const waiting = [...held].filter(([, h]) => h.turn < turnNo).sort((a, b) => b[1].turn - a[1].turn)[0]
          if (waiting && isYes(words, waiting[1].soft)) {
            const [key, hold] = waiting
            held.delete(key)
            cleared = key
            const out = await act(hold.action, words)
            cleared = ""
            if (out.sent) {
              sent.push(out.sent)
              record.push(`work handed to a session (${clipLine(out.sent.title, 60) || out.sent.sessionID}): ${clipLine(out.sent.text, 300) || "followed only"}`)
            }
            news.push(`[done] the person said yes to the held order ${hold.id} and apex carried it out: ${out.line}. It was settled by apex, do not ask again.`)
            return result(said(out.sent ? CONFIRMED_SAY[spanish ? 0 : 1] : out.line.startsWith("[failed]") ? FAILED_SAY[spanish ? 0 : 1] : DONE_SAY[spanish ? 0 : 1]))
          }
          if (waiting && isNo(words)) {
            held.delete(waiting[0])
            news.push(`[done] the person said no to the held order ${waiting[1].id}: dropped`)
          }
          // Only the call is named, in a few words that sound like nothing else: one yes/no question, settled by code.
          if (hangAsk === turnNo - 1 && isYes(words, true)) {
            hangUp = true
            return result(said(BYE_SAY[spanish ? 0 : 1]))
          }
          if (heard && hangUpOf(words) === "maybe" && !waiting) {
            hangAsk = turnNo
            return result(said(HANG_ASK[spanish ? 0 : 1]))
          }
        }
        heldNow = false
        let reply = await ask(prompt())
        // A refusal the brain cannot back up: sessions can try more than it sees.
        if (reply && words !== "" && heard && reply.actions.length === 0 && REFUSAL.test(reply.say)) reply = (await ask(TRY_IT_NOTE, false)) ?? reply
        for (let round = 1; reply; round++) {
          then = reply.then ?? then
          heldNow = false
          const back: string[] = []
          let look = false
          for (const action of reply.actions) {
            if (closed) return null
            // Nobody spoke: a yes or an answer in the person's name cannot come out of that.
            const out = words === "" && (action.type === "permission" || action.type === "answer") ? (heard ? { line: "[failed] the person has not answered", look: false } : { line: "[failed] the person's own words did not come through, only the voice model's reading: this cannot be answered by voice, tell them to answer it on the screen", look: true }) : await act(action, words)
            if (out.sent) {
              sent.push(out.sent)
              record.push(`work handed to a session (${clipLine(out.sent.title, 60) || out.sent.sessionID}): ${clipLine(out.sent.text, 300) || "followed only"}`)
            }
            if (out.hangUp) hangUp = true
            if (out.look) look = true
            back.push(out.line)
          }
          if (!look || round >= MAX_ROUNDS) {
            news.push(...back)
            return result(said(look && heldNow ? HELD_SAY[spanish ? 0 : 1] : reply.say))
          }
          const next = await ask(back.join("\n"))
          // Work that was already sent is not sent twice by a fallback. A held order is never announced as sent.
          if (!next) return heldNow ? result(said(HELD_SAY[spanish ? 0 : 1])) : sent.length > 0 ? result(said(reply.say)) : null
          reply = next
        }
        return null
      })

  const spanish = /^es\b/i.test(lang)
  const said = (raw: string): string => {
    const say = shortSay(raw)
    backAsked = say.includes("?") ? say : ""
    if (say !== "") record.push(`the assistant told the person: ${clipLine(say, 300)}`)
    return say
  }

  const heard = (): string[] => {
    const list = boardOf([...board.values()])
    const waits = [...held.values()].filter(live).map((h) => `[waiting for a yes] ${h.id}: ${h.action.type} ${h.line}`)
    return [...news.splice(0), ...(list === "" ? [] : [list]), ...waits]
  }

  return {
    turn: (words, reading, spoken = true) => run(spoken ? words : "", () => turnOf(words, reading, heard(), spoken), spoken),
    resume: (then) => run("", () => resumeOf(then, heard())),

    done(sessionID, spoken, told) {
      const left = (jobs.get(sessionID) ?? 1) - 1
      if (left > 0) jobs.set(sessionID, left)
      else {
        jobs.delete(sessionID)
        const line = board.get(sessionID)
        if (line) board.set(sessionID, { ...line, state: "idle" })
      }
      news.push(`[result] session ${sessionID}, ${told ? "already told to the person" : "the person has not heard it"}: ${spoken}`)
      record.push(`result from ${clipLine(board.get(sessionID)?.title ?? "", 60) || sessionID}: ${clipLine(spoken, 300)}`)
    },

    async asks(sessionID) {
      const [permissions, questions] = await Promise.all([server.permissions(sessionID), server.questions(sessionID)])
      const fresh = [...permissions.map((p) => ({ ...p, kind: "permission" as const })), ...questions.map((q) => ({ ...q, kind: "question" as const }))].filter((a) => !known.has(a.id))
      if (fresh.length === 0) return null
      for (const a of fresh) known.set(a.id, { ...a, told: false })
      return inTurn(async () => {
        await ready
        const reply = await ask([...news.splice(0), ...fresh.map((a) => `[${a.kind}] id ${a.id}${a.screenOnly ? " (screen only)" : ""}, session ${a.sessionID}: ${a.line}`)].join("\n"))
        if (!reply || reply.say === "") return null
        // Actions are ignored here: nobody has answered yet.
        for (const a of fresh) known.set(a.id, { ...a, told: true })
        return reply.say
      })
    },

    canAnswer: (sessionID) => [...known.values()].some((a) => a.kind === "permission" && a.sessionID === sessionID && !a.screenOnly),

    close() {
      if (closed) return
      closed = true
      const id = session
      const spoken = record.some((line) => line.startsWith("person said"))
      // The record goes to the librarian first (its own filters, redaction and approval levels decide), then the hidden session goes.
      void (async () => {
        try {
          if (spoken && origin.sessionID !== "" && server.learn) await soft(() => server.learn!(origin.sessionID, "voice call (speech transcribed by a machine)", callRecordOf(record)), false, LEARN_MS)
        } finally {
          if (id !== null) await server.remove(id).catch(() => undefined)
        }
      })()
    },
  }
}

// ---------------------------------------------------------------------------
// The live server
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)
const listOf = (body: unknown): Obj[] => (Array.isArray(body) ? body : isObj(body) && Array.isArray(body.data) ? body.data : []).filter(isObj)
const text = (value: unknown): string => (typeof value === "string" ? value : "")
const cut = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}…` : value)
const modelRef = (ref: string): { providerID: string; id: string; variant?: string } => {
  const [name, variant] = ref.split("#") as [string, string | undefined]
  const slash = name.indexOf("/")
  return { providerID: name.slice(0, slash), id: name.slice(slash + 1), ...(variant ? { variant } : {}) }
}

function questionLine(form: Obj): string {
  const fields = Array.isArray(form.fields) ? form.fields.filter(isObj) : []
  const lines = fields.map((f) => {
    const options = Array.isArray(f.options) ? f.options.filter(isObj).map((o) => `${text(o.value)} (${text(o.label)})`).join(", ") : ""
    return `field "${text(f.key)}" ${text(f.type)}${f.required === true ? " required" : ""}: ${cut(`${text(f.title)} ${text(f.description)}`.trim(), 300)}${options ? `; options: ${cut(options, 500)}` : ""}`
  })
  return `${cut(text(form.title), 200)}\n${lines.join("\n")}`
}

/** The sessions running a turn (`GET /api/session/active`, a map by session ID). Null: the server did not say. */
export async function activeSessions(call: ServerJson): Promise<ReadonlySet<string> | null> {
  const reply = await call("GET", "/api/session/active")
  const data = reply && reply.status < 300 ? (reply.body as { data?: unknown } | null)?.data : undefined
  return isObj(data) ? new Set(Object.keys(data)) : null
}

/**
 * A directory without a project for the brain's session (2.4.30). OpenCode >= 2.6.0 has `POST /api/experimental/location/scratch`
 * (packages/protocol/src/groups/location.ts): when `experimental.no_project` is on it makes a persistent working directory of its
 * own (`<data>/scratch/<uuid>`, its own project key `scratch-<uuid>`); when it is off the server answers 403, on an older one 404.
 * The folder is made once per process and reused by the next calls, so nothing piles up. Undefined: use the helper directory.
 */
let scratchFolder: string | undefined
export const forgetScratch = (): void => void (scratchFolder = undefined)
export async function scratchDirectory(call: ServerJson): Promise<string | undefined> {
  if (scratchFolder !== undefined && existsSync(scratchFolder)) return scratchFolder
  scratchFolder = undefined
  const reply = await call("POST", "/api/experimental/location/scratch", {})
  const body = reply && reply.status < 300 ? reply.body : undefined
  const directory = isObj(body) ? text(body.directory) || (isObj(body.data) ? text(body.data.directory) : "") : ""
  if (directory !== "" && isAbsolute(directory) && existsSync(directory)) scratchFolder = directory
  return scratchFolder
}

/**
 * The session a call from the keyboard shortcut starts in (2.4.32): the root session the person used last, from `GET /api/session`
 * (`parentID=null&archived=false`). Not apex's own hidden ones (metadata `apex…`: call brain, advisor, librarian, tour, forks).
 * Most recent `time.updated` first. Null: none.
 */
export function lastActiveSession(body: unknown): { sessionID: string; directory: string; title: string } | null {
  const ms = (value: unknown): number => (typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) || 0 : 0)
  const best = listOf(body)
    .filter((s) => text(s.id) !== "" && text(s.parentID) === "" && !(isObj(s.time) && s.time.archived) && !(isObj(s.metadata) && Object.keys(s.metadata).some((key) => key.startsWith("apex"))))
    .map((s) => ({ s, at: isObj(s.time) ? ms(s.time.updated) || ms(s.time.created) : 0 }))
    .sort((a, b) => b.at - a.at)[0]?.s
  return best ? { sessionID: text(best.id), directory: isObj(best.location) ? text(best.location.directory) : "", title: text(best.title) } : null
}

/** A project of `GET /api/project` (project.list) as `name | folder`, newest activity first; without archived ones and the scratch folders. */
export function projectLines(body: unknown, query: string, max = 10): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const at = (p: Obj): number => (isObj(p.time) && typeof p.time.active === "number" ? p.time.active : isObj(p.time) && typeof p.time.updated === "number" ? p.time.updated : 0)
  return listOf(body)
    .filter((p) => text(p.canonical) !== "" && !(isObj(p.time) && p.time.archived) && !/\/scratch\/[0-9a-f-]{36}$/i.test(text(p.canonical)))
    .map((p) => ({ line: `${cut(text(p.name) || basename(text(p.canonical)), 60)} | ${text(p.canonical)}`, at: at(p) }))
    .filter((p) => words.every((w) => p.line.toLowerCase().includes(w)))
    .sort((a, b) => b.at - a.at)
    .slice(0, max)
    .map((p) => p.line)
}

export function liveBrainServer(model: () => string | readonly string[], json: (directory: string) => ServerJson = serverJson, hooks: () => CallHooks = callHooks): BrainServer {
  const home = helpersDirectory()
  const call = json(home)
  const ok = (reply: { status: number } | null): boolean => !!reply && reply.status < 300
  const path = (sessionID: string): string => `/api/session/${encodeURIComponent(sessionID)}`
  const parents = new Map<string, string>()

  /** The session itself or one of its subagents, whose permission is as much in the way. */
  async function belongs(sessionID: string, root: string): Promise<boolean> {
    let at = sessionID
    for (let depth = 0; depth < 5; depth++) {
      if (at === root) return true
      if (!parents.has(at)) {
        const reply = await call("GET", path(at))
        parents.set(at, ok(reply) ? text((reply!.body as { data?: Obj } | null)?.data?.parentID) : "")
      }
      at = parents.get(at)!
      if (at === "") return false
    }
    return false
  }

  const info = async (sessionID: string): Promise<{ title: string; directory: string } | null> => {
    const reply = await call("GET", path(sessionID))
    const data = ok(reply) ? (reply!.body as { data?: Obj } | null)?.data : undefined
    if (!data) return null
    return { title: text(data.title), directory: isObj(data.location) ? text(data.location.directory) : "" }
  }

  /** What waits for the person in a session or its subagents, from a list of the whole folder. */
  async function waiting(route: string, root: string): Promise<Obj[]> {
    const directory = (await info(root))?.directory ?? ""
    const reply = await json(directory || home)("GET", route)
    if (!ok(reply)) return []
    const mine: Obj[] = []
    for (const item of listOf(reply!.body)) if (await belongs(text(item.sessionID), root)) mine.push(item)
    return mine
  }

  const allModels = async (query: string): Promise<string[]> => {
    const reply = await call("GET", "/api/model")
    if (!ok(reply)) return []
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return listOf(reply!.body)
      .filter((m) => words.every((w) => `${text(m.providerID)}/${text(m.id)} ${text(m.name)}`.toLowerCase().includes(w)))
      .map((m) => `${text(m.providerID)}/${text(m.id)}`)
  }

  return {
    async open() {
      ensureHelperDirectory(home)
      const learned = readState(defaultStateFile())
      const ref = chooseAdvisorModel(advisorCandidates(model(), learned), learned, 0)
      // No project when OpenCode offers it (see scratchDirectory); the helper directory otherwise, and when the first try fails.
      const scratch = await scratchDirectory(call).catch(() => undefined)
      let id = ""
      for (const directory of scratch ? [scratch, home] : [home]) {
        const reply = await call("POST", "/api/session", {
          title: "apex · call",
          agent: BRAIN_AGENT_ID,
          location: { directory },
          metadata: { apexCall: true },
          // On top of the agent's own: a person's global `allow` must not hand it tools.
          permissions: [{ action: "*", resource: "*", effect: "deny" }],
          ...(ref ? { model: modelRef(ref) } : {}),
        })
        id = ok(reply) ? text((reply!.body as { data?: Obj } | null)?.data?.id) : ""
        if (id !== "") break
      }
      if (id === "") return null
      await call("PATCH", path(id), { archived: true })
      return id
    },
    prompt: async (sessionID, body) => ok(await call("POST", `${path(sessionID)}/prompt`, { text: body })),
    async messages(sessionID) {
      const reply = await call("GET", `${path(sessionID)}/message?limit=30`)
      return ok(reply) ? reply!.body : null
    },
    info,
    async permissions(sessionID) {
      return (await waiting("/api/permission/request", sessionID)).map((p) => {
        const resources = Array.isArray(p.resources) ? p.resources.filter((r): r is string => typeof r === "string") : []
        return {
          id: text(p.id),
          sessionID: text(p.sessionID),
          line: `${text(p.action)}: ${cut(resources.join("; "), 500)}${text(p.message) ? ` (${cut(text(p.message), 300)})` : ""}`,
          ...(wasForced(text(p.sessionID), text(p.action), resources) ? { screenOnly: true } : {}),
        }
      })
    },
    questions: async (sessionID) => (await waiting("/api/form", sessionID)).map((f) => ({ id: text(f.id), sessionID: text(f.sessionID), line: questionLine(f) })),
    allow: async (sessionID, id, allow) =>
      ok(await call("POST", `${path(sessionID)}/permission/${encodeURIComponent(id)}/reply`, { decision: allow ? "once" : "reject", ...(allow ? {} : { message: "The person said no on the voice call." }) })),
    answer: async (sessionID, id, answer) => ok(await call("POST", `${path(sessionID)}/form/${encodeURIComponent(id)}/reply`, { answer })),
    async create(input) {
      const reply = await call("POST", "/api/session", { title: input.title, location: { directory: input.directory }, ...(input.model ? { model: modelRef(input.model) } : {}) })
      return ok(reply) ? text((reply!.body as { data?: Obj } | null)?.data?.id) || null : null
    },
    setModel: async (sessionID, ref) => ok(await call("POST", `${path(sessionID)}/model`, { model: modelRef(ref) })),
    async modelOf(sessionID) {
      const named = (m: unknown): string | null => (typeof m === "string" && m !== "" ? m : isObj(m) && text(m.providerID) !== "" && text(m.id) !== "" ? `${text(m.providerID)}/${text(m.id)}${text(m.variant) ? `#${text(m.variant)}` : ""}` : null)
      const reply = await call("GET", path(sessionID))
      const fromInfo = ok(reply) ? named((reply!.body as { data?: Obj } | null)?.data?.model) : null
      if (fromInfo) return fromInfo
      // Else the last "model-switched" event of the session.
      const list = await call("GET", `${path(sessionID)}/message?limit=30`)
      const items = ok(list) ? listOf(list!.body) : []
      for (let i = items.length - 1; i >= 0; i--) if (items[i]!.type === "model-switched") return named(items[i]!.model)
      return null
    },
    models: allModels,
    async sessions(query) {
      const reply = await call("GET", `/api/session?limit=100${query ? `&search=${encodeURIComponent(query)}` : ""}`)
      if (!ok(reply)) return []
      return listOf(reply!.body)
        .filter((s) => text(s.parentID) === "" && !(isObj(s.time) && s.time.archived))
        .map((s) => `${text(s.id)} | ${cut(text(s.title), 80)} | ${isObj(s.location) ? text(s.location.directory) : ""}`)
    },
    async projects(query) {
      const reply = await call("GET", "/api/project")
      return ok(reply) ? projectLines(reply!.body, query) : []
    },
    memory: async (input) => hooks().memory?.(input) ?? "",
    async review(sessionID, order) {
      const ask = hooks().advisor
      if (!ask) return null
      const answer = await ask(sessionID, reviewQuestion(order.kind, order.text, order.risks, order.asked, order.yes, order.question))
      if (!answer.ok) return null
      return /^\W*ok\b/i.test(answer.answer) ? { ok: true, reason: "" } : { ok: false, reason: cut(answer.answer.replace(/^\W*object:?\s*/i, "").replace(/\s+/g, " ").trim(), 300) }
    },
    learn: async (sessionID, label, body) => (await hooks().learn?.({ rootID: sessionID, label, text: body })) === true,
    async stop(sessionID) {
      const reply = await call("POST", `${path(sessionID)}/interrupt`, {})
      return ok(reply)
    },
    active: () => activeSessions(call),
    async remove(sessionID) {
      await call("DELETE", path(sessionID))
    },
  }
}
