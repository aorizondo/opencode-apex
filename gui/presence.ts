/**
 * apex presence for OpenCode Desktop and Web (contract 1.22): reports the session this window shows and whether the
 * person is using it, to `ui.presence` (core/ui-presence.ts). core/cred-ui.ts reads it to decide when the phone form
 * opens for a credential request on that session.
 *
 *   - Reports: on load, on every route change, on every visibility change, and every 20 s (the server keeps a
 *     report 45 s, so one missed beat does not drop the window).
 *   - Client: "web" when `App.Platform` is "web", else "desktop".
 *   - Focus: the API has no window-focus signal, only `VisibilityChanged` (hidden or minimized). So `focused` means
 *     visible and showing a session. `activeAt` is the last route change or the last time the window became visible.
 *   - Carries no secrets: no values, no tokens, no settings.
 *
 * Window half only. Imports nothing from core/ or client/ (Desktop loads gui/ raw).
 */

import plugin from "@opencode/plugin"
import { RPC_ID } from "./cred-types"

const REPORT_EVERY_SECONDS = 20

/**
 * This window's presence instance, chosen when the window loads. The same ID goes with its credential claims
 * (`cred.claim` `instance`), so the server knows which claim belongs to a window that is still there.
 */
export const windowInstance = `window-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

/** Attaches the presence reports of this window. Errors are logged by the caller (gui/init.ts). */
export function attachPresence(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Server = ctx.GetService("Server")
  const client = App.Platform === "web" ? "web" : "desktop"
  const instance = windowInstance
  let visible = true
  let activeAt = Date.now()

  function report(): void {
    const route = App.Route()
    const sessionID = route.kind === "session" ? route.sessionId : undefined
    const input = {
      client,
      instance,
      ...(sessionID ? { sessionID } : {}),
      ...(route.directory ? { directory: route.directory } : {}),
      focused: visible && sessionID !== undefined,
      activeAt,
    }
    try {
      // The window's own server: the RPC without a server key goes where the window works (as gui/settings.ts).
      void Server.RpcAsync(RPC_ID, "ui.presence", input, { directory: route.directory }).catch(() => undefined)
    } catch {
      // the next beat sends it again
    }
  }

  const beat = (): void => {
    report()
    task.delay(REPORT_EVERY_SECONDS, beat)
  }

  App.RouteChanged.Connect(() => {
    activeAt = Date.now()
    report()
  })
  App.VisibilityChanged.Connect((shown: boolean) => {
    visible = shown === true
    if (visible) activeAt = Date.now()
    report()
  })
  beat()
}
