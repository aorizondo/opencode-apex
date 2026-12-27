/**
 * Calls the apex MCP bridge makes to an OpenCode server, whoever runs the bridge (the stdio
 * process of mcp/apex-events.ts or the daemon, daemon/bridge.ts): the redaction RPC and the
 * session lookup. `headers` is read by the caller on every call (the password may be rewritten).
 */

import { rpcUrl } from "../core/server-endpoint.js"
import type { RedactAnswer, RedactRequest } from "./events-core.js"
import { isAutomationMessage } from "./events-core.js"
import { locationFromSessionBody, type SessionLocation } from "./session-location.js"

export async function redactVia(input: {
  readonly baseUrl: string
  readonly directory: string
  readonly headers: Record<string, string>
  readonly events: readonly RedactRequest[]
  readonly fetch?: typeof fetch
}): Promise<RedactAnswer> {
  if (!input.baseUrl) return { error: "no OpenCode server URL" }
  const response = await (input.fetch ?? fetch)(rpcUrl(input.baseUrl, "redact", input.directory), {
    method: "POST",
    headers: { "content-type": "application/json", ...input.headers },
    body: JSON.stringify({ input: { events: input.events } }),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await response.text()
  if (!response.ok) return { error: `redaction RPC HTTP ${response.status}` }
  try {
    // The RPC wraps its output in `output` (`{ output: { events } }`).
    const body = JSON.parse(text) as { output?: RedactAnswer } & RedactAnswer
    return body.output ?? body
  } catch {
    return { error: "redaction RPC answered something that is not JSON" }
  }
}

/** `GET /api/session/:id` → its location; null when the session does not exist; throws on a transport failure. */
export async function lookupSessionVia(input: {
  readonly baseUrl: string
  readonly sessionID: string
  readonly headers: Record<string, string>
  readonly fetch?: typeof fetch
}): Promise<SessionLocation | null> {
  if (!input.baseUrl) throw new Error("no OpenCode server URL")
  const response = await (input.fetch ?? fetch)(`${input.baseUrl}/api/session/${encodeURIComponent(input.sessionID)}`, {
    headers: input.headers,
    signal: AbortSignal.timeout(10_000),
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`session lookup HTTP ${response.status}`)
  return locationFromSessionBody(await response.json())
}

/** Messages read to find the user message that opened the turn: a turn with more steps than this stays unknown. */
const TURN_MESSAGES = 100

/** Who opened the last turn of a session: its last user message (`GET /api/session/:id/message`, newest first). null when it is not among them. */
export async function lookupTurnVia(input: {
  readonly baseUrl: string
  readonly sessionID: string
  readonly headers: Record<string, string>
  readonly fetch?: typeof fetch
}): Promise<"automation" | "user" | null> {
  if (!input.baseUrl) throw new Error("no OpenCode server URL")
  const response = await (input.fetch ?? fetch)(`${input.baseUrl}/api/session/${encodeURIComponent(input.sessionID)}/message?order=desc&limit=${TURN_MESSAGES}`, {
    headers: input.headers,
    signal: AbortSignal.timeout(3_000),
  })
  if (!response.ok) throw new Error(`message list HTTP ${response.status}`)
  const body = (await response.json()) as { data?: unknown }
  const list = Array.isArray(body.data) ? (body.data as Record<string, unknown>[]) : []
  const opener = list.find((message) => message?.type === "user")
  return opener ? (isAutomationMessage(opener) ? "automation" : "user") : null
}
