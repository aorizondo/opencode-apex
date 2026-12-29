/**
 * The plugin side of the live output view (core/shell-live.ts has the logic and the tests): the session facts from
 * `ctx.session`, the running list from the server's own HTTP API, and the event feed. ui.ts registers the handlers
 * and the subscription; the module `ui` is where the `apex-ui` RPC lives, so the view needs it (not the workbench).
 */

import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { resolveRootSessionID } from "./advisor-session.js"
import { applyEvent, registryOf, shellLiveHandlers, type SessionFacts, type ShellInfoLike } from "./shell-live.js"
import { serverJson } from "./ui-server.js"
import { outboundRedact } from "../redact.js"

/** `shell.live` event body: ids only (the command text and the output travel only in the replies, redacted). */
export interface ShellLiveEvent {
  rootID: string
  sessionID: string
  id: string
  change: "started" | "ended"
  /** `shell.liveOutput.autoOpen`: the window opens the view when a command of its session starts. */
  autoOpen: boolean
  /** `shell.liveOutput.follow`: while the view is on screen, a command that starts becomes the one it shows. */
  follow: boolean
}

const FACTS_TTL_MS = 30_000
const FACTS_CAP = 500

export interface ShellLiveOptions {
  directory: string
  autoOpen: () => boolean
  follow: () => boolean
  /** Tests give their own; live code uses the apex redactor. */
  redact?: (text: string) => string | undefined
}

export function createShellLive(ctx: Plugin.Context, options: ShellLiveOptions) {
  const registry = registryOf(options.directory)
  const facts = new Map<string, { at: number; value: SessionFacts | undefined }>()

  const session = async (sessionID: string): Promise<SessionFacts | undefined> => {
    const hit = facts.get(sessionID)
    if (hit && Date.now() - hit.at < FACTS_TTL_MS) return hit.value
    let value: SessionFacts | undefined
    try {
      const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as { agent?: unknown; projectID?: unknown } | undefined
      if (info) {
        value = {
          rootID: await resolveRootSessionID(ctx, sessionID),
          ...(typeof info.agent === "string" ? { agent: info.agent } : {}),
          ...(typeof info.projectID === "string" ? { projectID: info.projectID } : {}),
        }
      }
    } catch {
      value = undefined
    }
    if (facts.size >= FACTS_CAP) facts.clear()
    facts.set(sessionID, { at: Date.now(), value })
    return value
  }

  const handlers = shellLiveHandlers({
    registry,
    session,
    running: async () => {
      const reply = await serverJson(options.directory)("GET", "/api/shell")
      const data = (reply?.body as { data?: unknown } | undefined)?.data
      return reply && reply.status < 300 && Array.isArray(data) ? (data as ShellInfoLike[]) : []
    },
    redact: options.redact ?? ((text) => outboundRedact?.(text)),
    follow: options.follow,
  })

  return {
    handlers,
    /** Feeds one OpenCode event; calls `emit` with the `shell.live` body for a command tied to a session. Never throws. */
    async onEvent(event: { type?: unknown; data?: unknown; location?: { directory?: unknown } }, emit: (data: ShellLiveEvent) => void): Promise<void> {
      try {
        // The event stream may carry other projects: this instance keeps its own directory's commands.
        const where = event.location?.directory
        if (typeof where === "string" && where !== options.directory) return
        const applied = applyEvent(registry, event)
        if (!applied?.rec.sessionID) return
        const owner = await session(applied.rec.sessionID)
        if (!owner) return
        emit({ rootID: owner.rootID, sessionID: applied.rec.sessionID, id: applied.rec.id, change: applied.change, autoOpen: options.autoOpen(), follow: options.follow() })
      } catch {
        // A view must never disturb OpenCode's own event handling.
      }
    },
  }
}
