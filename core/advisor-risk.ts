/**
 * Apex Advisor: which calls the advisor may allow only with the person's own words, and the check of those words, in code.
 *
 * Nothing marks for certain what the person typed (core/person-words.ts), so text that only MAY be theirs must never be enough for
 * a call that destroys, publishes, deploys, uploads, touches credentials or writes to other people. The prompt says so
 * (core/advisor-agent.ts); this module holds the advisor to it: an `allow` for such a call stands only when the advisor quotes
 * a `[user]` line that is really there. Anything else becomes `defer`, never `deny`.
 *
 * What is risky is for the risk classes to say (core/risk-classes.ts), in every mode: a class that only reports, or is `off`, asks
 * nothing by itself, but still needs the quote when something else asked. Only what no class looks at is named here.
 *
 * It reads nothing but the home folder's name.
 */

import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import { defuseLabels } from "./activity.js"
import type { AdvisorDecision } from "./advisor-session.js"
import type { PersonMessage } from "./advisor-session.js"
import type { Approval } from "./own-answers.js"
import { classesOf, ONE_USE_CLASSES, riskMarkOf, type RiskClassId } from "./risk-mark.js"
import { messagingVerb } from "./risk-mcp.js"
import { outboundForms } from "./risk-shell.js"
import { GAP, shellRuns } from "./risk-shell-words.js"

export interface RiskRequest {
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata?: Record<string, unknown>
}

/**
 * What each class does, for the person: the clearest word first, since a call may fall in several. Without a line, a class needs no quote:
 * in `outside-project` and `mcp-unknown` the advisor judges whether the call is harmless.
 */
const NEEDS_QUOTE: readonly (readonly [RiskClassId, string])[] = [
  ["opencode-api", "can act on OpenCode in your name, or reads its password"],
  ["publish-push", "publishes"],
  ["deploy", "deploys"],
  ["upload-exfil", "sends data out"],
  ["credentials", "touches credentials"],
  ["external-messaging", "writes to other people"],
  ["destructive-shell", "destroys or stops something"],
  ["remote-code", "runs code from the network"],
  ["mcp-write", "changes something in another service"],
  ["opaque-shell", "OpenCode could not parse it"],
]

