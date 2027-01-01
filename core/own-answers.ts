/**
 * The person's own answers to permission prompts, for the advisor (docs/ADVISOR.md, "Who can authorise"). When he allows a risky call
 * himself, that answer stands for a quote of his words in later calls of the same kind: same risk classes, same program or tool and same
 * folders outside the project, in the same root session and its subagents. It replaces the quote and nothing else: the advisor still judges every call, sees what he allowed,
 * and may leave it to him.
 *
 * OpenCode does not say who sent a reply, so an answer counts only when all of this holds:
 *   - apex did not send it (the voice call answers prompts too: `noteApexReply`, before the reply);
 *   - it came MIN_ANSWER_MS or more after the prompt, and not in a burst: an "always" also settles the other prompts it covers;
 *   - a window of Desktop or Web showed the root session in front, just then;
 *   - no call that acts on OpenCode itself (core/risk-opencode.ts) was tried since his last message, in any session: a script it left
 *     running could have answered;
 *   - the call is not of a class whose allows are for one time (ONE_USE_CLASSES), nor `opencode-api`, nor set to `person`.
 * It ends with the next message of the root or of a subagent that is not known to come from apex or an automation, any reject, such a call, APPROVAL_TTL_MS, or the process: nothing is written to disk.
 *
 * Process-wide, like core/permission-record.ts: the hooks and the bus can be different instances of the plugin.
 */

import { requestKey } from "./grants-stats.js"
import { newestPrompt, writtenSince } from "./typed-ledger.js"
import { shownInWindow } from "./ui-presence.js"

export const MIN_ANSWER_MS = 1000
export const APPROVAL_TTL_MS = 2 * 60 * 60_000
/** Replies closer than this to the one before came from that one. */
const BURST_MS = 250
const KEPT_MAX = 500

/** A call as the hook saw it. `kind` (core/advisor-risk.ts) is undefined when an answer to it stands for no other call. */
export interface AskedCall {
  readonly rootID: string
  readonly kind: string | undefined
  /** What he was asked, as the advisor may see it: redacted and short. */
  readonly what: string
}

export interface Approval {
  readonly kind: string
  readonly what: string
  readonly at: number
}

interface Cell {
  readonly calls: Map<string, AskedCall>
  readonly open: Map<string, AskedCall & { readonly at: number }>
  readonly apexReplies: Map<string, number>
  readonly approvals: Map<string, (Approval & { readonly prompt: number })[]>
  /** Folders outside the project that OpenCode asked about, by tool call. It asks before it asks for the command itself. */
  readonly outside: Map<string, readonly string[]>
  /** When a call that acts on OpenCode itself was last tried. */
  touched: number
  lastReply: number
}

const CELL = Symbol.for("apex.own-answers.v2")
function cell(): Cell {
  const holder = globalThis as Record<symbol, Cell | undefined>
  return (holder[CELL] ??= { calls: new Map(), open: new Map(), apexReplies: new Map(), approvals: new Map(), outside: new Map(), touched: 0, lastReply: 0 })
}

function put<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > KEPT_MAX) map.delete(map.keys().next().value!)
}

/** A call that acts on OpenCode itself was tried. */
export function noteTouched(now: number = Date.now()): void {
  cell().touched = now
}

interface CallRef {
  readonly sessionID: string
  readonly source?: unknown
}

const callOf = ({ sessionID, source }: CallRef): string | undefined => {
  const id = (source as { id?: unknown } | null | undefined)?.id
  return typeof id === "string" ? `${sessionID}\n${id}` : undefined
}

/** OpenCode asked about folders outside the project (`external_directory`), whatever the answer. */
export function noteOutside(event: CallRef & { readonly resources?: readonly string[] }): void {
  const call = callOf(event)
  if (call !== undefined) put(cell().outside, call, [...(cell().outside.get(call) ?? []), ...(event.resources ?? [])])
}

/** … for this same tool call. */
export const outsideOf = (event: CallRef): readonly string[] => cell().outside.get(callOf(event) ?? "") ?? []

/** The hook saw a call that may reach the person. */
export function noteCall(event: { readonly sessionID: string; readonly source?: unknown; readonly action: string; readonly resources: readonly string[] }, call: AskedCall): void {
  put(cell().calls, requestKey(event.sessionID, event.source, event.action, event.resources), call)
}

/** apex is about to answer this prompt itself. */
export function noteApexReply(requestID: string, now: number = Date.now()): void {
  put(cell().apexReplies, requestID, now)
}

interface BusEvent {
  readonly type?: unknown
  readonly data?: unknown
}

/** `permission.asked` and `permission.replied`. `rootOf` finds the root of a session whose call the hook did not note. */
export async function noteAnswer(event: BusEvent, rootOf: (sessionID: string) => Promise<string>, now: number = Date.now()): Promise<void> {
  const state = cell()
  const data = (event.data ?? {}) as Record<string, unknown>
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
  if (event.type === "permission.asked") {
    if (typeof data.id !== "string" || typeof data.action !== "string") return
    const resources = Array.isArray(data.resources) ? data.resources.filter((one): one is string => typeof one === "string") : []
    const call = state.calls.get(requestKey(sessionID, data.source, data.action, resources))
    if (call) put(state.open, data.id, { ...call, at: now })
    return
  }
  if (event.type !== "permission.replied" || typeof data.requestID !== "string") return
  const asked = state.open.get(data.requestID)
  state.open.delete(data.requestID)
  const burst = now - state.lastReply < BURST_MS
  state.lastReply = now
  if (data.reply === "reject") {
    // Whoever sent it: a no by voice is a no of his too.
    state.approvals.delete(asked?.rootID ?? (await rootOf(sessionID)))
    return
  }
  if ((data.reply !== "once" && data.reply !== "always") || !asked || asked.kind === undefined || burst) return
  if (state.apexReplies.has(data.requestID) || now - asked.at < MIN_ANSWER_MS || !shownInWindow(asked.rootID, now)) return
  const prompt = newestPrompt(asked.rootID)?.at
  // With no message of his in this process, nothing tells what was tried since.
  if (prompt === undefined || state.touched >= prompt) return
  const kept = (state.approvals.get(asked.rootID) ?? []).filter((one) => one.kind !== asked.kind && one.prompt === prompt)
  put(state.approvals, asked.rootID, [...kept, { kind: asked.kind, what: asked.what, at: now, prompt }])
}

/** His own allow that stands for this kind of call now, if any. `rootOf`: what was written to a subagent of this root ends it too. */
export async function approvalOf(rootID: string, kind: string | undefined, rootOf: (sessionID: string) => Promise<string>, now: number = Date.now()): Promise<Approval | undefined> {
  const state = cell()
  const prompt = newestPrompt(rootID)?.at
  if (kind === undefined || prompt === undefined || state.touched >= prompt) return undefined
  const found = state.approvals.get(rootID)?.find((one) => one.kind === kind && one.prompt === prompt && now - one.at < APPROVAL_TTL_MS)
  if (!found) return undefined
  for (const sessionID of writtenSince(found.at)) if ((await rootOf(sessionID)) === rootID) return undefined
  return found
}

/** Test helper: forgets everything. */
export function resetOwnAnswers(): void {
  delete (globalThis as Record<symbol, Cell | undefined>)[CELL]
}