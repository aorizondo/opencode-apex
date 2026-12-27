/**
 * What the call's butler borrows from the rest of apex (2.4.30), process-wide like core/learn-reviewer.ts: the modules that
 * own memory and the advisor register themselves when they start, so a module that is off leaves its hook empty and the
 * butler does without (core/voice-call-butler.ts).
 */

import { getLearnReviewer, type Reviewer } from "./learn-reviewer.js"

export interface CallMemoryInput {
  readonly sessionID: string
  readonly directory: string
  readonly title: string
  /** "" at the start of the call: orders, preferences and what is known about the project. Else a search. */
  readonly query: string
}

/** Text for the butler, bounded and already redacted. "" when there is nothing. */
export type CallMemory = (input: CallMemoryInput) => string
/** One question to the advisor of the call's origin session. */
export type CallAdvisor = (sessionID: string, question: string) => Promise<{ readonly ok: true; readonly answer: string } | { readonly ok: false; readonly error: string }>

export interface CallHooks {
  readonly memory?: CallMemory
  readonly advisor?: CallAdvisor
  readonly learn?: Reviewer
}

const KEY = Symbol.for("apex.voice-call.hooks.v1")
const cell = (): { memory?: CallMemory; advisor?: CallAdvisor } => ((globalThis as Record<symbol, unknown>)[KEY] ??= {}) as { memory?: CallMemory; advisor?: CallAdvisor }

export const setCallMemory = (fn: CallMemory | undefined): void => void (cell().memory = fn)
export const setCallAdvisor = (fn: CallAdvisor | undefined): void => void (cell().advisor = fn)

export function callHooks(): CallHooks {
  const learn = getLearnReviewer()
  return { ...cell(), ...(learn ? { learn } : {}) }
}
