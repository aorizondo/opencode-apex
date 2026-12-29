/**
 * Identity of one project on the `apex` MCP bridge (daemon/bridge.ts), without the MCP SDK: the plugin
 * loads this to write its MCP entry, the daemon to check it. Only `node:crypto`.
 *
 *   url      http://127.0.0.1:<port>/apex/<id>          id = base64url({ d: directory, s: server, e: sources })
 *   header   authorization: Bearer <mac>                 mac = HMAC-SHA256(key, "apex-bridge/1\n" + id)
 */

import { createHmac, timingSafeEqual } from "node:crypto"

export const BRIDGE_PREFIX = "/apex/"

// ---------------------------------------------------------------------------
// Identity: what the plugin writes into the MCP entry and the daemon checks
// ---------------------------------------------------------------------------

export interface BridgeIdentity {
  /** The project folder. */
  readonly directory: string
  /** Base URL of the OpenCode server the project runs on ("" = unknown). */
  readonly server: string
  /** `events.sources`, as a comma-separated list. */
  readonly sources: string
}

const trimSlash = (value: string) => value.replace(/\/+$/, "")

/** `<id>` of the path: the identity, base64url of JSON. Public data; the secret is the mac. */
export function bridgeId(identity: BridgeIdentity): string {
  return Buffer.from(JSON.stringify({ d: identity.directory, s: trimSlash(identity.server), e: identity.sources }), "utf8").toString("base64url")
}

/** The secret of one project: HMAC of its id with the daemon's key. Deterministic, so a daemon restart keeps every entry valid. */
export function bridgeMac(key: string, id: string): string {
  return createHmac("sha256", key).update(`apex-bridge/1\n${id}`).digest("hex")
}

/** The path and the secret header value of a project (what the plugin puts in the MCP entry). */
export function bridgeEntryParts(key: string, identity: BridgeIdentity): { path: string; secret: string } {
  const id = bridgeId(identity)
  return { path: `${BRIDGE_PREFIX}${id}`, secret: bridgeMac(key, id) }
}

export function parseBridgePath(pathname: string): { id: string; identity: BridgeIdentity } | null {
  const match = /^\/apex\/([A-Za-z0-9_-]+)\/?$/.exec(pathname)
  if (!match) return null
  try {
    const parsed = JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8")) as { d?: unknown; s?: unknown; e?: unknown }
    if (typeof parsed.d !== "string" || parsed.d.length === 0 || typeof parsed.s !== "string" || typeof parsed.e !== "string") return null
    return { id: match[1]!, identity: { directory: parsed.d, server: trimSlash(parsed.s), sources: parsed.e } }
  } catch {
    return null
  }
}

export function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

