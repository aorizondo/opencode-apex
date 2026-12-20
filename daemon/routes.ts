/**
 * Workbench routes on the daemon's control server (daemon/main.ts `control`, behind the bearer token).
 *
 * Each lane owns one path prefix and its own module: `/workbench/usage/` → daemon/usage.ts (W1),
 * `/workbench/voice/` → daemon/voice.ts (V1). Embeddings (W14) will add `/workbench/embed/`. A module answers null
 * for a path it does not know, and main.ts keeps its 404.
 */
import { usageRoute } from "./usage.js"
import { voiceRoute } from "./voice.js"

export interface RouteReply {
  status: number
  body: unknown
}

/** The reply for a workbench path, or null when no lane owns it. */
export async function workbenchRoute(method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null> {
  if (pathname.startsWith("/workbench/usage/")) return usageRoute(method, pathname, body)
  if (pathname.startsWith("/workbench/voice/")) return voiceRoute(method, pathname, body)
  return null
}
