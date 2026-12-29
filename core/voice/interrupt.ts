/**
 * `core/voice/interrupt.ts` — what the person really heard of an answer when they cut it off (2.4.42). Pure: it works on the times and sizes of
 * the audio the call received, and says nothing about who plays it (today the daemon's `pacat`, later the desktop application).
 *
 * OpenAI's Realtime API over WebSocket generates audio faster than it is played, and it deletes from its context the text a truncation
 * cuts, so the client must tell it where the person stopped hearing: `conversation.item.truncate { item_id, content_index: 0, audio_end_ms }`
 * (only assistant message items; an `audio_end_ms` longer than the audio is an error, so it is never more than what was received). The text
 * of the whole answer is kept here, with an approximation of how far it was heard, to be able to go on.
 */

/** What the output buffer holds before the sound reaches the ears (pacat is started with 50 ms of latency). */
export const OUTPUT_LAG_MS = 50
/** Heard to within this many ms of the end counts as heard to the end. */
export const END_SLACK_MS = 30

/** Milliseconds of an item's audio that had sounded by `now`: what was played, not what was received. */
export const heardMs = (startAt: number, receivedMs: number, now: number, lagMs = OUTPUT_LAG_MS): number => Math.max(0, Math.min(receivedMs, now - startAt - lagMs))

export interface Cut {
  readonly itemId: string
  readonly contentIndex: number
  /** For `audio_end_ms`: whole milliseconds, never more than the audio received. */
  readonly heardMs: number
  readonly receivedMs: number
  /** The whole text of the answer so far. */
  readonly text: string
  /** Where the text was heard up to, by proportion, back to a word boundary: approximate. */
  readonly heardText: string
  readonly unheardText: string
  /** The sentence that was being said when it was cut, to the end of the text: what to say to go on. */
  readonly resumeText: string
}

/** The text split in proportion to the audio heard, never in the middle of a word. */
export function splitHeard(text: string, heard: number, received: number): { heardText: string; unheardText: string } {
  if (received <= 0) return { heardText: "", unheardText: text.trim() }
  let at = Math.round((text.length * Math.min(heard, received)) / received)
  if (at > 0 && at < text.length) {
    const back = text.lastIndexOf(" ", at)
    at = back > 0 ? back : at
  }
  return { heardText: text.slice(0, at).trim(), unheardText: text.slice(at).trim() }
}

/** The start of the sentence that contains position `at`. */
export function sentenceStart(text: string, at: number): number {
  const before = text.slice(0, Math.max(0, at))
  const stop = Math.max(before.lastIndexOf(". "), before.lastIndexOf("? "), before.lastIndexOf("! "), before.lastIndexOf("… "), before.lastIndexOf("\n"))
  return stop < 0 ? 0 : stop + 2
}

interface ItemAudio {
  startAt: number
  receivedMs: number
  contentIndex: number
  text: string
}

export function createPlayback(lagMs = OUTPUT_LAG_MS) {
  const items = new Map<string, ItemAudio>()
  let current: string | undefined
  return {
    /** A chunk of audio of `ms` milliseconds arrived for the item; `playUntil` is when what was queued before it ends. */
    audio(itemId: string, contentIndex: number, ms: number, now: number, playUntil: number): void {
      const item = items.get(itemId) ?? { startAt: Math.max(now, playUntil), receivedMs: 0, contentIndex, text: "" }
      // The words can arrive before the sound: the item starts playing when its first sound is queued.
      if (!Number.isFinite(item.startAt)) item.startAt = Math.max(now, playUntil)
      item.receivedMs += ms
      items.set(itemId, item)
      current = itemId
      if (items.size > 8) items.delete(items.keys().next().value as string)
    },
    text(itemId: string, delta: string): void {
      const item = items.get(itemId) ?? { startAt: Number.POSITIVE_INFINITY, receivedMs: 0, contentIndex: 0, text: "" }
      item.text += delta
      items.set(itemId, item)
    },
    /**
     * The cut, or null when nothing was lost: no audio, or all of it heard and nothing more is coming. `generating`: the answer is still
     * being made, so what it had left is lost even if everything received was heard.
     */
    cut(now: number, generating: boolean): Cut | null {
      const item = current === undefined ? undefined : items.get(current)
      if (!item || current === undefined || item.receivedMs <= 0) return null
      const heard = Math.floor(heardMs(item.startAt, item.receivedMs, now, lagMs))
      if (heard >= item.receivedMs - END_SLACK_MS && !generating) return null
      const { heardText, unheardText } = splitHeard(item.text, heard, item.receivedMs)
      const rest = unheardText === "" ? "" : item.text.slice(sentenceStart(item.text, item.text.length - unheardText.length))
      return { itemId: current, contentIndex: item.contentIndex, heardMs: heard, receivedMs: Math.floor(item.receivedMs), text: item.text, heardText, unheardText, resumeText: rest }
    },
    forget(itemId: string): void {
      items.delete(itemId)
      if (current === itemId) current = undefined
    },
  }
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}…`)

/** The short note for the voice model, once, after a cut. It decides what the person means, in whatever language: no phrase lists here. */
export function cutNote(cut: Cut): string {
  return (
    `[context from apex] Your last answer was cut off because the person spoke. They heard only: «${clip(cut.heardText, 300) || "(nothing)"}». ` +
    `They did not hear: «${clip(cut.unheardText, 500) || "(nothing more)"}». ` +
    `Only if they ask you to go on, to finish the sentence or to repeat, do it yourself, in their language, without calling any function: go on from the start of the cut sentence («${clip(cut.resumeText, 300)}»), or repeat your last answer. ` +
    `If they ask something else, ignore this note and answer that. Never mention this note.`
  )
}

/** What the call's record keeps of an answer that was cut: only what was heard counts as said. */
export const cutRecord = (cut: Cut): string => `${cut.heardText || "(nothing)"} [cut off: the person did not hear «${clip(cut.unheardText, 300)}»]`
