/**
 * The call's butler at work (2.4.26): a hidden session with no project (agent `apex-call`, no tools) that reads what the
 * person said and answers with what to say and what to do (core/voice/butler.ts). Here apex carries the actions out, over
 * the server's own HTTP API, and checks them: the model proposes, this file decides what is allowed.
 *
 *   - A permission is allowed only `once`, and only when the person's own words, said after that very one was read out and heard, are a
 *     clear yes (core/voice/consent.ts). One that a guard rule forces to ask is read and answered aloud like the others, with a yes the
 *     code itself understands; `voice.call.forcedOnScreen` keeps those for the screen.
 *   - One question at a time: permissions wait for their turn, and so does an order apex held back. apex words the question about a
 *     permission itself, always; the butler never does.
 *   - What the call is about, one session or all of them, is a list of actions checked here (core/voice/call-scopes.ts): in scope `session`
 *     an action that is not in its list, or that names another session, is refused with the reason. The scope changes only when the person's own
 *     words ask for it, or answer apex's question about it, or with the selector of the window; never because a model or a text says so.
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
import type { SpokenAnswer } from "./voice/consent.js"
import { sentenceStart } from "./voice/interrupt.js"
import { boardOf, BUTLER_AGENT_ID, callRecordOf, FORMAT_REMINDER, hangUpOf, isNo, isProse, isYes, verdictOf, openingOf, parseButler, recentOf, REFUSAL, movedOf, resumeOf, reviewQuestion, shortSay, TRY_IT_NOTE, TRY_IT_SESSION_NOTE, turnOf, type BoardLine, type ButlerAction, type ButlerReply } from "./voice/butler.js"
import { risksOf } from "./voice/risk.js"
import { actionsOf, type ActionChanges, type ActionName, type Scope } from "./voice/call-scopes.js"
import { alreadyLine, askedScope, justNo, movedLine, notMovedLine, outsideLine, scopeQuestion, stayLine } from "./voice/scope-speech.js"
import { isDelicate, partsOf, permissionRisks, readPermission, shorten, type Reading, type Reads } from "./voice/permission-speech.js"
import { speechOf, spokenLanguage } from "./voice/spoken.js"

/** A yes to a permission counts for the last one read out and for this long after. */
export const ASK_TTL_MS = 60_000
const ASK_POLL_MS = 250
const ASK_MAX_MS = 20_000
/** Lookups come back to the butler before it speaks: this many model calls per turn at most. */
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
/** Added to a refusal of the scope. */
const GO_GLOBAL = ". Say it is outside, in a few words, and add {\"type\":\"scope\",\"to\":\"global\"}: apex asks the person whether to go global"
const FAILED_SAY: readonly [string, string] = ["No he podido hacerlo.", "I could not do it."]
/** Said when an order was held back and the butler could not say it itself. */
const HELD_SAY: readonly [(order: string) => string, (order: string) => string] = [(o) => `Esa orden necesita que me la confirmes antes${o ? `: «${o}»` : ""}. ¿La hago?`, (o) => `That order needs your confirmation first${o ? `: "${o}"` : ""}. Shall I go ahead?`]
/** Longest permission or order shown whole to a model; more is shortened, with every dangerous step kept. */
const SHOWN_MAX = 3000

/** The work, or `fallback` when it throws or takes longer than `ms` (real time: it bounds the live server, not the model). */
export async function soft<T>(work: (() => Promise<T>) | undefined, fallback: T, ms: number): Promise<T> {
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
  /** `action: what it touches`, the whole text; for a question, its fields. */
  readonly line: string
  /** What the agent says about its own request: for the butler, never read out as if it were what runs. */
  readonly message?: string
  /** Only for the screen: a guard rule wants eyes on it. */
  readonly screenOnly?: boolean
  /** A guard rule forced it to ask (2.4.42: it is read out and answered aloud like any other, but only with a yes the code understands). */
  readonly forced?: boolean
}

/** A question of the call that waits for the person's yes. */
export interface AskMeta {
  readonly id: string
  readonly tag: "permission" | "order"
  /** What must have been heard for a yes to count. */
  readonly essential: string
  /** The short form to say again. */
  readonly again: string
}

export interface ButlerServer {
  /** Creates the hidden session with the first free model. Null: it could not. */
  open(): Promise<string | null>
  prompt(sessionID: string, text: string): Promise<boolean>
  messages(sessionID: string): Promise<unknown>
  info(sessionID: string): Promise<{ title: string; directory: string } | null>
  /** That session is `root` or one of its subagents. Absent: only `root` itself counts. */
  belongs?(sessionID: string, root: string): Promise<boolean>
  /** Throws when the list cannot be read: it is not an empty one. */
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
  /** Agent switch, automations and the handoff to another server's butler (core/voice-call-extras.ts). Absent: those actions answer that they are not available. */
  readonly extra?: ButlerExtras
  /** Sessions running a turn right now. Null: unknown. */
  active(): Promise<ReadonlySet<string> | null>
  remove(sessionID: string): Promise<void>
}

export interface ButlerExtras {
  run(action: ButlerAction, context: { readonly origin: string; /** The person's own words of this turn: "" in a plan step nobody spoke. */ readonly words: string }): Promise<{ readonly line: string; readonly hangUp?: boolean }>
}

export interface ButlerDeps {
  readonly server: ButlerServer
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  /** Time the advisor has to review a risky order (default REVIEW_MS). */
  readonly reviewMs?: number
  /** Words the butler is sure were mangled (its `heard` field): the call learns them. */
  /** The redaction engine: the details of a permission are read out only through it. Undefined result: not read. */
  readonly redact?: (text: string) => string | undefined
  /** How a permission is read out: `brief` (default), `full`, or `notice` (voice.call.permissionReading). */
  readonly reading?: () => Reading
  readonly onFixes?: (fixes: readonly { readonly said: string; readonly meant: string }[]) => void
  /** What the call is about when it starts (default: global). */
  readonly scope?: Scope
  /** `voice.call.butler.actions`: what is added to or taken from the list of each scope. */
  readonly actions?: ActionChanges
  /** The session the person's window shows now, as this butler names it; "": unknown or none. */
  readonly screen?: () => string
}

