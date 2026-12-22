/**
 * Workbench routes on the daemon's control server (daemon/main.ts `control`, behind the bearer token).
 *
 * Each lane owns one path prefix and its own module: `/workbench/usage/` → daemon/usage.ts (W1),
 * `/workbench/voice/` → daemon/voice.ts (V1), `/workbench/embed/` → daemon/embed.ts (W14). A module answers null
 * for a path it does not know, and main.ts keeps its 404.
 */
import { embedRoute } from "./embed.js"
import { usageRoute } from "./usage.js"
import { voiceRoute } from "./voice.js"

export interface RouteReply {
  status: number
  body: unknown
}

/**
 * The reply for a workbench path, or null when no lane owns it. The daemon has no plugin config, so the switch
 * (`workbench.enabled`) travels as `workbench: true` in the body: without it the route answers 404, the same as an
 * unknown path, and no store is opened or rolled up.
 */
export async function workbenchRoute(method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null> {
  const embed = pathname.startsWith("/workbench/embed/")
  const owned = pathname.startsWith("/workbench/usage/") || pathname.startsWith("/workbench/voice/") || embed
  if (!owned) return null
  // The embed lane answers null when the switch is off: main.ts then gives the same 404 as for an unknown path.
  if (body.workbench !== true) return embed ? null : { status: 404, body: { error: `no route ${method} ${pathname}` } }
  if (pathname.startsWith("/workbench/usage/")) return usageRoute(method, pathname, body)
  if (embed) return embedRoute(method, pathname, body)
  return voiceRoute(method, pathname, body)
}
