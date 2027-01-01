/**
 * Who said what in a user message: the person's own words, apart from what somebody else wrote.
 *
 * OpenCode gives a prompt typed by the person and one sent by a plugin, an automation, another agent or an API call the same
 * type (`user`), and it adds no mark of its own to tell them apart: the server stores `metadata` as the sender gave it, and a
 * plugin's `session.prompt` hook may rewrite it (OpenCode 2.7.0, packages/core/src/session/prompt.ts). So a message counts as
 * the person's only when the window it was typed in vouches for it. One nobody vouches for may be his or not: it is `unmarked`, so
 * learning may propose from it and never save from it alone. One with another sender's mark is somebody else's:
 *
 *   1. The ledger of typed messages (core/typed-ledger.ts), which the caller asks. Metadata is no mark: Desktop writes `agent` and
 *      `model` only when the choice changes and `displayText`, `comments` and `attachments` only when the prompt quotes or attaches something
 *      (packages/desktop/crates/opencode-kit/src/prompt.rs), and any caller can write the same keys. A key outside TYPED_META does tell
 *      that another program sent it.
 *      `comments[].text` is the quoted passage and `displayText` what was in the box: the window vouches for that text and no other.
 *      `comments[].comment` may be his answer to the passage, or what a window plugin put there (Desktop's `Composer.AttachNote`, `AttachFile` and
 *      `@` mentions), and nothing vouches for it: always `unmarked`. A quote is no better: a plugin can attach one (`AttachQuote`), and a
 *      server plugin's `prompt` hook can write any of them.
 *   2. Marked or not, the text still gives away what is not his: the marks of MACHINE_TEXT, the live transcript of a call
 *      (`[Voice delta]`, with `User:` and `Voice:` turns), apex's call requests (`[Voice call]`) without the transcription note.
 *   3. In his own text, what he did not write himself is quoted: lines that start with `>`, fenced blocks and pasted log lines.
 *
 * Pure.
 */

/**
 * A stretch of a message and who it belongs to. `unmarked`: nothing says whether the person wrote it. `quoted`: a passage
 * quoted or pasted from somebody else.
 */
export interface Said {
  readonly who: "person" | "unmarked" | "other"
  readonly text: string
  readonly quoted?: boolean
}

/** Metadata keys Desktop may write on a message the person typed. */
const TYPED_META: ReadonlySet<string> = new Set(["agent", "model", "attachments", "comments", "displayText"])

/** Text that plugins (and older hosts) send as a user message. */
const MACHINE_TEXT =
  /^\s*(?:<(?:system-reminder|pty[_-]\w+|ultrawork-mode|auto-slash-command|omo[_-]bridge|available-skills|skill-evaluation-required)\b|\[(?:apex\b|Voice call (?:active|request)\]|Phone context\]|recent chat\]|search-mode\]|analyze-mode\]|stuck-watch\]|SUPERMEMORY\]))/i

/** Reminders some plugins append to what the person typed. */
const REMINDER_BLOCK = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi

const VOICE_DELTA = /^\s*\[Voice delta\]/i
const VOICE_TURN = /^\s*(User|Voice):\s*(.*)$/i

