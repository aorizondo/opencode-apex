/**
 * Helper sessions (the advisor's and the librarian's) run in their own sessions and directories, and their
 * turns are not the person's work. They must not show as unread nor send phone pushes, like the title agent.
 *
 * - `quietPass`: after every pass (advisor or librarian, any outcome), marks the session read and archives it
 *   (view + archive, advisor-session.ts `markAdvisorSessionRead`). Best-effort: never throws.
 * - `registerQuietPush`: a `push` `send` hook that skips the phone notifications of helper sessions. Attention
 *   notifications (a form or a permission that needs the person) still go out. Absent on older OpenCode: no-op.
 *
 * Run: bun test/quiet-sessions.test.ts
 */

import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { Scope } from "effect"
import { pluginLog } from "./plugin-log.js"
import { isAdvisorSession, markAdvisorSessionRead, sessionMetadata, type ServerCall } from "./advisor-session.js"
import { isLibrarianSession } from "./learn-librarian.js"

/** Advisor or librarian session: known in this process, or marked in its metadata by another one. */
export async function isHelperSession(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  if (isAdvisorSession(sessionID) || isLibrarianSession(sessionID)) return true
  const meta = await sessionMetadata(ctx, sessionID)
  return meta?.apexAdvisorFor !== undefined || meta?.apexLibrarian !== undefined
}

/** A helper pass ended (any outcome): the session is marked read and archived. `enabled` false: no-op. Never throws. */
export async function quietPass(ctx: Plugin.Context, sessionID: string, call: ServerCall, enabled = true): Promise<void> {
  if (!enabled) return
  try {
    if (!(await markAdvisorSessionRead(ctx, sessionID, call))) pluginLog("warn", `[apex.quiet] could not mark helper session read ${sessionID}`)
  } catch (error) {
    pluginLog("warn", `[apex.quiet] helper pass cleanup failed: ${String(error)}`)
  }
}

/** Registers the push `send` hook. Helper sessions' non-attention notifications are skipped. Never fails. */
export function registerQuietPush(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // Older OpenCode has no experimental.push: nothing to skip.
    const push = (ctx as unknown as { experimental?: { push?: { hook?: unknown } } }).experimental?.push
    if (typeof push?.hook !== "function") return
    yield* ctx.experimental.push.hook("send", (event) =>
      Effect.promise(async () => {
        if (event.attention) return
        try {
          if (await isHelperSession(ctx, event.sessionID)) event.skip = true
        } catch (error) {
          pluginLog("warn", `[apex.quiet] push check failed, notification kept: ${String(error)}`)
        }
      }),
    )
  })
}
