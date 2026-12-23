/**
 * A throwaway copy of a root session that writes its compaction summary (`idleCompact.mode: "hold"`).
 *
 * Why a copy: the root must not change while the summary is only being prepared (nothing in the session may move until the
 * summary is applied), and the copy starts from the same history, so the provider reads it from the prompt cache the root's
 * last turn just wrote. Same model, agent and system prompt as the root on purpose (changing any of them would break the
 * shared prefix). The cache is the point; whether the provider really shares it between the two sessions is checked by the
 * `cache read` figure the caller logs (docs/CONFIG.md, "Idle compact", "What was not verified").
 *
 * Flow (summarizeInFork), like core/memory-fork.ts `deliverViaFork` but it READS the reply before it deletes the copy:
 * POST fork → PATCH {archived, metadata.apexMemoryFork + apexCompactFork} → the prompt (resume) → wait for the copy's turn
 * (deadline) → read its last assistant message → DELETE, always. The copy may use no tool (advisor.ts denies every one).
 * Best-effort: never throws.
 *
 * Run: bun test/idle-compact-hold.test.ts
 */

import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { ensureArchived } from "./quiet-sessions.js"
import { deleteRequest, forkRequest, liveForkIO, SUMMARY_FORK_KEY, FORK_METADATA_KEY, sessionPath, type ForkIO } from "./memory-fork.js"
import { spentOf, type Spent } from "./hold-summary.js"

/** What the copy answered: the text of its last assistant message and whether that message is a clean answer. */
export interface ForkReply {
  readonly text: string
  /** The message called a tool (the copy must answer in text only). */
  readonly usedTools: boolean
  readonly error: boolean
  readonly spent: Spent
}

export interface SummaryIO extends Pick<ForkIO, "request" | "watchTurn" | "send" | "log" | "now"> {
  /** Archives the copy and waits for it. */
  archive(childID: string): Promise<boolean>
  /** Last assistant message of the copy; undefined when it has none or cannot be read. */
  reply(childID: string): Promise<ForkReply | undefined>
}

export type SummaryOutcome =
  | { readonly ok: true; readonly text: string; readonly spent: Spent }
  /** `spent` is what the copy cost even when its answer is not usable (a failed reply is still billed). */
  | { readonly ok: false; readonly reason: string; readonly spent?: Spent }

/** Pure: the tag of the copy, with the root it serves. */
export function summaryTagRequest(childID: string, rootID: string) {
  return {
    method: "PATCH" as const,
    path: sessionPath(childID),
    body: { archived: true, metadata: { [FORK_METADATA_KEY]: rootID, [SUMMARY_FORK_KEY]: rootID } },
  }
}

const settleWithin = <T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

export async function summarizeInFork(io: SummaryIO, rootID: string, prompt: string, timeoutMs: number): Promise<SummaryOutcome> {
  const started = io.now()
  const elapsed = () => `${Math.round((io.now() - started) / 1000)} s`
  let childID: string | undefined
  let watch: { done: Promise<"succeeded" | "failed">; cancel(): void } | undefined
  try {
    const create = forkRequest(rootID)
    const created = await io.request(create.method, create.path, create.body)
    const body = created.json as { data?: { id?: unknown }; id?: unknown } | undefined
    const id = body?.data?.id ?? body?.id
    if (!created.ok || typeof id !== "string" || id.length === 0) return { ok: false, reason: "the copy was not created" }
    childID = id
    io.log("info", `[apex.idle-compact] summary copy of ${rootID} → ${childID} created (${elapsed()})`)

    const tag = summaryTagRequest(childID, rootID)
    if (!(await io.request(tag.method, tag.path, tag.body)).ok) return { ok: false, reason: "the copy could not be marked as apex's" }
    // The tag archived it already; this is the same check the helper sessions get before a prompt, and a second chance.
    if (!(await io.archive(childID))) io.log("warn", `[apex.idle-compact] ${childID} may show in the session list (could not confirm it is archived)`)

    watch = io.watchTurn(childID)
    if (!(await io.send(childID, prompt))) return { ok: false, reason: "the prompt could not be sent to the copy" }
    const outcome = await settleWithin(watch.done, timeoutMs)
    if (outcome === "timeout") return { ok: false, reason: `the copy did not finish in ${Math.round(timeoutMs / 1000)} s` }
    const reply = await io.reply(childID)
    if (!reply) return { ok: false, reason: "the copy left no reply" }
    if (outcome === "failed" || reply.error) return { ok: false, reason: "the copy's turn failed", spent: reply.spent }
    if (reply.usedTools) return { ok: false, reason: "the copy called a tool instead of answering in text", spent: reply.spent }
    io.log("info", `[apex.idle-compact] ${childID} answered (${elapsed()})`)
    return { ok: true, text: reply.text, spent: reply.spent }
  } catch (error) {
    return { ok: false, reason: `error: ${String(error)}` }
  } finally {
    watch?.cancel()
    if (childID !== undefined) {
      const drop = deleteRequest(childID)
      const gone = await io.request(drop.method, drop.path).then(
        (reply) => reply.ok,
        () => false,
      )
      io.log(gone ? "info" : "warn", `[apex.idle-compact] ${childID} ${gone ? "deleted" : "could NOT be deleted"} (${elapsed()})`)
    }
  }
}

interface AssistantLike {
  readonly type?: unknown
  readonly error?: unknown
  readonly tokens?: unknown
  readonly content?: ReadonlyArray<{ type?: unknown; text?: unknown }>
}

/** Pure: the reply out of the copy's messages (`session.context`): its last assistant message. */
export function replyOf(messages: readonly unknown[]): ForkReply | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as AssistantLike
    if (message?.type !== "assistant") continue
    const parts = Array.isArray(message.content) ? message.content : []
    const text = parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n")
    return {
      text,
      usedTools: parts.some((part) => part?.type === "tool"),
      error: message.error !== undefined && message.error !== null,
      spent: spentOf(message.tokens),
    }
  }
  return undefined
}

/** The live version: server, bus (through liveForkIO) and ctx.session. */
export function liveSummaryIO(ctx: Plugin.Context): SummaryIO {
  const fork = liveForkIO(ctx)
  return {
    request: fork.request,
    watchTurn: fork.watchTurn,
    send: fork.send,
    log: fork.log,
    now: fork.now,
    archive: (childID) => ensureArchived(ctx, childID),
    reply: (childID) =>
      Effect.runPromise(ctx.session.context({ sessionID: childID as never })).then(
        (messages) => replyOf(messages as readonly unknown[]),
        () => undefined,
      ),
  }
}