export interface Sent {
  readonly sessionID: string
  readonly directory: string
  readonly title: string
  /** The request; "" with `watch`: the session was already working and is only followed. */
  readonly text: string
  readonly watch?: boolean
  /** The butler made this session (`new_session`): the call tells the person when it ends, even after hanging up (core/voice-call-created.ts). */
  readonly created?: boolean
}

export interface TurnResult {
  readonly say: string
  /** Work handed to a session, already sent when it is here: the caller follows it. */
  readonly sent: readonly Sent[]
  readonly hangUp: boolean
  /** The butler wants the results of `sent` back (`resume`) before anyone hears them. */
  readonly then?: string
  /** `say` ends in this question of apex's own. */
  readonly ask?: AskMeta
}

export interface Butler {
  /** What the person said. `heard`: those are their own transcribed words; false: only the voice model's reading, which never allows a permission. `answer`: the
   *  part of them that follows a question of the call, and which one; null: none does, so they answer no question. Left out (a caller that
   *  does not know when things sounded): the words are taken for the answer to the question that is open. Null result: no usable answer. */
  turn(words: string, reading: string, heard?: boolean, hints?: readonly string[], chat?: readonly string[], answer?: SpokenAnswer | null): Promise<TurnResult | null>
  /** All the work of a turn with `then` is back (told with `done`): the next step. Null: no usable answer. */
  resume(then: string): Promise<TurnResult | null>
  /** A session finished; `told`: the person already heard it. Costs no model call. */
  done(sessionID: string, spoken: string, told: boolean): void
  /** A session waits for the person. The spoken question, or null (nothing new, or another question is still open). */
  asks(sessionID: string): Promise<string | null>
  /** The permission question `asks` gave last: its id, what it says first and the short form to say again. Undefined: it was the butler's own words. */
  lastAsk?(): AskMeta | undefined
  /** The question about a permission was cut off by something that was no answer, before the essentials were heard and with the request not on view: it counts as not read. */
  unread?(ask?: string): void
  /** The question was cut off but the person has the request in front of them, or heard the essentials: a clear yes or no counts; anything else gets the essentials again. */
  cutAsk?(): void
  /** A permission of that session is known and the person may answer it aloud (not screen-only). */
  canAnswer?(sessionID: string): boolean
  /** What the call is about now, and its session ("": none). Absent (a test double): the scope and session it started with. */
  about?(): { readonly scope: Scope; readonly sessionID: string; readonly directory: string }
  /** The person changed the scope in the window. The sentence that says so; "": it was already so; null: there is no such session. */
  move?(to: Scope, sessionID?: string): Promise<string | null>
  close(): void
}

/** A question of apex's about the scope that waits for the person's yes. `follow`: they look at another session now. */
interface Offer {
  readonly id: string
  readonly to: Scope | "follow"
  readonly sessionID?: string
  readonly turn: number
  readonly askedAt: number
}

/** What waits for the person, as this call knows it. */
interface Known extends Ask {
  readonly kind: "permission" | "question"
  /** The session it was looked up through (it may be of one of its subagents). */
  readonly root: string
  /** Times it was brought up. One that another took the place of may be brought up once more (`owed`). */
  told: number
  owed?: boolean
  read?: Reads
}

