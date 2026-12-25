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
import { isAbsolute } from "node:path"
import { advisorCandidates, chooseAdvisorModel } from "./advisor-failover.js"
import { wasForced } from "./forced-ask.js"
import { ensureHelperDirectory, helpersDirectory } from "./helper-dir.js"
import { defaultStateFile, readState } from "./model-tiers.js"
import { serverJson, type ServerJson } from "./ui-server.js"
import { messagesOf, progressOf, settled } from "./voice/call.js"
import { boardOf, BRAIN_AGENT_ID, isYes, openingOf, parseBrain, recentOf, resumeOf, turnOf, type BoardLine, type BrainAction, type BrainReply } from "./voice/brain.js"

const ASK_POLL_MS = 250
const ASK_MAX_MS = 20_000
/** Lookups come back to the brain before it speaks: this many model calls per turn at most. */
const MAX_ROUNDS = 3
/** Sessions at work at the same time in one call: each one spends on its own. */
export const MAX_BUSY = 6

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
  models(query: string): Promise<string[]>
  sessions(query: string): Promise<string[]>
  stop(sessionID: string): Promise<boolean>
  /** Sessions running a turn right now. Null: unknown. */
  active(): Promise<ReadonlySet<string> | null>
  remove(sessionID: string): Promise<void>
}

export interface BrainDeps {
  readonly server: BrainServer
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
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
  close(): void
}