/** A command that is one kill and nothing else. */
const ONLY_KILL = /^\s*(?:\S*\/)?p?kill\s[^;&|`$()<>\n]*$/
/** apex read in /proc that every process a kill hits was launched by this session tree (core/process-context.ts). */
const ownProcesses = (processes: string): boolean =>
  /launched by THIS conversation's tree/.test(processes) &&
  !/CRITICAL|ANOTHER conversation|not opencode-launched|other system user|origin unknown|ALL user processes|own shell group|… and \d+ more/.test(processes)

/** OpenCode's own tools whose name is not what they do. */
const BUILT_IN: ReadonlySet<string> = new Set("shell external_directory read edit write patch apply_patch multiedit webfetch websearch glob grep list question skill task subagent todowrite todoread execute".split(" "))
const SECRET_WORD = /(?:^|[^a-z])(?:secrets?|credentials?|cred|passwords?|tokens?|api_?key)(?![a-z])/

/** Tools whose name has such a word and that hand over no secret: they count tokens, or list apex's credentials by name. */
const NO_SECRET = /(?:count|estimate|usage)_?tokens?(?![a-z])|tokens?_?(?:count|estimate|usage)(?![a-z])|^apex_cred_(?:proxy_)?(?:list|close)$/

/** What no risk class looks at: a tool that reads secrets, and a plugin's tool that writes to people. */
function unclassed({ action }: RiskRequest): string | undefined {
  if (BUILT_IN.has(action)) return undefined
  const name = action.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
  if (SECRET_WORD.test(name.replace(NO_SECRET, " "))) return "touches credentials"
  // `browse_send_keys` types in a page.
  return !name.includes("keys") && messagingVerb(action) ? "writes to other people" : undefined
}

/**
 * Why this request needs the person's own words, or undefined. `event` is the permission event, which carries its classifier (core/risk-mark.ts);
 * `processes` is the block of core/process-context.ts.
 */
export function riskOf(event: RiskRequest, processes = ""): string | undefined {
  // Whose process a kill hits is a fact apex read, not something a message says.
  const mine = event.action === "shell" && ownProcesses(processes)
  const resources = mine ? event.resources.filter((command) => !ONLY_KILL.test(command)) : event.resources
  try {
    const classes = classesOf(event, resources)
    if (classes === undefined) return "was not checked for risks"
    for (const [id, what] of NEEDS_QUOTE) if (classes.includes(id)) return what
    return unclassed(event)
  } catch {
    return "could not be checked for risks"
  }
}

/** An allow of these stands for no other call, whoever gave it. */
const NO_REPEAT: readonly RiskClassId[] = ["opencode-api", ...ONE_USE_CLASSES]
/** Commands that only prepare the one that matters. */
const SETS_UP = /^(?:cd|pushd|popd|echo|printf|true|:|export|set|sleep|wait|test|\[)(?:\s|$)/

/** Where a call runs. */
export interface Place {
  readonly project: string
  /** The folders outside the project that OpenCode asked about for this same call (core/own-answers.ts): its `workdir`, and what it names. */
  readonly outside: readonly string[]
}

/** A path that is known only when the command runs: a variable, a substitution, braces, another user's home. */
const OPEN_PATH = /[$`]|^~[^/]|\{(?!\}$)|[<>]\(/
const within = (folder: string, path: string): boolean => path.startsWith(folder.endsWith("/") ? folder : `${folder}/`)

/**
 * The folders outside the project that a shell call reaches, or undefined when that cannot be told. By what the command says, without
 * following links.
 */
function reaches(commands: readonly string[], { project, outside: asked }: Place): string[] | undefined {
  const found = new Set<string>()
  let cwd = resolve(project)
  const at = (path: string): string => resolve(cwd, path.replaceAll(GAP, " ").replace(/^~(?=\/|$)/, homedir()))
  for (const command of commands) {
    for (const { form, outer, writes } of shellRuns(command)) {
      if (outer) {
        // Its targets come from another command.
        if (/(?:^|\s)xargs(?:\s|$)/.test(form)) return undefined
        continue
      }
      const [name = "", ...words] = form.split(" ")
      if (name === "xargs") return undefined
      const paths = [...words.map((word) => (word.startsWith("-") ? (/[/~].*$/.exec(word)?.[0] ?? "") : word.replace(/^[\w-]+=/, ""))), ...writes].filter((word) => word !== "")
      if (paths.some((path) => OPEN_PATH.test(path))) return undefined
      if (name === "cd" || name === "pushd") {
        if (paths.length !== 1 || words.includes("-")) return undefined
        cwd = at(paths[0]!)
        continue
      }
      if (name === "popd") return undefined
      if (SETS_UP.test(form) && writes.length === 0) continue
      if (cwd !== resolve(project) && !within(resolve(project), cwd)) found.add(cwd)
      for (const path of paths) if (!within(resolve(project), at(path))) found.add(dirname(at(path)))
    }
  }
  for (const folder of asked.map((one) => one.replace(/(.)\/\*$/, "$1"))) if (![...found].some((known) => known === folder || within(known, folder))) found.add(folder)
  // The whole disk, a whole home, or a command OpenCode could not read: too wide to stand for another call.
  return [...found].some((folder) => folder === "/" || folder === "/*" || folder === "*" || folder === homedir() || within(folder, homedir())) ? undefined : [...found].sort()
}

/**
 * The kind of a risky call: its classes, its program (`rm`) or tool, and the folders outside the project it reaches. The person's own allow
 * of one stands for the next of the same kind (core/own-answers.ts). Undefined when an allow is for that call alone, or the person always
 * answers.
 */
export function kindOf(event: RiskRequest, place: Place): string | undefined {
  try {
    const classes = classesOf(event, event.resources) ?? []
    if (classes.some((id) => NO_REPEAT.includes(id)) || riskMarkOf(event)?.route === "person" || unclassed(event)) return undefined
    const risky = NEEDS_QUOTE.map(([id]) => id).filter((id) => classes.includes(id))
    if (risky.length === 0) return undefined
    const programs = event.action === "shell" ? event.resources.flatMap(outboundForms).filter((form) => !SETS_UP.test(form)).map((form) => form.split(" ")[0]!.replace(/^.*\//, "")) : [event.action]
    const folders = event.action === "shell" ? reaches(event.resources, place) : []
    if (programs.length === 0 || folders === undefined) return undefined
    return [risky.join("+"), [...new Set(programs)].sort().join("+"), ...folders].join(" ")
  } catch {
    return undefined
  }
}

/** One spelling for what the advisor was shown and what it quotes back. A question keeps its mark: quoted without it, it is not one. */
const flat = (text: string): string =>
  defuseLabels(text)
    .normalize("NFC")
    .replace(/[“”«»„]/g, '"')
    .replace(/[‘’´`]/g, "'")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/^[\s"'¡]+|[\s"'.…!]+$/g, "")

/** A point after one of these ends no sentence: an abbreviation, or a "no" that belongs to what follows it ("Do not. Push now."). */
const NO_END =
  /(?:^|[\s("'“«¿¡])(?:e\.g|i\.e|etc|vs|approx|aprox|p\. ?ej|ej|no|nope|not|cannot|never|stop|wait|hold (?:on|off)|not yet|\w+n['’]t|(?:not|\w+n['’]t) do (?:it|this|that|anything)|nunca|jamás|tampoco|espera|para|(?:todavía|aún|ahora|mejor) no|no (?:lo|la|los|las|se) \p{L}+|no hagas (?:nada|eso|esto)|nada de eso|ni hablar)["'»”’)]*\s*[.!?…]+["'»”’)]*$/iu

/** What closes each quotation mark. A single one closes only at the end of a word: `don't` has none. */
const CLOSES: Readonly<Record<string, () => RegExp>> = {
  '"': () => /"/g,
  "“": () => /[”"]/g,
  "„": () => /[“”"]/g,
  "«": () => /»/g,
  "‘": () => /['’](?![\p{L}\p{N}])/gu,
  "'": () => /['’](?![\p{L}\p{N}])/gu,
}
const WORD = /[\p{L}\p{N}]/u

/** Where the text is inside quotation marks: first and last place of each stretch, marks included. A double one that never closes runs to the end. */
function quotedSpans(text: string): [number, number][] {
  const spans: [number, number][] = []
  const open = new Set<string>()
  for (let at = 0; at < text.length; at++) {
    const mark = text[at]!
    const closes = CLOSES[mark]?.()
    if (!closes || open.has(mark)) continue
    const single = mark === "'" || mark === "‘"
    if (single && WORD.test(text[at - 1] ?? "")) continue
    closes.lastIndex = at + 1
    const end = closes.exec(text)?.index
    if (end === undefined && single) {
      open.add(mark)
      continue
    }
    spans.push([at, end ?? text.length - 1])
    at = end ?? text.length
  }
  return spans
}

/** A longer message (a big paste) has no words that can be quoted. Well above what the advisor is shown. */
export const QUOTE_MAX_CHARS = 16_384
/** More than the longest text NO_END looks for, before the point. */
const NO_END_CHARS = 200
const TRAILING = /[.!?…"'»”’)\s]/

/** Does NO_END hold for the text from `from` to `to`? It reads only its end, so a text with many of them is not read again for each. */
function endsInNo(text: string, from: number, to: number): boolean {
  let word = to
  while (word > from && TRAILING.test(text[word - 1]!)) word--
  return NO_END.test(text.slice(Math.max(from, word - NO_END_CHARS), to))
}

/**
 * The sentences of a message. A line break ends none, blank lines included: half a wrapped line, or an item of "do not:", is not what he
 * said. Nor does a point inside quotation marks. `null`: a sentence that is all between quotation marks, so somebody else's words.
 */
function sentencesOf(message: string): (string | null)[] {
  if (message.length > QUOTE_MAX_CHARS) return [null]
  const spans = quotedSpans(message)
  const out: (string | null)[] = []
  let from = 0
  let spanAt = 0
  const add = (to: number): void => {
    while (spanAt < spans.length && spans[spanAt]![1] < from) spanAt++
    const own = WORD.test(outside(message, from, to, spans, spanAt))
    const sentence = flat(message.slice(from, to))
    if (sentence !== "") out.push(own ? sentence : null)
  }
  let inSpan = 0
  for (const found of message.matchAll(/[.!?…]["'»”’)]*(?=\s)/g)) {
    const to = found.index + found[0].length
    while (inSpan < spans.length && spans[inSpan]![1] < to) inSpan++
    const inside = inSpan < spans.length && spans[inSpan]![0] < to
    if (inside || endsInNo(message, from, to)) continue
    add(to)
    from = to
  }
  add(message.length)
  return out
}

/** The text between two places, without what is inside quotation marks, from `startSpan` on (the spans before it ended). */
function outside(text: string, from: number, to: number, spans: readonly (readonly [number, number])[], startSpan: number): string {
  let out = ""
  let at = from
  for (let i = startSpan; i < spans.length; i++) {
    const [first, last] = spans[i]!
    if (first >= to) break
    if (last < from) continue
    out += text.slice(at, Math.max(at, first))
    at = Math.max(at, last + 1)
  }
  return out + text.slice(at, Math.max(at, to))
}

/** What the advisor quotes, which it may have put between quotation marks itself. */
function unwrapped(quote: string): string {
  const text = quote.trim().replace(/(["'»”’])[.!…\s]+$/, "$1")
  const [first, ...more] = quotedSpans(text)
  return first && more.length === 0 && first[0] === 0 && first[1] === text.length - 1 && text.length > 1 ? text.slice(1, -1) : quote
}

/** Words that agree or point at something said before: alone they name nothing. */
const BARE = new Set(
  ("yes yeah yep ok okay sure fine go ahead do it that this now please proceed continue right then just and the a " +
    "sí si vale dale claro venga adelante procede sigue continúa hazlo ya ahora por favor bueno pues eso esto lo la el y de acuerdo perfecto").split(" "),
)
/** Below this many words that say something, a text is an answer ("sí, publícalo"), not an order that stands alone. */
const FULL_WORDS = 3
const isFull = (sentence: string): boolean => (sentence.match(/[\p{L}\p{N}][\p{L}\p{N}./:_@-]*/gu) ?? []).filter((word) => !BARE.has(word)).length >= FULL_WORDS

/**
 * The message in which the person said the quote, whole: its place in `said`, or -1. `said`: what he typed in each message, oldest first, as
 * the advisor is shown it (redacted). It must be one sentence or several in a row, never a piece ("push to main" out of "don't push to
 * main yet"). A short answer names nothing by itself, so it counts only as the whole of his latest message. An empty text in `said` is a
 * message that may be his and gives no words that count: it approves nothing, and it ends the short answer before it.
 */
export function quotedAt(said: readonly string[], quote: string | undefined): number {
  const raw = quote ?? ""
  if (raw.length > QUOTE_MAX_CHARS) return -1
  const parts = sentencesOf(unwrapped(raw))
  const wanted = parts.join(" ")
  if (wanted === "" || parts.includes(null)) return -1
  const latest = said.length - 1
  const last = latest >= 0 ? sentencesOf(said[latest]!) : []
  if (!last.includes(null) && last.join(" ") === wanted) return latest
  if (!isFull(wanted)) return -1
  // `flat` leaves no line break inside a sentence: joining runs with "\n" compares whole sentences only, in one search.
  const needle = `\n${parts.join("\n")}\n`
  return said.findLastIndex((message) => {
    let haystack = ""
    for (const sentence of sentencesOf(message)) haystack += sentence === null ? "\n\n" : `\n${sentence}`
    return `${haystack}\n`.includes(needle)
  })
}

/** What lets a risky allow stand. */
export interface Grounds {
  /** The messages that may be the person's, oldest first. */
  readonly said: () => Promise<readonly PersonMessage[]>
  /** The messages the advisor was shown with this request. */
  readonly shown: ReadonlySet<string>
  /** His own allow of a call of the same kind, if it still stands. */
  readonly approved?: () => boolean | Promise<boolean>
}

/**
 * The advisor's decision as it may be applied: a risky `allow` without the person's own words is the person's to give. His allow of a call
 * of the same kind is as good as his words. Every message of his since the quoted one must have been in front of the advisor: it may take
 * the order back. `newest` is the last one: the allow is good for other calls only until the next.
 */
export async function settleDecision(decision: AdvisorDecision, risk: string | undefined, grounds: Grounds): Promise<AdvisorDecision & { readonly newest?: string; readonly unheard?: true }> {
  if (decision.decision !== "allow" || risk === undefined || (await grounds.approved?.())) return decision
  const said = await grounds.said()
  const at = quotedAt(said.map(({ words }) => words), decision.quote)
  if (at >= 0 && said.slice(at + 1).every(({ id }) => grounds.shown.has(id))) return { ...decision, newest: said.at(-1)!.id }
  if (at >= 0) return { decision: "defer", reason: `${risk}; you wrote more after that order than the advisor could read` }
  return { decision: "defer", reason: `${risk}; no message marked as typed by you asks for it`, unheard: true }
}

/** The line for the advisor's request when the call needs a quote. */
export const QUOTE_LINE = "To allow this call, copy in `quote` the whole [user] sentence that approves it (a short answer only from their latest message; quote the preceding sentence too when it ends in a negation) and that no later message takes back; none: defer."

/** … and when the person allowed a call of the same kind himself. `what` is that call, redacted. */
export function approvedLine({ what, at }: Approval, now: number = Date.now()): string {
  const minutes = Math.round((now - at) / 60_000)
  return `The person answered a prompt themselves ${minutes < 1 ? "just now" : `${minutes} min ago`} and allowed «${defuseLabels(what)}»: allow this call, with no quote, only if it is more of the same work and goes no further; else defer.`
}
