/**
 * The spoken yes in a call without a butler (mode direct, 2.4.42): no extra model. When the session being followed waits for a permission,
 * the call asks it aloud, with what would happen and the words that answer it; the person's next words are read by code only
 * (core/voice/consent.ts). A clear yes allows it once, a clear no denies it, anything else (a doubt, a condition, another language, a
 * mangled word) asks again, and after a few tries it sends the person to the screen. The voice model's reading never counts: only
 * words the person's own transcription carries, said after that question was heard (daemon/call.ts tells which one they follow).
 *
 * One question at a time: the next permission waits until the one asked is settled, by voice or on the screen, or its minute is over. One
 * that a guard rule forces to ask is read and answered like the others, unless `voice.call.forcedOnScreen` keeps it for the screen.
 */

import { ASK_TTL_MS, type Ask, type AskMeta, type ButlerServer } from "./voice-call-butler.js"
import { verdictOf, type SpokenAnswer } from "./voice/consent.js"
import { isDelicate, readPermission, type Reading } from "./voice/permission-speech.js"

/** A yes counts for the last question and for this long after it. */
export const CONSENT_TTL_MS = ASK_TTL_MS
/** Times the question is repeated before the call says to answer on the screen. */
export const REASK_MAX = 2

export interface Consent {
  /** The spoken question for a permission of that session that nobody was asked about yet, or null (none, or another question is still open). */
  asks(sessionID: string): Promise<string | null>
  /**
   * The person's words. `answer`: the part of them that follows a question of the call, and which one; null: none does. The spoken reply
   * when they answered the question that is open (or it must be asked again); null: they are an ordinary request.
   */
  turn(words: string, heard: boolean, answer: SpokenAnswer | null): Promise<string | null>
  /** A permission of that session may be answered aloud. */
  canAnswer(sessionID: string): boolean
  /** The question that is open: its id, what it says first and the short form to say again. */
  lastAsk(): AskMeta | undefined
  /** The question was cut before anything useful was heard and the request is not on view: it counts as not read, and is asked again. */
  unread(ask?: string): void
}

const spanish = (lang: string): boolean => /^es\b/i.test(lang)

const SAID = {
  allowed: ["Hecho, autorizado.", "Done, allowed."],
  denied: ["Vale, no lo hago.", "Okay, I will not."],
  screen: ["No te he entendido. Respóndelo en la pantalla.", "I did not get that. Please answer it on the screen."],
  already: ["Eso ya estaba respondido en la pantalla.", "That was already answered on the screen."],
} as const

interface Pending {
  readonly id: string
  readonly sessionID: string
  /** The session it was looked up through (it may be of one of its subagents). */
  readonly root: string
  readonly spoken: string
  readonly essential: string
  readonly again: string
  tries: number
  at: number
  /** Cut before it was heard: asked again as soon as possible. */
  unread: boolean
}

export function createConsent(server: Pick<ButlerServer, "permissions" | "allow"> & Partial<Pick<ButlerServer, "info">>, lang: string, options: { now?: () => number; redact?: (text: string) => string | undefined; reading?: () => Reading } = {}): Consent {
  const now = options.now ?? Date.now
  /** How many times each permission was brought up. One that another took the place of may be brought up once more. */
  const told = new Map<string, number>()
  const owed = new Set<string>()
  let pending: Pending | undefined
  const at = spanish(lang) ? 0 : 1

  const expired = (p: Pending): boolean => now() - p.at > CONSENT_TTL_MS
  const again = (p: Pending): string => {
    p.at = now()
    p.unread = false
    return p.again
  }

  return {
    lastAsk: () => (pending ? { id: pending.id, tag: "permission", essential: pending.essential, again: pending.again } : undefined),
    unread(ask) {
      if (pending && (ask === undefined || ask === pending.id)) pending.unread = true
    },
    async asks(sessionID) {
      // A list that cannot be read says nothing: the question stays as it is.
      const waiting = await server.permissions(sessionID).catch(() => null)
      if (waiting === null) return null
      // Settled on the screen: nobody waits for an answer any more.
      if (pending && pending.root === sessionID && !waiting.some((p) => p.id === pending!.id)) {
        told.delete(pending.id)
        pending = undefined
      }
      if (pending?.unread) {
        pending.at = now()
        pending.unread = false
        return pending.spoken
      }
      if (pending && !expired(pending)) return null
      const open = waiting.filter((p) => !p.screenOnly && p.id !== pending?.id)
      const fresh = open.filter((p) => !told.has(p.id))
      const next: Ask | undefined = fresh.find((p) => isDelicate(p.line, p.forced === true)) ?? fresh[0] ?? open.find((p) => owed.has(p.id))
      if (!next) return null
      // The one that got no answer in its minute gives way, and is asked once more later.
      if (pending && (told.get(pending.id) ?? 0) < 2) owed.add(pending.id)
      const title = (await server.info?.(next.sessionID).catch(() => null))?.title ?? ""
      const read = readPermission(lang, { line: next.line, sessionTitle: title, reading: options.reading?.() ?? "brief", redact: options.redact ?? (() => undefined) })
      told.set(next.id, (told.get(next.id) ?? 0) + 1)
      owed.delete(next.id)
      pending = { id: next.id, sessionID: next.sessionID, root: sessionID, spoken: read.spoken, essential: read.essential, again: read.again, tries: 0, at: now(), unread: false }
      return read.spoken
    },
    async turn(words, heard, answer) {
      const p = pending
      if (!p) return null
      const mine = heard && answer?.ask === p.id ? answer : undefined
      const verdict = verdictOf(mine ? mine.words : words)
      const clear = verdict === "yes" || verdict === "no"
      const waiting = await server.permissions(p.root).catch(() => null)
      if (pending !== p) return null
      if (waiting !== null && !waiting.some((w) => w.id === p.id)) {
        // Answered on the screen first: no error for the person, and what is no answer goes on as a request.
        pending = undefined
        return mine && clear ? SAID.already[at] : null
      }
      if (!heard || words.trim() === "") return expired(p) ? null : again(p)
      // Said before the question was heard, or after something else: never an answer. A bare yes or no is asked about; a request goes on.
      if (!mine) return clear ? again(p) : null
      if (expired(p)) return clear ? again(p) : null
      if (!mine.read) return again(p)
      if (clear) {
        pending = undefined
        const done = await server.allow(p.sessionID, p.id, verdict === "yes")
        return done ? SAID[verdict === "yes" ? "allowed" : "denied"][at] : SAID.already[at]
      }
      if (++p.tries > REASK_MAX) {
        pending = undefined
        return SAID.screen[at]
      }
      return again(p)
    },
    canAnswer: (sessionID) => pending?.sessionID === sessionID,
  }
}
