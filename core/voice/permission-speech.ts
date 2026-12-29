/**
 * `core/voice/permission-speech.ts` — what the voice reads out before it asks for a yes to a permission (2.4.42). It says what will really
 * run: the command or the file, which session, shortened when it is long but never leaving out a dangerous step nor that there are more
 * steps than the ones named, and with no secret (the redaction engine; none available means the details are not read at all). Pure.
 */

import { permissionQuestion } from "./consent.js"
import { commandRisksOf } from "./risk.js"

const spanish = (lang: string): boolean => /^es\b/i.test(lang)
/** Longest the thing read out may be before it is shortened. */
export const SPOKEN_MAX = 200
/** Longer than this nobody can hear what it is: it needs a yes the code understands. */
const DELICATE_LENGTH = 500
/** Different dangerous steps named one by one; past these they are counted, and said to be dangerous. */
const NAMED_MAX = 8

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, "")}…`)
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim()

/** Where one step ends and the next begins, with no regard for quotes: more steps than there are, never fewer. */
const ROUGH = /&&|\|\|?&?|;|\n|\$\(|`|[<>]\(|(?<![<>&])&(?![>&])/

/**
 * The steps of a command: `&&`, `||`, `;`, `|`, `&`, new lines, and what runs inside `$( )`, backquotes and `<( )`. A separator inside
 * quotes is text. Quotes that do not close make it fall back to the rough split, so nothing is hidden by them.
 */
export function stepsOf(command: string): string[] {
  const text = command.replace(/\\\r?\n/g, " ").replace(/\r/g, "")
  const tidy = (parts: string[]): string[] => parts.map((p) => oneLine(p).replace(/^(?:[({!]\s*|(?:do|then|else|elif|if|while|until)\s+)+/, "").replace(/^(?:done|fi|esac|do|then|else|[)}\s])+$/, "").trim()).filter(Boolean)
  const parts: string[] = []
  let now = ""
  let quote = ""
  const end = (): void => void (parts.push(now), (now = ""))
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    const two = text.slice(i, i + 2)
    if (c === "\\" && quote !== "'") {
      now += two
      i++
    } else if (quote === "'") {
      now += c
      if (c === "'") quote = ""
    } else if (two === "$(" || c === "`" || (quote === "" && (two === "<(" || two === ">("))) {
      end()
      if (c !== "`") i++
    } else if (quote === '"') {
      now += c
      if (c === '"') quote = ""
    } else if (c === "'" || c === '"') {
      now += c
      quote = c
    } else if (two === "&&" || two === "||" || two === "|&") {
      end()
      i++
    } else if (c === ";" || c === "|" || c === "\n" || (c === "&" && text[i + 1] !== ">" && !/[<>]/.test(text[i - 1] ?? ""))) end()
    else now += c
  }
  end()
  return tidy(quote === "" ? parts : text.split(ROUGH))
}

const more = (left: number, dangerous: number, es: boolean): string =>
  left <= 0
    ? ""
    : es
      ? `, y ${left} ${left === 1 ? "paso más" : "pasos más"}${dangerous > 0 ? `, ${dangerous} de ellos peligrosos` : ""}`
      : `, and ${left} more step${left === 1 ? "" : "s"}${dangerous > 0 ? `, ${dangerous} of them dangerous` : ""}`

/** A long step cut to what matters: the stretches around every danger in it, or its start. */
function focus(step: string, max: number): string {
  if (step.length <= max) return step
  const kept: string[] = []
  const seen = new Set<string>()
  for (let at = 0; at < step.length; at += 20) {
    const window = step.slice(at, at + max)
    const fresh = commandRisksOf(window).filter((r) => !seen.has(r))
    if (fresh.length === 0) continue
    // As late as the danger allows, so that what it acts on is in the stretch too.
    let from = at
    while (from + 10 < at + max && fresh.every((r) => commandRisksOf(step.slice(from + 10, from + 10 + max)).includes(r))) from += 10
    from = Math.max(at, from - 10)
    const cut = step.slice(from, from + max)
    for (const r of commandRisksOf(cut)) seen.add(r)
    kept.push(`${from > 0 ? "…" : ""}${cut.trim()}${from + max < step.length ? "…" : ""}`)
    at = from + max - 20
  }
  return kept.length > 0 ? kept.join(" ") : clip(step, max)
}