const VOICE_CALL = /^\s*\[Voice call\]\s*/i
/** core/voice/spoken.ts `promptOf` adds this note only when the request is the transcript of the person's voice. */
const TRANSCRIBED = /\n\s*\((?:Transcribed from speech\.|Transcrito de su voz\.)/

/** A line of a `>` block, also inside a list. */
const QUOTE_BLOCK = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*(?:>\s?)+/
const FENCE = /^\s*(?:```|~~~)/
/**
 * A line of a pasted log or terminal: a timestamp or a level first, a stack frame, a shell prompt, a box-drawing line, a
 * JSON object, or an `…Error:` line. Words he wrote about a log do not start like that.
 */
const LOG_LINE =
  /^\s*(?:\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}|\[?\d{1,2}:\d{2}:\d{2}|\[(?:info|warn(?:ing)?|error|debug|trace|fatal)\]|(?:INFO|WARN(?:ING)?|ERROR|DEBUG|TRACE|FATAL)\b|at (?:async )?[\w.$<>]+ \(|at [\w./-]+:\d+|File "[^"]+", line \d+|Traceback \(most recent call last\)|[\w.]*(?:Error|Exception):\s|[$#❯›] \S|[│├└┌┐┘─╭╰]|\{"[\w-]+":|npm (?:ERR|WARN)!|\S+\.(?:ts|js|py|rs|go):\d+(?::\d+)?\b)/

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Joins neighbours of the same author and drops empty stretches. */
function joined(parts: readonly Said[]): Said[] {
  const out: Said[] = []
  for (const part of parts) {
    if (part.text.trim() === "") continue
    const last = out.at(-1)
    if (last && last.who === part.who && last.quoted === part.quoted) out[out.length - 1] = { ...last, text: `${last.text}\n${part.text}` }
    else out.push(part)
  }
  return out
}

const other = (text: string): Said => ({ who: "other", text })
const quoted = (text: string): Said => ({ who: "other", text, quoted: true })

/** Typed text: `>` lines, fenced blocks and pasted log lines are somebody else's, the rest belongs to `who`. */
function typed(text: string, who: Said["who"]): Said[] {
  let fenced = false
  return text
    .replace(REMINDER_BLOCK, "\n")
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        fenced = !fenced
        return quoted("")
      }
      if (fenced || LOG_LINE.test(line)) return quoted(line)
      return QUOTE_BLOCK.test(line) ? quoted(line.replace(QUOTE_BLOCK, "")) : { who, text: line }
    })
}

/**
 * The live transcript of a call: each turn belongs to whoever spoke it; text before the first turn is nobody's. The caller's turns
 * are always `unmarked`: a program wrote the transcript, he typed none of it.
 */
function voiceDelta(text: string): Said[] {
  let who: Said["who"] = "other"
  return text.split("\n").slice(1).map((line) => {
    const turn = VOICE_TURN.exec(line)
    if (!turn) return { who, text: line }
    who = turn[1]!.toLowerCase() === "user" ? "unmarked" : "other"
    return { who, text: turn[2]! }
  })
}

/** Metadata keys no known client writes on a typed message: the mark of another sender (core/activity.ts logs each once). */
export function unknownMetaKeys(metadata: unknown): string[] {
  return isRecord(metadata) ? Object.keys(metadata).filter((key) => !TYPED_META.has(key)) : []
}

/**
 * May the person have sent this message? No only when its mark or its text shows that a program did. A message that is nothing but a quote
 * or a file is still his. It says nothing about authority: words that authorise are those `whoSaid` gives to `person`. Nor about what ends
 * it: there every message counts that is not known to come from apex or an automation (core/typed-ledger.ts, `personWords`).
 */
export function maybeTheirs(message: { readonly metadata?: unknown }, text: string): boolean {
  if (unknownMetaKeys(message.metadata).length > 0) return false
  const parts = whoSaid(message, text)
  return parts.length === 0 || parts.some((part) => part.who !== "other" || part.quoted === true)
}

/** The tags of MACHINE_TEXT, one of them around the whole text. */
const MARKED_BLOCK = /^<(system-reminder|pty[_-]\w+|ultrawork-mode|auto-slash-command|omo[_-]bridge|available-skills|skill-evaluation-required)(?:\s[^<>]*)?>/i

/**
 * Is the whole text one block that a program marked, with no room for a word of his? Its first closing tag must be the last thing in it. A
 * bracket mark (`[search-mode]`) or an unknown metadata key does not say where the program's text ends: some plugins put theirs in front of
 * what he typed. Nor when the box held something else (`displayText`, `comments`).
 */
export function wholeMachineBlock(message: { readonly metadata?: unknown }, text: string): boolean {
  const meta = isRecord(message.metadata) ? message.metadata : {}
  if (meta.displayText !== undefined || meta.comments !== undefined) return false
  const block = text.trim().toLowerCase()
  const tag = MARKED_BLOCK.exec(block)?.[1]
  if (tag === undefined || !block.endsWith(`</${tag}>`)) return false
  return block.indexOf(`</${tag}`) === block.length - tag.length - 3
}

/** Splits a user message into stretches, in order. `message` needs only its `metadata`. `typedByPerson`: the ledger says that he typed it. */
export function whoSaid(message: { readonly metadata?: unknown }, text: string, typedByPerson = false): Said[] {
  if (unknownMetaKeys(message.metadata).length > 0 || MACHINE_TEXT.test(text)) return joined([other(text)])
  const who = typedByPerson ? "person" : "unmarked"
  const meta = isRecord(message.metadata) ? message.metadata : {}
  if (VOICE_DELTA.test(text)) return joined(voiceDelta(text))
  if (VOICE_CALL.test(text)) {
    // Without the note the words may be the voice model's own version of the request.
    const note = TRANSCRIBED.exec(text)
    return joined([note ? { who, text: text.slice(0, note.index).replace(VOICE_CALL, "") } : { who: "unmarked", text: text.replace(VOICE_CALL, "") }])
  }
  const comments = Array.isArray(meta.comments) ? meta.comments.filter(isRecord) : []
  // The message text repeats the quoted passages: without `displayText` nothing tells them from his own words.
  if (typeof meta.displayText !== "string") return joined(comments.length > 0 ? [quoted(text)] : typed(text, who))
  return joined([
    ...comments.flatMap((entry) => [
      ...(typeof entry.text === "string" ? [quoted(entry.text)] : []),
      ...(typeof entry.comment === "string" ? typed(entry.comment, "unmarked") : []),
    ]),
    ...typed(meta.displayText, who),
  ])
}