export function createButler(deps: ButlerDeps, origin: { sessionID: string; directory: string }, lang: string): Butler {
  const { server } = deps
  let scope: Scope = deps.scope ?? "global"
  let spanish = /^es\b/i.test(lang)
  const lists: Record<Scope, ReadonlySet<ActionName>> = { session: actionsOf("session", deps.actions), global: actionsOf("global", deps.actions) }
  /** The session work goes to when none is named: the only one there is in scope `session`. */
  let home = { ...origin }
  /** The change of scope that waits for a yes, and the one the answer being carried out must ask about. */
  let offer: Offer | undefined
  let offers = 0
  let offerNow: { readonly to: Scope | "follow"; readonly sessionID?: string; readonly title: string } | undefined
  /** An action of this turn was refused because of the scope. */
  let outside = false
  /** The scope changed in this turn: what the person hears first. */
  let moved = ""
  /** The other session on the screen the person was asked about already: once per change. */
  let followAsked = ""
  const news: string[] = []
  const known = new Map<string, Known>()
  /** Permissions answered in this call: a list read a moment earlier may still carry them. */
  const settledIds = new Set<string>()
  /** The question that is open: a yes counts for it alone, and only for ASK_TTL_MS. `turn`: the turn it was asked in. */
  let current: { readonly known: Known; at: number; turn: number; unread: boolean } | undefined
  /** What `asks` gave last was apex's reading of this permission. */
  let lastRead: Known | undefined
  const board = new Map<string, BoardLine>()
  const jobs = new Map<string, number>()
  /**
   * Risky orders the review did not clear: by order key, with the turn of the person they were held in and the order itself.
   * `soft`: the only risk is that the words touch credentials (an order that reads); those wait a few turns for a yes and
   * take a mangled one. Orders that delete, publish, spend or send wait for the very next turn and need the word itself. One at a time:
   * a yes is for the one the person was asked about.
   */
  interface Hold { readonly id: string; turn: number; askedAt: number; readonly reason: string; readonly action: ButlerAction; readonly soft: boolean; readonly line: string }
  const held = new Map<string, Hold>()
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
  /** The held order the answer being carried out must ask about, and the permission it must ask again. */
  let holdToAsk: Hold | undefined
  let askAgain: Known | undefined
  /** The part of the person's words that follows a question (see `turn`), for the turn being carried out. */
  let answer: SpokenAnswer | null | undefined
  let chain: Promise<unknown> = Promise.resolve()

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work)
    chain = next.catch(() => undefined)
    return next
  }

  async function ask(text: string, again = true): Promise<ButlerReply | null> {
    if (session === null || closed || !(await server.prompt(session, text))) return null
    const until = deps.now() + ASK_MAX_MS
    let last = ""
    let same = 0
    while (!closed && deps.now() < until) {
      await deps.sleep(ASK_POLL_MS)
      const progress = progressOf(messagesOf(await server.messages(session)), text)
      if (progress.text !== "" && !progress.running) {
        const reply = parseButler(progress.text)
        if (reply) {
          if (reply.fixes) deps.onFixes?.(reply.fixes)
          return reply
        }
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
    const single = scope === "session"
    const infoNow = origin.sessionID === "" ? Promise.resolve(null) : server.info(origin.sessionID)
    // Memory and projects are read together with the rest, and the opening goes without them if they are slow: it must not wait.
    const [info, messages, others, projects, memory] = await Promise.all([
      infoNow,
      origin.sessionID === "" ? Promise.resolve(null) : server.messages(origin.sessionID),
      single ? [] : listed("", 9).catch(() => []),
      single ? [] : soft(server.projects && (() => server.projects!("")), [], OPENING_EXTRA_MS),
      infoNow.then((i) => soft(origin.sessionID !== "" ? server.memory && (() => server.memory!({ sessionID: origin.sessionID, directory: i?.directory || origin.directory, title: i?.title ?? "", query: "" })) : undefined, "", OPENING_EXTRA_MS)).catch(() => ""),
    ])
    const title = info?.title ?? ""
    if (origin.sessionID !== "") board.set(origin.sessionID, { id: origin.sessionID, title, state: "idle", task: "" })
    await ask(openingOf({ sessionID: origin.sessionID, title, directory: info?.directory || origin.directory, recent: recentOf(messagesOf(messages)), others: others.filter((line) => !line.startsWith(`${origin.sessionID} `)).slice(0, 8), projects: projects.slice(0, 10), memory }, lang, scope, lists[scope]))
  }).catch(() => undefined)

  /** The session of the call or one of its subagents. */
  const mine = async (sessionID: string): Promise<boolean> => home.sessionID !== "" && (sessionID === home.sessionID || (await server.belongs?.(sessionID, home.sessionID).catch(() => false)) === true)

  /** Why the scope does not let this action through, for the butler. Null: it does. */
  async function refusal(action: ButlerAction): Promise<string | null> {
    if (!lists[scope].has(action.type)) {
      const other: Scope = scope === "session" ? "global" : "session"
      if (scope === "session" && lists[other].has(action.type)) {
        outside = true
        return `[failed] NOT done: "${action.type}" is not an action of a call about one session${GO_GLOBAL}`
      }
      return `[failed] NOT done: "${action.type}" is not an action of this call (the person's settings leave it out)`
    }
    if (scope !== "session") return null
    const waiting = action.type === "permission" || action.type === "answer" ? known.get(action.id) : undefined
    // `scope` names the session to stay in: only the one the person has on the screen.
    const named = waiting ? waiting.sessionID : "session" in action && action.session ? action.session : ""
    if (named === "" || (action.type === "scope" && named === deps.screen?.()) || (await mine(named))) return null
    outside = true
    return `[failed] NOT done: that is another session, and this call is only about ${home.sessionID}${GO_GLOBAL}`
  }

  /** Changes what the call is about. The sentence for the person, or null when there is no such session (nothing changes). */
  async function moveTo(to: Scope, sessionID?: string): Promise<string | null> {
    let title = ""
    if (to === "session") {
      const id = sessionID || deps.screen?.() || home.sessionID
      const info = id === "" ? null : await server.info(id).catch(() => null)
      if (!info) return null
      home = { sessionID: id, directory: info.directory || (id === home.sessionID ? home.directory : "") }
      title = info.title
      if (!board.has(id)) board.set(id, { id, title, state: "idle", task: "" })
    }
    scope = to
    offer = undefined
    // A question that waited belongs to what the call was about. One of another session is read again if the call goes back to global.
    held.clear()
    if (to === "session") for (const k of [...known.values()]) if (!(await mine(k.sessionID))) forget(k)
    const [others, projects, recent] = await Promise.all([
      to === "global" ? soft(() => listed("", 9), [], OPENING_EXTRA_MS) : [],
      to === "global" ? soft(server.projects && (() => server.projects!("")), [], OPENING_EXTRA_MS) : [],
      to === "session" ? soft(async () => recentOf(messagesOf(await server.messages(home.sessionID))), "", OPENING_EXTRA_MS) : "",
    ])
    news.push(movedOf(to, lists[to], { ...home, title, recent, others: others.filter((line) => !line.startsWith(`${home.sessionID} `)).slice(0, 8), projects: projects.slice(0, 10) }))
    record.push(to === "global" ? "the call went global" : `the call stayed in the session ${clipLine(title, 60) || home.sessionID}`)
    return movedLine(lang, to, title)
  }

  /** The person now looks at another session than the one of the call: asked once per change, only while they talk. */
  async function screenChange(): Promise<{ readonly sessionID: string; readonly title: string } | undefined> {
    const seen = deps.screen?.() ?? ""
    if (scope !== "session" || seen === "" || !lists.session.has("scope")) return undefined
    if (seen === home.sessionID) followAsked = ""
    if (seen === home.sessionID || seen === followAsked || (await mine(seen))) return undefined
    const info = await soft(() => server.info(seen), null, OPENING_EXTRA_MS)
    return info ? { sessionID: seen, title: info.title } : undefined
  }

  const working = (sent: Sent): Sent => {
    board.set(sent.sessionID, { id: sent.sessionID, title: sent.title, state: "working", task: sent.text })
    jobs.set(sent.sessionID, (jobs.get(sent.sessionID) ?? 0) + 1)
    return sent
  }
  const full = (target?: string): boolean => jobs.size >= MAX_BUSY && !(target !== undefined && jobs.has(target))
  const FULL = { line: `[failed] ${MAX_BUSY} sessions are already at work: wait for one to end`, look: true }

  /** What a model may see of a permission or an order: with no secret, and shortened without losing a danger. Undefined: no redaction, nothing. */
  const shown = (line: string): string | undefined => {
    const clean = deps.redact?.(line)
    return clean === undefined || clean.length <= SHOWN_MAX ? clean : shorten(clean, SHOWN_MAX)
  }
  const shownLine = (a: Ask): string => {
    const line = shown(a.line)
    const message = a.message ? deps.redact?.(a.message) : undefined
    return `${line ?? `${partsOf(a.line).action || "request"} (details hidden: no redaction)`}${message ? ` (${message})` : ""}`
  }
  const askMeta = (k: Known): AskMeta => ({ id: k.id, tag: "permission", essential: k.read?.essential ?? "", again: k.read?.again ?? "" })
  /** The permission is the open question from now on. The one it takes the place of is owed another turn. */
  function openAsk(k: Known): void {
    if (current && current.known.id !== k.id && current.known.kind === "permission" && known.has(current.known.id) && current.known.told < 2) current.known.owed = true
    current = { known: k, at: deps.now(), turn: turnNo, unread: false }
  }
  /** It no longer waits. If it was only missing from one read of the list, it is a new one when it comes back. */
  const forget = (k: Known): void => {
    known.delete(k.id)
    if (current?.known.id === k.id) current = undefined
  }
  const settle = (k: Known): void => {
    settledIds.add(k.id)
    forget(k)
  }
  /** The person's words are a clear yes to that question: said after it was heard, in its minute. */
  const yesTo = (hold: Hold, words: string): boolean => (answer === undefined ? isYes(words, hold.soft) : answer !== null && answer.ask === hold.id && answer.read && isYes(answer.words, hold.soft))

  const orderKey = (kind: string, where: string, text: string): string => `${kind}|${where}|${text.toLowerCase().replace(/\s+/g, " ").trim()}`
  const heldLine = (id: string, risks: readonly string[], reason: string): string =>
    `[held] id ${id}: NOT carried out, it looks risky (${risks.join(", ") || "reviewed"}): ${reason}. Tell the person what it would do and ask. Only after their next words are a clear yes: {"type":"confirm","id":"${id}"}.`

  /**
   * Risky orders only (core/voice/risk.ts): the advisor reviews them once before they go out. An order is held back when the
   * advisor objects, does not answer in time, or is off; it goes out only when the person's words of the turn after the hold
   * are a clear yes and the butler confirms it by id (or repeats that very order). Null: carry it out. Ordinary orders never get here with a risk, so
   * they never wait. In a plan step nobody spoke (`words` is ""): a held order stays held.
   */
  async function gate(action: ButlerAction, kind: string, where: string, text: string, words: string, risks = risksOf(text)): Promise<{ line: string; look: true } | null> {
    if (risks.length === 0) return null
    const key = orderKey(kind, where, text)
    if (key === cleared) {
      cleared = ""
      return null
    }
    const hold = held.get(key)
    if (hold && !live(hold)) held.delete(key)
    else if (hold) {
      if (words !== "" && hold.turn < turnNo && yesTo(hold, words)) {
        held.delete(key)
        return null
      }
      holdToAsk = hold
      return { line: heldLine(hold.id, risks, hold.reason), look: true }
    }
    const other = [...held.values()].find((h) => live(h) && h.turn === turnNo)
    if (other) return { line: `[failed] NOT carried out: it looks risky too (${risks.join(", ")}) and ${other.id} already waits for the person's yes. They are asked one at a time: send this one again after that`, look: true }
    // The advisor sees it whole or shortened with every danger kept, and a permission with no secret.
    const reviewed = kind === "permission" ? (shown(text) ?? "(details hidden: no redaction)") : text
    let verdict: { ok: boolean; reason: string } | null = null
    if (server.review) {
      let timer: ReturnType<typeof setTimeout> | undefined
      verdict = await Promise.race([server.review(home.sessionID, { kind, text: reviewed, risks, asked: asked.slice(-3), yes: words !== "" && isYes(words), ...(backAsked !== "" ? { question: backAsked } : {}) }).catch(() => null), new Promise<null>((done) => (timer = setTimeout(() => done(null), deps.reviewMs ?? REVIEW_MS)))])
      clearTimeout(timer)
    }
    if (verdict?.ok) return null
    const reason = verdict ? verdict.reason || "the advisor objects" : server.review ? "the advisor did not answer in time" : "the advisor is off"
    const id = `h${++holds}`
    // One at a time: an older order nobody answered gives way, and a permission that was being asked waits for its next turn.
    held.clear()
    if (current?.known.kind === "permission") {
      if (current.known.told < 2) current.known.owed = true
      current = undefined
    }
    holdToAsk = { id, turn: turnNo, askedAt: deps.now(), reason, action, soft: risks.every((r) => r === "touches credentials"), line: shorten(deps.redact?.(text) ?? "", 120, spanish) }
    held.set(key, holdToAsk)
    return { line: heldLine(id, risks, reason), look: true }
  }

  /** Carries one action out. The line for the butler; `sent` when a session got work; `look` when the butler must read it now. */
  async function act(action: ButlerAction, words: string): Promise<{ line: string; sent?: Sent; look?: boolean; hangUp?: boolean }> {
    const no = await refusal(action)
    if (no !== null) return { line: no, look: true }
    const target = "session" in action && action.session ? action.session : home.sessionID
    if (target === "" && (action.type === "send" || action.type === "watch" || action.type === "model")) return { line: "[failed] this call has no session of its own: name the session (see [sessions]) or open one with new_session", look: true }
    switch (action.type) {
      case "send": {
        const info = await server.info(target)
        if (!info) return { line: `[failed] there is no session ${target}`, look: true }
        if (full(target)) return FULL
        const stop = await gate(action, "send", target, action.text, words)
        if (stop) return stop
        return { line: `[done] sent to ${target}`, sent: working({ sessionID: target, directory: info.directory || home.directory, title: info.title, text: action.text }) }
      }
      case "watch": {
        const info = await server.info(target)
        if (!info) return { line: `[failed] there is no session ${target}`, look: true }
        if (jobs.has(target)) return { line: `[done] ${target} is already followed` }
        if (full()) return FULL
        const active = await server.active()
        if (active === null) return { line: "[failed] it is not possible to know what is running", look: true }
        if (!active.has(target)) return { line: `[session ${target}] not working now\n${recentOf(messagesOf(await server.messages(target)), 3) || "(empty)"}`, look: true }
        return { line: `[done] following ${target}`, sent: working({ sessionID: target, directory: info.directory || home.directory, title: info.title, text: "", watch: true }) }
      }
      case "new_session": {
        if (full()) return FULL
        const directory = action.directory ? action.directory.replace(/^~(?=\/|$)/, homedir()) : (home.sessionID === "" ? "" : (await server.info(home.sessionID))?.directory) || home.directory
        if (directory === "") return { line: "[failed] there is no folder to take: give one from the projects list", look: true }
        if (!isAbsolute(directory) || !existsSync(directory)) return { line: `[failed] the folder ${directory} does not exist`, look: true }
        if (action.model && !(await server.models(action.model)).includes(action.model)) return { line: `[failed] there is no model ${action.model}`, look: true }
        const title = action.title ?? action.text.slice(0, 60)
        const stop = await gate(action, "new_session", directory, `${title}\n${action.text}`, words)
        if (stop) return stop
        const id = await server.create({ title, directory, ...(action.model ? { model: action.model } : {}) })
        if (!id) return { line: "[failed] the session could not be created", look: true }
        return { line: `[done] new session ${id} in ${directory}`, sent: { ...working({ sessionID: id, directory, title, text: action.text }), created: true } }
      }
      case "model": {
        if (!(await server.models(action.model)).includes(action.model)) return { line: `[failed] there is no model ${action.model}`, look: true }
        if (!(await server.setModel(target, action.model))) return { line: `[failed] the model of ${target} did not change`, look: true }
        // Accepted is not changed: read it back, and let the butler speak only after it knows.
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
        const found = await soft(server.memory && (() => server.memory!({ sessionID: home.sessionID, directory: home.directory, title: board.get(home.sessionID)?.title ?? "", query: action.query })), "", OPENING_EXTRA_MS)
        return { line: `[memory] ${found ? `(data)\n${found}` : "nothing found"}`, look: true }
      }
      case "look":
        return { line: `[session ${target}] ${(await server.active())?.has(target) ? "working" : "not working"}\n${recentOf(messagesOf(await server.messages(target)), 4) || "(empty)"}`, look: true }
      case "stop":
        return (await server.stop(target)) ? { line: `[done] ${target} was stopped` } : { line: `[failed] ${target} was not running` , look: true }
      case "permission": {
        const p = known.get(action.id)
        if (!p || p.kind !== "permission" || p.told === 0) return { line: `[failed] no permission ${action.id} was read out to the person`, look: true }
        if (action.allow && p.screenOnly) return { line: "[failed] that permission is only for the screen", look: true }
        // The person's yes to the held question about this very permission was checked where it was released.
        if (action.allow && cleared !== orderKey("permission", p.id, p.line)) {
          // A yes the code understands, said after this permission was read out and heard. When it cannot tell (another language, a mangled
          // word) the butler's judgement of the person's own words counts only for an ordinary permission, in the turn right after it was
          // read out; never when the code sees a doubt, a condition or a no, and never for what is delicate.
          const to = answer === undefined ? (current?.known.id === p.id && !current.unread ? words : "") : answer?.ask === p.id && answer.read ? answer.words : ""
          const open = current?.known.id === p.id && deps.now() - current.at <= ASK_TTL_MS
          const verdict = to === "" ? "unsure" : verdictOf(to)
          const judged = verdict === "unknown" && !isDelicate(p.line, p.forced === true) && turnNo === current!.turn + 1
          if (!open || (verdict !== "yes" && !judged)) {
            askAgain = p
            return { line: `[failed] not allowed: a yes counts only when it is clear, for the last permission read out, said after hearing it and within a minute. apex is asking about ${p.id} again itself`, look: false }
          }
        }
        const risks = [...new Set([...permissionRisks(p.line), ...risksOf(p.message ?? "")])]
        const stop = action.allow ? await gate(action, "permission", p.id, p.line, words, risks) : null
        if (stop) return stop
        if (!(await server.allow(p.sessionID, p.id, action.allow))) {
          settle(p)
          // Answered on the screen first (or gone): not an error, the person just hears that it is settled.
          return { line: "[done] that permission was already answered, probably on the screen: tell the person it is settled", look: true }
        }
        settle(p)
        return { line: `[done] permission ${action.allow ? "allowed once" : "denied"}` }
      }
      case "answer": {
        const q = known.get(action.id)
        if (!q || q.kind !== "question" || q.told === 0) return { line: `[failed] there is no question ${action.id}`, look: true }
        if (!(await server.answer(q.sessionID, q.id, action.answer))) return { line: "[failed] the answer does not fit the question's fields, or it is no longer waiting", look: true }
        settle(q)
        return { line: "[done] answered" }
      }
      case "confirm": {
        const [key, hold] = [...held].find(([, h]) => h.id === action.id) ?? []
        if (key === undefined || !hold || !live(hold) || hold.turn >= turnNo) return { line: `[failed] no order ${action.id} waits for a yes`, look: true }
        if (!yesTo(hold, words)) {
          holdToAsk = hold
          return { line: "[failed] the person's words are not a clear yes to that question: ask again", look: true }
        }
        held.delete(key)
        cleared = key
        const out = await act(hold.action, words)
        cleared = ""
        return out
      }
      case "scope": {
        if (action.to === scope && (scope === "global" || target === home.sessionID)) return { line: `[done] the call is already in mode ${scope}`, look: true }
        // Only the person changes it: with their own words of this turn, or with a yes to the question apex asks now.
        if (words === "") return { line: "[failed] nobody asked for that aloud just now: the call stays as it is", look: true }
        const info = action.to === "session" ? await server.info(target || deps.screen?.() || "").catch(() => null) : undefined
        if (info === null) return { line: "[failed] there is no such session to stay in", look: true }
        if (askedScope(words)?.to === action.to) {
          moved = (await moveTo(action.to, action.session)) ?? ""
          return { line: moved === "" ? "[failed] the call stays as it was" : `[done] the call is now in mode ${action.to}. Go on with the rest of what they asked, if there was any; else {"say":""}`, look: true }
        }
        offerNow = { to: action.to, ...(action.session ? { sessionID: action.session } : {}), title: info?.title ?? "" }
        return { line: "[waiting] apex asks the person whether to change what the call is about" }
      }
      case "hang_up":
        return { line: "[done] hanging up", hangUp: true }
      case "agent":
      case "automations":
      case "automation_create":
      case "automation_delete":
      case "handoff": {
        if (!server.extra) return { line: "[failed] that is not available on this call", look: true }
        // Creating or deleting a standing order goes through the same review as any risky order: it is held until the person's clear yes.
        if (action.type === "automation_create" || action.type === "automation_delete") {
          // What acts later with nobody there, again and again, always goes through it, whatever its words say; and never out of a step nobody asked aloud.
          if (words === "") return { line: "[failed] nobody asked for that aloud just now: ask the person first", look: true }
          const when = action.type === "automation_create" ? Object.entries(action.when).map(([k, v]) => `${k} ${v}`).join() : ""
          const order = action.type === "automation_delete" ? `delete the automation ${action.id}` : `${action.name} (${when}): ${action.prompt}`
          const stop = await gate(action, action.type, action.type === "automation_delete" ? action.id : `${action.session ?? home.sessionID}`, order, words, [...new Set(["leaves a standing order", ...risksOf(order)])])
          if (stop) return stop
        }
        const out = await server.extra.run(action, { origin: home.sessionID, words })
        return { line: out.line, look: true, ...(out.hangUp ? { hangUp: true } : {}) }
      }
    }
  }

  /** One answer of the butler carried out, lookups included. `words` is "" when nobody spoke. */
  const run = (words: string, prompt: () => string, heard = true, to?: SpokenAnswer | null): Promise<TurnResult | null> =>
      inTurn(async () => {
        await ready
        answer = to
        holdToAsk = undefined
        askAgain = undefined
        offerNow = undefined
        outside = false
        moved = ""
        let follow: Awaited<ReturnType<typeof screenChange>>
        if (words !== "") {
          turnNo++
          // The person may change language in the middle of the call: apex's own lines follow.
          lang = spokenLanguage(words, lang)
          spanish = /^es\b/i.test(lang)
          record.push(`person said (machine transcription, may be misheard): ${clipLine(words, 400)}`)
          asked.push(clipLine(words, 300))
          if (asked.length > 6) asked.shift()
        }
        for (const [key, h] of held) if (!live(h)) held.delete(key)
        const sent: Sent[] = []
        let hangUp = false
        let then: string | undefined
        const result = (say: string, ask?: AskMeta): TurnResult => ({ say, sent, hangUp, ...(then !== undefined && sent.length > 0 ? { then } : {}), ...(ask ? { ask } : {}) })
        /** The permission these words were said about, if any: while it is not settled, the call must end in its question again. */
        const about = words !== "" && current?.known.kind === "permission" && !current.known.screenOnly && (to === undefined ? current.turn === turnNo - 1 : to?.ask === current.known.id) ? current.known : undefined
        /** What the person hears at the end of the turn. A question that a yes would answer is worded, or closed, by apex. */
        const ending = (raw: string): TurnResult => {
          const say = `${moved} ${raw}`.trim()
          /** All but the question itself must be heard; when there is no more than the question, most of it. */
          const asking = (id: string, line: string): TurnResult => {
            const start = sentenceStart(line, line.length - 1)
            return result(line, { id, tag: "order", essential: line.slice(0, start > 0 ? start : Math.ceil(line.length * 0.66)).trim(), again: line })
          }
          if (askAgain) {
            openAsk(askAgain)
            return result(said(moved, askAgain.read?.again), askMeta(askAgain))
          }
          if (holdToAsk) {
            const hold = holdToAsk
            hold.turn = turnNo
            hold.askedAt = deps.now()
            const short = shortSay(say)
            const line = said(short.includes("?") ? short : `${short} ${HELD_SAY[spanish ? 0 : 1](hold.line)}`.trim())
            return asking(hold.id, line)
          }
          if (about && known.has(about.id) && current?.known === about && sent.length === 0 && !hangUp && say.trim() !== "") {
            // The butler explained, or asked in its own words: the question that a yes answers is apex's.
            openAsk(about)
            const told = withoutQuestions(shortSay(say, 250))
            return result(said(told, about.read?.again), askMeta(about))
          }
          if (words !== "" && heard && !hangUp && moved === "") {
            // Something out of the scope, or the butler's own words for it: the question, and what its yes does, are apex's.
            if (!offerNow && scope === "session" && lists.session.has("scope") && sent.length === 0 && (outside || (/\bglobal\b/i.test(say) && say.includes("?")))) offerNow = { to: "global", title: "" }
            if (!offerNow && follow && say !== "" && !say.includes("?")) {
              offerNow = { to: "follow", ...follow }
              followAsked = follow.sessionID
            }
            if (offerNow) {
              const { to, sessionID, title } = offerNow
              offer = { id: `g${++offers}`, to, ...(sessionID ? { sessionID } : {}), turn: turnNo, askedAt: deps.now() }
              const told = withoutQuestions(shortSay(say, 300)) || (to === "global" && outside ? outsideLine(lang) : "")
              return asking(offer.id, said(told, scopeQuestion(lang, to, title)))
            }
          }
          return result(said(say))
        }
        if (words !== "") {
          // Decided by code, no model call: the end of the call, and the yes or no to an order that waits for one.
          if (hangUpOf(words) === "sure") {
            hangUp = true
            return result(said(BYE_SAY[spanish ? 0 : 1]))
          }
          // The scope: the plain words for it, and the answer to apex's question about it.
          const wanted = heard && lists[scope].has("scope") ? askedScope(words) : null
          const asked = offer
          offer = undefined
          const yes = asked !== undefined && turnNo - asked.turn <= 1 && deps.now() - asked.askedAt <= ASK_TTL_MS && (answer === undefined ? isYes(words) : answer !== null && answer.ask === asked.id && answer.read && isYes(answer.words))
          if (asked && yes) {
            const line = await moveTo(asked.to === "global" ? "global" : "session", asked.sessionID)
            if (line === null) return ending(notMovedLine(lang))
            // Going global was for something they wanted there: the butler goes on with it. The others were only the question.
            if (asked.to !== "global") return ending(line)
            moved = line
          } else if (asked && turnNo - asked.turn <= 1 && isNo(words)) {
            news.push("[done] the person said no: the call stays about what it was")
            // "No, tell it to stop" is a no and a request: only a bare no ends here.
            if (justNo(words)) return ending(stayLine(lang))
          } else if (wanted && wanted.how !== "mentioned") {
            const seen = deps.screen?.() ?? ""
            const same = wanted.to === scope && (scope === "global" || seen === "" || (await mine(seen)))
            if (scope === "session" && !same && wanted.to === "session") {
              // "Stay in this session" with another one on the screen: which one is "this" is for them to say.
              const info = await server.info(seen).catch(() => null)
              if (info) {
                offerNow = { to: "follow", sessionID: seen, title: info.title }
                followAsked = seen
                return ending("")
              }
            }
            const line = same ? "" : await moveTo(wanted.to)
            if (line === null) return ending(notMovedLine(lang))
            if (wanted.how === "only") return ending(same ? alreadyLine(lang, scope) : line)
            moved = line
          }
          const waiting = [...held].filter(([, h]) => h.turn < turnNo).sort((a, b) => b[1].turn - a[1].turn)[0]
          if (waiting && yesTo(waiting[1], words)) {
            const [key, hold] = waiting
            held.delete(key)
            cleared = key
            const out = await act(hold.action, words)
            cleared = ""
            if (out.sent) {
              sent.push(out.sent)
              record.push(`work handed to a session (${clipLine(out.sent.title, 60) || out.sent.sessionID}): ${clipLine(out.sent.text, 300) || "followed only"}`)
            }
            if (holdToAsk || askAgain) return ending("")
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
          if (heard && hangUpOf(words) === "maybe" && !waiting && moved === "") {
            hangAsk = turnNo
            return result(said(HANG_ASK[spanish ? 0 : 1]))
          }
          follow = await screenChange()
        }
        let reply = await ask(prompt())
        // A refusal the butler cannot back up: sessions can try more than it sees.
        if (reply && words !== "" && heard && reply.actions.length === 0 && REFUSAL.test(reply.say) && !(scope === "session" && /\bglobal\b/i.test(reply.say))) reply = (await ask(scope === "session" ? TRY_IT_SESSION_NOTE : TRY_IT_NOTE, false)) ?? reply
        for (let round = 1; reply; round++) {
          then = reply.then ?? then
          holdToAsk = undefined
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
          // apex asks about a permission again by itself: no more talk about it is needed from the butler.
          if (!look || round >= MAX_ROUNDS || askAgain) {
            news.push(...back)
            return ending(look && holdToAsk ? "" : reply.say)
          }
          const waits: Hold | undefined = holdToAsk
          const next = await ask(back.join("\n"))
          // Work that was already sent is not sent twice by a fallback. A held order is never announced as sent.
          if (!next) return waits || moved !== "" || outside || offerNow ? ending(sent.length > 0 && !waits ? reply.say : "") : sent.length > 0 ? result(said(reply.say)) : null
          // The question about the held order comes with the next answer.
          if (waits && next.actions.length === 0) return ending(next.say)
          reply = next
        }
        // No usable answer. What the caller would do, send the words to the session, is wrong for words that were about the scope.
        return moved !== "" ? ending("") : null
      })

  const withoutQuestions = (say: string): string => say.split(/(?<=[.!?…])\s+/).filter((part) => !part.includes("?")).join(" ")
  const said = (raw: string, question = ""): string => {
    const say = `${shortSay(raw)} ${question}`.trim()
    backAsked = say.includes("?") ? say : ""
    if (say !== "") record.push(`the assistant told the person: ${clipLine(say, 300)}`)
    return say
  }

  const heard = (): string[] => {
    // About one session, the others the call had work in are not the butler's business: their results still reach the person.
    const list = boardOf([...board.values()].filter((l) => scope === "global" || l.id === home.sessionID))
    const waits = [...held.values()].filter(live).map((h) => `[waiting for a yes] ${h.id}: ${h.action.type} ${h.line}`)
    return [...news.splice(0), ...(list === "" ? [] : [list]), ...waits]
  }

  return {
    turn: (words, reading, spoken = true, hints = [], chat = [], to) => run(spoken ? words : "", () => turnOf(words, reading, heard(), spoken, hints, chat), spoken, to),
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
      // Of a session this call is no longer about: its permission stays on the screen.
      if (scope === "session" && !(await mine(sessionID))) return null
      const busy = (): boolean => (offer !== undefined && turnNo - offer.turn < 1 && deps.now() - offer.askedAt <= ASK_TTL_MS) || (current !== undefined && !current.unread && deps.now() - current.at <= ASK_TTL_MS) || [...held.values()].some((h) => live(h) && deps.now() - h.askedAt <= ASK_TTL_MS)
      /** What waits now. Anything known that is no longer there was answered on the screen. */
      const look = async (): Promise<Known[]> => {
        const [permissions, questions] = await Promise.all([server.permissions(sessionID), server.questions(sessionID)])
        const waiting = [...permissions.map((p) => ({ ...p, kind: "permission" as const })), ...questions.map((q) => ({ ...q, kind: "question" as const }))].filter((a) => !settledIds.has(a.id))
        for (const k of [...known.values()]) if (k.root === sessionID && !waiting.some((a) => a.id === k.id)) forget(k)
        for (const a of waiting) if (!known.has(a.id)) known.set(a.id, { ...a, root: sessionID, told: 0 })
        return waiting.map((a) => known.get(a.id)!)
      }
      /** One question at a time: the dangerous permissions first, then the others, then what is only told; last, one that had to give way. */
      const pick = (list: readonly Known[]): Known | undefined => {
        if (current?.unread && list.includes(current.known)) return current.known
        if (busy()) return undefined
        const fresh = list.filter((k) => k.told === 0)
        const aloud = fresh.filter((k) => k.kind === "permission" && !k.screenOnly)
        return aloud.find((k) => isDelicate(k.line, k.forced === true)) ?? aloud[0] ?? fresh[0] ?? list.find((k) => k.owed && k !== current?.known)
      }
      if (!pick(await look())) return null
      return inTurn(async () => {
        await ready
        // Again: a turn that ended meanwhile may have settled it.
        const next = closed ? undefined : pick(await look())
        if (!next) return null
        if (next.kind === "permission" && !next.screenOnly) {
          // apex reads it itself, always: what really runs, in which session, as voice.call.permissionReading says, with no secret and no
          // danger left out. The butler is told, without a model call: nobody waits for it.
          const title = (await server.info(next.sessionID).catch(() => null))?.title ?? ""
          next.read = readPermission(lang, { line: next.line, sessionTitle: title, reading: deps.reading?.() ?? "brief", redact: deps.redact ?? (() => undefined) })
          if (next.told === 0) news.push(`[permission] id ${next.id}${next.forced ? " (a guard rule asks)" : ""}, session ${next.sessionID}: ${shownLine(next)}. apex read it out and asked for the yes.`)
          next.told++
          next.owed = false
          openAsk(next)
          lastRead = next
          return said("", next.read.spoken)
        }
        next.told++
        lastRead = undefined
        const reply = await ask([...news.splice(0), `[${next.kind}] id ${next.id}${next.screenOnly ? " (screen only)" : ""}${next.forced ? " (a guard rule asks)" : ""}, session ${next.sessionID}: ${next.kind === "permission" ? shownLine(next) : (deps.redact?.(next.line) ?? next.line)}`].join("\n"))
        if (!reply || reply.say === "") return null
        // Actions are ignored here: nobody has answered yet.
        if (next.kind === "question") openAsk(next)
        return said(reply.say)
      })
    },

    lastAsk: () => (lastRead ? askMeta(lastRead) : undefined),
    unread(id) {
      if (current && (id === undefined || id === current.known.id)) current.unread = true
    },
    cutAsk() {
      news.push("[note] your question about a permission was cut off by the person's voice. They may have the request on their screen: a clear yes or no from them counts for it. If their words are neither, answer them in a few words: apex says the essentials and the question again after yours. If they say they already read it or ask you to skip it, say nothing and wait.")
    },
    about: () => ({ scope, ...home }),
    move: (to, sessionID) =>
      inTurn(async () => {
        await ready
        if (closed) return null
        const id = to === "session" ? sessionID || deps.screen?.() || home.sessionID : ""
        return to === scope && (to === "global" || id === home.sessionID) ? "" : moveTo(to, sessionID)
      }),
    canAnswer: (sessionID) => current?.known.kind === "permission" && current.known.sessionID === sessionID && known.has(current.known.id),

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
 * A directory without a project for the butler's session (2.4.30). OpenCode >= 2.6.0 has `POST /api/experimental/location/scratch`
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
 * (`parentID=null&archived=false`). Not apex's own hidden ones (metadata `apex…`: call butler, advisor, librarian, tour, forks).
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

export function liveButlerServer(model: () => string | readonly string[] | undefined, json: (directory: string) => ServerJson = serverJson, hooks: () => CallHooks = callHooks, agent: () => string | undefined = () => undefined, forcedOnScreen: () => boolean = () => false): ButlerServer {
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
        if (!ok(reply)) return false
        parents.set(at, text((reply!.body as { data?: Obj } | null)?.data?.parentID))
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
    // A list that could not be read is not an empty one: what waits would look settled.
    if (!ok(reply)) throw new Error("the list could not be read")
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
      const wanted = model()
      // No model named and an agent of the person's: the agent's own model applies.
      const ref = wanted === undefined ? undefined : chooseAdvisorModel(advisorCandidates(wanted, learned), learned, 0)
      // No project when OpenCode offers it (see scratchDirectory); the helper directory otherwise, and when the first try fails.
      const scratch = await scratchDirectory(call).catch(() => undefined)
      const own = agent()
      let id = ""
      // The person's agent first, then apex's own: a name OpenCode does not know must not leave the call without a butler.
      for (const name of own ? [own, BUTLER_AGENT_ID] : [BUTLER_AGENT_ID]) {
        for (const directory of scratch ? [scratch, home] : [home]) {
          const reply = await call("POST", "/api/session", {
            title: "apex · call",
            agent: name,
            location: { directory },
            metadata: { apexCall: true },
            // The default agent has no tools; a person's agent keeps its own permissions (and the guard's).
            ...(name === BUTLER_AGENT_ID ? { permissions: [{ action: "*", resource: "*", effect: "deny" }] } : {}),
            ...(ref && (name === BUTLER_AGENT_ID || wanted !== undefined) ? { model: modelRef(ref) } : {}),
          })
          id = ok(reply) ? text((reply!.body as { data?: Obj } | null)?.data?.id) : ""
          if (id !== "") break
        }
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
    belongs,
    async permissions(sessionID) {
      return (await waiting("/api/permission/request", sessionID)).map((p) => {
        const resources = Array.isArray(p.resources) ? p.resources.filter((r): r is string => typeof r === "string") : []
        return {
          id: text(p.id),
          sessionID: text(p.sessionID),
          // Whole: what is dangerous may be at the end. Whoever says it or sends it on shortens it (core/voice/permission-speech.ts).
          line: `${text(p.action)}: ${resources.join("; ")}`,
          ...(text(p.message) ? { message: cut(text(p.message), 300) } : {}),
          // A permission a guard rule forced to ask is read out and answered aloud like the others, unless `voice.call.forcedOnScreen` says screen only.
          ...(wasForced(text(p.sessionID), text(p.action), resources) ? (forcedOnScreen() ? { screenOnly: true } : { forced: true }) : {}),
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
