/**
 * Helper sessions (the advisor's and the librarian's) run in their own sessions and directories, and their
 * turns are not the person's work. They must not show as unread nor send phone pushes, like the title agent.
 *
 * - `ensureArchived`: before each prompt to a helper session (and when one is created), archives it and waits.
 * - `quietPass`: after every pass (advisor or librarian, any outcome), marks the session read and archives it
 *   (view + archive, advisor-session.ts `markAdvisorSessionRead`). Only apex's own helper sessions: any other
 *   session is left alone. Best-effort: never throws.
 * - `registerQuietPush`: a `push` `send` hook that skips the phone notifications of quiet sessions: apex's helper
 *   sessions, and the sessions of the agents in `notifications.quietAgents`. Attention notifications (a form or a
 *   permission that needs the person) still go out. Absent on older OpenCode: no-op.
 *
 * Run: bun test/quiet-sessions.test.ts
 */

import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { Scope } from "effect"
import { featureOff, hostHas, logOnce } from "./compat.js"
import { pluginLog } from "./plugin-log.js"
import { isAdvisorSession, markAdvisorSessionRead, type ServerCall } from "./advisor-session.js"
import { isLibrarianSession, LIBRARIAN_AGENT_ID } from "./learn-librarian.js"
import { ADVISOR_AGENT_ID } from "./advisor-agent.js"
import { RUNNER_AGENT_ID } from "./tools-run.js"
import { BRAIN_AGENT_ID } from "./voice/brain.js"
import { HEX_AGENT_ID } from "./hex-agent-id.js"

/** The session facts the push hook reads: its metadata and its agent (`Session.Info.agent`, optional). */
type SessionFacts = { metadata: Record<string, unknown> | undefined; agent: string | undefined }

// Process-wide, bounded: a session's metadata and agent do not change between its pushes. A failed lookup is not cached.
const FACTS_MAX = 500
const facts = new Map<string, SessionFacts>()

/** Throws when the session cannot be read. */
async function sessionFacts(ctx: Plugin.Context, sessionID: string): Promise<SessionFacts> {
  const known = facts.get(sessionID)
  if (known) return known
  const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as
    | { metadata?: Record<string, unknown>; agent?: string }
    | undefined
  const value = { metadata: info?.metadata, agent: info?.agent }
  if (facts.size >= FACTS_MAX) facts.clear()
  facts.set(sessionID, value)
  return value
}

/** Advisor or librarian session: known in this process, or marked in its metadata by another one. Never throws. */
export async function isHelperSession(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  if (isAdvisorSession(sessionID) || isLibrarianSession(sessionID)) return true
  try {
    const meta = (await sessionFacts(ctx, sessionID)).metadata
    return meta?.apexAdvisorFor !== undefined || meta?.apexLibrarian !== undefined || meta?.apexCall !== undefined
  } catch {
    return false
  }
}

/**
 * Archives a helper session BEFORE it gets a prompt, and waits for it, as OpenCode's own `home_memory` does with its
 * maintenance session (packages/core/src/plugin/home-memory.ts `prepareMaintenanceSession`: `session.update({ archived:
 * true })` is awaited before the session is used). Archived sessions stay out of the person's list and never show as unread
 * work. Call it right before each `session.prompt` to a helper session (advisor, librarian) and when one is created.
 *
 * What OpenCode does with an archived session, from its source (v2.6.0 and v2.6.6, the same): a prompt neither unarchives it
 * nor is refused by it. `Unarchived` is the only event that clears `time_archived` (packages/core/src/session/projector.ts
 * 1091-1094), and it is published only by `Session.unarchive`, which only the host's `session.update({ archived: false })`
 * (packages/core/src/plugin/host.ts 644) and `PATCH /api/session/:id` (packages/server/src/handlers/session.ts 320) call; no
 * prompt or admission code reads `archived`. So archiving first holds until a person unarchives it, and this check, which
 * costs one local `session.get`, puts it back before the next prompt.
 *
 * An archive failure never blocks the helper: it is logged once (not on every prompt) and the work goes on. Returns whether
 * the session is archived. Never throws.
 */