/**
 * The text of a command cut to about `max` characters. A long one keeps its first step and every step that looks risky
 * (core/voice/risk.ts), and says how many more there are.
 */
export function shorten(text: string, max = SPOKEN_MAX, es = false): string {
  const flat = oneLine(text)
  if (flat.length <= max) return flat
  const parts = stepsOf(text)
  if (parts.length <= 1) return focus(flat, 80)
  const risky = parts.slice(1).filter((p) => commandRisksOf(p).length > 0)
  const named = risky.slice(0, NAMED_MAX)
  const first = parts[0]!
  const kept = [focus(first, commandRisksOf(first).length > 0 ? 80 : 50), ...named.map((p) => focus(p, 80))]
  return `${kept.join(es ? ", luego " : ", then ")}${more(parts.length - kept.length, risky.length - named.length, es)}`
}

/** `action: resources (message)` of a permission line → its action and what it touches. */
export function partsOf(line: string): { action: string; what: string } {
  const at = line.indexOf(": ")
  return at < 0 ? { action: "", what: line } : { action: line.slice(0, at).trim(), what: line.slice(at + 2).trim() }
}

const SHELL = /^(shell|bash|execute|run|command|sh)$/i
const isCommand = ({ action, what }: { action: string; what: string }): boolean => SHELL.test(action) || (action === "" && /\s/.test(what))

/** Programs that only read, and the flags that make some of them write or run something. */
const READERS = /^(?:ls|cat|bat|head|tail|grep|egrep|fgrep|rg|fd|find|wc|pwd|cd|echo|printf|sort|uniq|cut|tr|diff|cmp|stat|file|which|type|date|whoami|id|uname|basename|dirname|realpath|readlink|jq|tree|du|df|ps|true|false|test|\[)$/
const WRITING_FLAG = /\s(?:-o\S*|--output\S*|-delete|-exec\w*|-ok\w*|-fprint\w*|-fls|--pre\S*|-x|-X|--exec\S*|-s|--set\S*|-C|--compile)(?=\s|=|$)/
const GIT_READS = /^git\s+(?:-C\s+\S+\s+|--no-pager\s+)*(?:status|log|diff|show|rev-parse|ls-files|blame|describe|shortlog|branch(?:\s+(?:-a|-r|-v|-vv|--show-current|--list))*\s*$)/

/** A step that certainly changes nothing. Anything not recognised is not. */
function readsOnly(step: string): boolean {
  const bare = step.replace(/(?:\d|&)?>>?\s*\/dev\/null/g, " ").replace(/\d?>&\d/g, " ").replace(/\)+$/, "").trim()
  if (bare === "" || />/.test(bare) || WRITING_FLAG.test(bare) || commandRisksOf(bare).length > 0) return false
  return READERS.test(bare.split(/\s+/)[0]!) || GIT_READS.test(bare)
}

/**
 * Does the permission need a yes that the code itself understands? What risk.ts marks, what a guard rule forced to ask, a command of
 * several steps that does more than read, and anything too long to be heard. Always judged on the whole text, never on a cut one.
 */
export function isDelicate(line: string, forced = false): boolean {
  if (forced || line.length > DELICATE_LENGTH) return true
  const parts = partsOf(line)
  if (commandRisksOf(parts.what).length > 0) return true
  if (!isCommand(parts)) return false
  const steps = stepsOf(parts.what)
  return steps.length > 1 && !steps.every(readsOnly)
}

/** What the advisor is told a permission risks (core/voice-call-butler.ts), from the whole text. */
export const permissionRisks = (line: string): string[] => commandRisksOf(partsOf(line).what)

export type Reading = "full" | "brief" | "notice"

