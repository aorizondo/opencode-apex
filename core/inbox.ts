/**
 * What waits in a session's inbox: messages OpenCode took and has not given to the agent yet. Its context does not show them, and the
 * hooks of this process saw only those sent since it started (core/typed-ledger.ts).
 */

import { serverJson } from "./ui-server.js"

export interface InboxItem {
  readonly id: string
  readonly type: string
  readonly payload?: { readonly text?: unknown; readonly metadata?: unknown }
}

/** Undefined: it could not be read. */
type InboxReader = (directory: string, sessionID: string) => Promise<readonly InboxItem[] | undefined>

/** A permission waits for it. */
const TIMEOUT_MS = 1500

const fromServer: InboxReader = async (directory, sessionID) => {
  const reply = await serverJson(directory, TIMEOUT_MS)("GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`)
  const items = reply?.status === 200 ? (reply.body as { data?: unknown } | null)?.data : undefined
  return Array.isArray(items) ? items.filter((item): item is InboxItem => typeof item?.id === "string" && typeof item.type === "string") : undefined
}

let reader = fromServer

export const readInbox: InboxReader = async (directory, sessionID) => reader(directory, sessionID).catch(() => undefined)

/** Test helper: reads from here instead of the server. */
export function useInbox(other: InboxReader = fromServer): void {
  reader = other
}