export async function ensureArchived(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  try {
    const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as { time?: { archived?: unknown } } | undefined
    if (info?.time?.archived) return true
  } catch {
    // Not readable (or an OpenCode without the field): archiving is idempotent, so try it anyway.
  }
  try {
    await Effect.runPromise(ctx.session.update({ sessionID: sessionID as never, archived: true } as never))
    return true
  } catch (error) {
    logOnce("archive-helper-session", "warn", `[apex.quiet] could not archive a helper session (${sessionID}); it may show in the session list: ${String(error)}`)
    return false
  }
}

/** A helper pass ended (any outcome): the session is marked read and archived. `enabled` false: no-op. Never throws. */
export async function quietPass(ctx: Plugin.Context, sessionID: string, call: ServerCall, enabled = true): Promise<void> {
  if (!enabled) return
  try {
    // Only apex's own helper sessions: a person's session (or one that cannot be read) is never marked or archived.
    if (!(await isHelperSession(ctx, sessionID))) return
    if (!(await markAdvisorSessionRead(ctx, sessionID, call))) pluginLog("warn", `[apex.quiet] could not mark helper session read ${sessionID}`)
  } catch (error) {
    pluginLog("warn", `[apex.quiet] helper pass cleanup failed: ${String(error)}`)
  }
}

/** apex's own background agents: always quiet, whatever `notifications.quietAgents` says (that list is for the person's agents). */
// Read when asked, not at load: these modules import each other, and a constant here would run before theirs exist.
const isOwnAgent = (id: string): boolean => id === ADVISOR_AGENT_ID || id === LIBRARIAN_AGENT_ID || id === RUNNER_AGENT_ID || id === BRAIN_AGENT_ID || id === HEX_AGENT_ID

/** Quiet for pushes: apex's helper sessions, or a session whose agent is in `quietAgents`. Lookup errors throw. */
async function isQuietSession(ctx: Plugin.Context, sessionID: string, quietAgents: ReadonlyArray<string>): Promise<boolean> {
  if (isAdvisorSession(sessionID) || isLibrarianSession(sessionID)) return true
  const session = await sessionFacts(ctx, sessionID)
  if (session.metadata?.apexAdvisorFor !== undefined || session.metadata?.apexLibrarian !== undefined || session.metadata?.apexCall !== undefined || session.metadata?.apexHex !== undefined) return true
  // The throwaway copy that writes a held compaction summary (core/summary-fork.ts) is apex's helper too.
  if (session.metadata?.apexCompactFork !== undefined) return true
  return session.agent !== undefined && (isOwnAgent(session.agent) || quietAgents.includes(session.agent))
}

/**
 * Registers the push `send` hook. Quiet sessions' non-attention notifications are skipped. Never fails.
 * A session that cannot be read keeps its notification.
 */
export function registerQuietPush(ctx: Plugin.Context, quietAgents: ReadonlyArray<string>): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // A host without experimental.push (the capability is looked at, not the version): nothing to skip.
    if (!hostHas(ctx, "experimental.push.hook")) return featureOff("quiet pushes (helper sessions and notifications.quietAgents)", "this OpenCode has no ctx.experimental.push")
    yield* ctx.experimental.push.hook("send", (event) =>
      Effect.promise(async () => {
        // Credential pushes (ui.ts `apex-cred:`) are never skipped: the device probe depends on them going out.
        if (event.attention || event.id.startsWith("apex-cred:")) return
        try {
          if (await isQuietSession(ctx, event.sessionID, quietAgents)) event.skip = true
        } catch (error) {
          pluginLog("warn", `[apex.quiet] push check failed, notification kept: ${String(error)}`)
        }
      }),
    )
  })
}