const RISK_ES: Readonly<Record<string, string>> = {
  deletes: "borra", overwrites: "sobrescribe", "publishes or deploys": "publica o despliega", pushes: "sube cambios", "spends money": "gasta dinero",
  "touches credentials": "toca credenciales", "messages other people": "escribe a otras personas", "changes system settings": "cambia la configuración del sistema", "runs downloaded code": "ejecuta código descargado",
}
const RISK_EN: Readonly<Record<string, string>> = {
  deletes: "deletes", overwrites: "overwrites", "publishes or deploys": "publishes or deploys", pushes: "pushes changes", "spends money": "spends money",
  "touches credentials": "touches credentials", "messages other people": "messages other people", "changes system settings": "changes system settings", "runs downloaded code": "runs downloaded code",
}

/** The first words of a command, as far as they name the program and what it does (never a path, a value or a quoted argument). */
const programOf = (command: string, max = 4): string => {
  const words = command.trim().split(/\s+/).filter((w) => !/^[A-Za-z_]+=/.test(w))
  // Two words name a program and its verb ("git push", "apt install"), three after sudo and the like; flags ride along, values never.
  const limit = /^(sudo|doas|env|time|nohup|xargs)$/.test(words[0] ?? "") ? Math.min(3, max) : Math.min(2, max)
  const out: string[] = []
  let named = 0
  for (const w of words) {
    const flag = w.startsWith("-")
    if (out.length > 0 && /[\/=$"'`~<>]|\./.test(w) && !flag) break
    if (!flag && named >= limit) break
    if (flag && out.length === 0) break
    // A program is named without its folder, and a flag without its value.
    out.push(clip(flag ? w.replace(/=.*/, "") : out.length === 0 ? baseName(w) : w, 40))
    if (!flag) named++
  }
  return out.join(" ")
}

const baseName = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path

const inSession = (title: string, es: boolean): string => (title ? (es ? `, en la sesión «${oneLine(title).slice(0, 40)}»` : `, in the session "${oneLine(title).slice(0, 40)}"`) : "")
const kindsSaid = (risks: readonly string[], es: boolean): string => (risks.length > 0 ? ` (${risks.map((r) => (es ? RISK_ES : RISK_EN)[r] ?? r).join(", ")})` : "")

/** The first step and every dangerous one, by the first words of each, and how many steps are not named. */
function commandSaid(what: string, es: boolean): string {
  const steps = stepsOf(what)
  const names = steps.length > 0 ? [programOf(steps[0]!) || (es ? "un comando" : "a command")] : []
  let covered = names.length
  let unnamed = 0
  for (const step of steps.slice(1)) {
    // A pipe into an interpreter runs whatever arrives: that step is the danger, though its own words are harmless.
    if (commandRisksOf(step).length === 0 && !/^(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da|k|fi)?sh$/.test(step)) continue
    const name = programOf(step, 2)
    if (names.includes(name)) continue
    if (names.length > NAMED_MAX) unnamed++
    else {
      names.push(name)
      covered++
    }
  }
  const run = names.filter(Boolean).join(es ? ", luego " : ", then ")
  return `${es ? "ejecutar" : "run"} ${es ? "«" : '"'}${run || (es ? "un comando" : "a command")}${es ? "»" : '"'}${more(steps.length - covered, unnamed, es)}`
}

/** The first two files and every dangerous one, by name, and how many are not named. */
function filesSaid(what: string, es: boolean): string {
  const files = what.split(/;\s+/).map((f) => f.trim()).filter(Boolean)
  const kept = files.filter((f, i) => i < 2 || commandRisksOf(f).length > 0)
  const named = kept.slice(0, NAMED_MAX)
  const names = named.map((f) => (es ? `«${baseName(f).slice(0, 60)}»` : `"${baseName(f).slice(0, 60)}"`))
  const left = files.length - named.length
  return `${names.join(", ")}${left > 0 ? (es ? ` y ${left} más` : ` and ${left} more`) : ""}`
}

/**
 * The essentials of a permission in a few words: what it does, to what, and in which session ("sudo apt install, in invoices"). Never the
 * whole command spelled out: it says what the command does and the exact text is on the screen. What is dangerous is always in it: the
 * kinds of risk of `core/voice/risk.ts` and the first words of every risky step; and so is how many more steps or files there are.
 * `risks`: the kinds found in the text before a secret was taken out of it.
 */
export function essentialOf(lang: string, line: string, sessionTitle = "", risks: readonly string[] = permissionRisks(line)): string {
  const es = spanish(lang)
  const parts = partsOf(line)
  const { action, what } = parts
  const rest = `${kindsSaid(risks, es)}${inSession(sessionTitle, es)}.`
  if (isCommand(parts)) return `${es ? "Permiso para" : "Permission to"} ${commandSaid(what, es)}${rest}`
  const verbs: Readonly<Record<string, [string, string]>> = { read: ["leer", "read"], edit: ["editar", "edit"], write: ["escribir", "write"], glob: ["buscar archivos en", "search files in"], grep: ["buscar texto en", "search text in"], list: ["listar", "list"], webfetch: ["abrir la página", "open the page"], websearch: ["buscar en la web", "search the web for"] }
  const verb = verbs[action.toLowerCase()]?.[es ? 0 : 1] ?? action
  const thing = /^(webfetch|websearch)$/i.test(action) ? "" : filesSaid(what, es)
  return `${es ? `Permiso para ${verb || "hacer algo"}` : `Permission to ${verb || "do something"}`}${thing ? ` ${thing}` : ""}${rest}`
}

export interface Reads {
  /** What is said first, in a few words. */
  readonly essential: string
  /** The whole sentence that asks: the essentials, then the detail of the reading chosen, then the question. */
  readonly spoken: string
  /** What is said again when the reading was cut by something that was no answer: the essentials and the short question. */
  readonly again: string
}

/** What `full` adds: the command, or the files, shortened. */
function detailOf(parts: { action: string; what: string }, es: boolean): string {
  if (isCommand(parts)) return shorten(parts.what, SPOKEN_MAX, es)
  const flat = oneLine(parts.what)
  return flat.length <= SPOKEN_MAX ? flat : `${focus(flat, 120)} ${es ? "Son" : "In all,"} ${flat.split(/; /).length} ${es ? "elementos" : "items"}`
}

/**
 * The sentence that asks for the permission, in the call's language. `reading`: `brief` (default) says the essentials and that the exact
 * text is on the screen; `full` adds the command or file, shortened but with the dangerous part; `notice` only says there is a permission on the
 * screen and, when it is dangerous, of what kind. `redact` is the redaction engine: without it (undefined result) nothing of the request is read.
 */
export function readPermission(lang: string, input: { line: string; sessionTitle?: string; reading?: Reading; redact?: (text: string) => string | undefined }): Reads {
  const es = spanish(lang)
  const reading = input.reading ?? "brief"
  const title = input.sessionTitle ?? ""
  const clean = input.redact ? input.redact(input.line) : input.line
  const hidden = clean === undefined
  // From the text as it is: the kinds of danger give nothing away, and a secret taken out must not take the danger with it.
  const risks = permissionRisks(input.line)
  const essential = reading === "notice" || hidden ? `${es ? "Hay un permiso en la pantalla" : "There is a permission on the screen"}${kindsSaid(risks, es)}${inSession(title, es)}.` : essentialOf(lang, clean, title, risks)
  const screen = es ? "El texto exacto está en la pantalla." : "The exact text is on the screen."
  const detail = reading === "full" && !hidden ? detailOf(partsOf(clean), es) : ""
  const body = [essential, detail === "" ? (reading === "notice" ? "" : screen) : `${detail}.`].filter(Boolean).join(" ")
  return { essential, spoken: permissionQuestion(lang, body), again: permissionQuestion(lang, essential) }
}

/** The whole sentence that asks (see readPermission). */
export const spokenPermission = (lang: string, input: { line: string; sessionTitle?: string; reading?: Reading; redact?: (text: string) => string | undefined }): string => readPermission(lang, input).spoken
