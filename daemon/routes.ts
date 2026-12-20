/**
 * Workbench routes on the daemon's control server (daemon/main.ts `control`, behind the bearer token).
 *
 * Each lane adds its own path prefix here: usage (W1), voice (V1), embeddings (W14). Phase 0 owns none, so every
 * path answers null and main.ts keeps its 404.
 */

export interface RouteReply {
  status: number
  body: unknown
}

/** The reply for a workbench path, or null when no lane owns it. */
export async function workbenchRoute(_method: string, _pathname: string, _body: Record<string, unknown>): Promise<RouteReply | null> {
  return null
}