export function createBrain(deps: BrainDeps, origin: { sessionID: string; directory: string }, lang: string): Brain {
  const { server } = deps
  const news: string[] = []
  const known = new Map<string, Ask & { kind: "permission" | "question"; told: boolean }>()
  const board = new Map<string, BoardLine>()
  const jobs = new Map<string, number>()
  let session: string | null = null
  let closed = false
  let chain: Promise<unknown> = Promise.resolve()

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work)
    chain = next.catch(() => undefined)
    return next
  }

  async function ask(text: string): Promise<BrainReply | null> {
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
    const [info, messages, others] = await Promise.all([server.info(origin.sessionID), server.messages(origin.sessionID), listed("", 9).catch(() => [])])
    board.set(origin.sessionID, { id: origin.sessionID, title: info?.title ?? "", state: "idle", task: "" })
    await ask(openingOf({ sessionID: origin.sessionID, title: info?.title ?? "", directory: info?.directory || origin.directory, recent: recentOf(messagesOf(messages)), others: others.filter((line) => !line.startsWith(`${origin.sessionID} `)).slice(0, 8) }, lang))
  }).catch(() => undefined)

  const working = (sent: Sent): Sent => {
    board.set(sent.sessionID, { id: sent.sessionID, title: sent.title, state: "working", task: sent.text })
    jobs.set(sent.sessionID, (jobs.get(sent.sessionID) ?? 0) + 1)
    return sent
  }
  const full = (target?: string): boolean => jobs.size >= MAX_BUSY && !(target !== undefined && jobs.has(target))
  const FULL = { line: `[failed] ${MAX_BUSY} sessions are already at work: wait for one to end`, look: true }

  /** Carries one action out. The line for the brain; `sent` when a session got work; `look` when the brain must read it now. */
  async function act(action: BrainAction, words: string): Promise<{ line: string; sent?: Sent; look?: boolean; hangUp?: boolean }> {
    const target = "session" in action && action.session ? action.session : origin.sessionID
    switch (action.type) {
      case "send": {
        const info = await server.info(target)
        if (!info) return { line: `[failed] there is no session ${target}`, look: true }
        if (full(target)) return FULL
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
        const directory = action.directory ? action.directory.replace(/^~(?=\/|$)/, homedir()) : (await server.info(origin.sessionID))?.directory || origin.directory
        if (!isAbsolute(directory) || !existsSync(directory)) return { line: `[failed] the folder ${directory} does not exist`, look: true }
        if (action.model && !(await server.models(action.model)).includes(action.model)) return { line: `[failed] there is no model ${action.model}`, look: true }
        const title = action.title ?? action.text.slice(0, 60)
        const id = await server.create({ title, directory, ...(action.model ? { model: action.model } : {}) })
        if (!id) return { line: "[failed] the session could not be created", look: true }
        return { line: `[done] new session ${id} in ${directory}`, sent: working({ sessionID: id, directory, title, text: action.text }) }
      }
      case "model": {
        if (!(await server.models(action.model)).includes(action.model)) return { line: `[failed] there is no model ${action.model}`, look: true }
        return (await server.setModel(target, action.model)) ? { line: `[done] ${target} now uses ${action.model}` } : { line: `[failed] the model of ${target} did not change`, look: true }
      }
      case "models":
        return { line: `[models]\n${(await server.models(action.query)).slice(0, 25).join("\n") || "(none)"}`, look: true }
      case "sessions":
        return { line: `[sessions] id | title | folder\n${(await listed(action.query, 15)).join("\n") || "(none)"}`, look: true }
      case "look":
        return { line: `[session ${target}] ${(await server.active())?.has(target) ? "working" : "not working"}\n${recentOf(messagesOf(await server.messages(target)), 4) || "(empty)"}`, look: true }
      case "stop":
        return (await server.stop(target)) ? { line: `[done] ${target} was stopped` } : { line: `[failed] ${target} was not running` , look: true }
      case "permission": {
        const p = known.get(action.id)
        if (!p || p.kind !== "permission" || !p.told) return { line: `[failed] no permission ${action.id} was read out to the person`, look: true }
        if (action.allow && p.screenOnly) return { line: "[failed] that permission is only for the screen", look: true }
        if (action.allow && !isYes(words)) return { line: "[failed] the person's words are not a clear yes: ask again", look: true }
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
      case "hang_up":
        return { line: "[done] hanging up", hangUp: true }
    }
  }

  /** One answer of the brain carried out, lookups included. `words` is "" when nobody spoke. */
  const run = (words: string, prompt: () => string, heard = true): Promise<TurnResult | null> =>
      inTurn(async () => {
        await ready
        let reply = await ask(prompt())
        const sent: Sent[] = []
        let hangUp = false
        let then: string | undefined
        const result = (say: string): TurnResult => ({ say, sent, hangUp, ...(then !== undefined && sent.length > 0 ? { then } : {}) })
        for (let round = 1; reply; round++) {
          then = reply.then ?? then
          const back: string[] = []
          let look = false
          for (const action of reply.actions) {
            if (closed) return null
            // Nobody spoke: a yes or an answer in the person's name cannot come out of that.
            const out = words === "" && (action.type === "permission" || action.type === "answer") ? (heard ? { line: "[failed] the person has not answered", look: false } : { line: "[failed] the person's own words did not come through, only the voice model's reading: this cannot be answered by voice, tell them to answer it on the screen", look: true }) : await act(action, words)
            if (out.sent) sent.push(out.sent)
            if (out.hangUp) hangUp = true
            if (out.look) look = true
            back.push(out.line)
          }
          if (!look || round >= MAX_ROUNDS) {
            news.push(...back)
            return result(reply.say)
          }
          const next = await ask(back.join("\n"))
          // Work that was already sent is not sent twice by a fallback.
          if (!next) return sent.length > 0 ? result(reply.say) : null
          reply = next
        }
        return null
      })

  const heard = (): string[] => {
    const list = boardOf([...board.values()])
    return [...news.splice(0), ...(list === "" ? [] : [list])]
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

    close() {
      closed = true
      if (session !== null) void server.remove(session)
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

export function liveBrainServer(model: () => string | readonly string[], json: (directory: string) => ServerJson = serverJson): BrainServer {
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
      const reply = await call("POST", "/api/session", {
        title: "apex · call",
        agent: BRAIN_AGENT_ID,
        location: { directory: home },
        metadata: { apexCall: true },
        // On top of the agent's own: a person's global `allow` must not hand it tools.
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
        ...(ref ? { model: modelRef(ref) } : {}),
      })
      const id = ok(reply) ? text((reply!.body as { data?: Obj } | null)?.data?.id) : ""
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
    models: allModels,
    async sessions(query) {
      const reply = await call("GET", `/api/session?limit=100${query ? `&search=${encodeURIComponent(query)}` : ""}`)
      if (!ok(reply)) return []
      return listOf(reply!.body)
        .filter((s) => text(s.parentID) === "" && !(isObj(s.time) && s.time.archived))
        .map((s) => `${text(s.id)} | ${cut(text(s.title), 80)} | ${isObj(s.location) ? text(s.location.directory) : ""}`)
    },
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
