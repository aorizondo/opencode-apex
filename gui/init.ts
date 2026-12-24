/**
 * apex for OpenCode Desktop (contract 1.22): the thin entry of the window half. Each part of the window lives in
 * its own module and is attached here:
 *   - gui/cred.ts: the credential card above the composer (slot `composer.before`); its header has the protocol.
 *   - gui/presence.ts: reports the session this window shows and whether it is in use (core/ui-presence.ts).
 *   - gui/settings.ts: the apex settings page (W2).
 *   - gui/plan-panel.ts: the plan panel with list, compact and Gantt views (W3).
 *   - gui/voice.ts: the voice strip above the composer (V1).
 *   - gui/call.ts: the voice call icon (drawn in voice.ts's toolbar slot) and its drawer above the composer (2.4.20).
 *   - gui/live-output.ts: the Live output panel, what a shell command prints while it runs (2.4.11).
 *   - gui/wb-panel.ts: the workbench panel with its tabs (W7, W11, W13; the tab interface is gui/wb-tab.ts).
 *
 * Each part attaches on its own: a failure in one is logged and toasted, and the others still attach (the cred card
 * first). Later lanes add one `guarded(…)` call each. Any edit under gui/ means the
 * person reloads the plugin and approves it again (gui/README.md).
 */

import plugin from "@opencode/plugin"
import { attachCall } from "./call"
import { createCallBridge } from "./call-bridge"
import { attachCred } from "./cred"
import { attachLiveOutput } from "./live-output"
import { attachPlanPanel } from "./plan-panel"
import { attachPresence } from "./presence"
import { attachSettings } from "./settings"
import { attachVoice } from "./voice"
import { attachWorkbenchPanel } from "./wb-panel"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

/** Attaches one part of the window. A failure is logged to the plugin console and toasted; it never stops the others. */
function guarded(ctx: WindowCtx, name: string, attach: () => void): void {
  try {
    attach()
  } catch (error) {
    console.error(`apex: ${name} did not attach: ${error instanceof Error ? error.message : String(error)}`)
    try {
      ctx.GetService("Toast").Error(`apex: ${name} is unavailable`, `${error instanceof Error ? error.message : String(error)}. The rest of apex still works.`)
    } catch {
      // no toast: the console line is enough
    }
  }
}

export default plugin.defineWindow((ctx) => {
  guarded(ctx, "credentials", () => attachCred(ctx))
  guarded(ctx, "presence", () => attachPresence(ctx))
  guarded(ctx, "settings", () => attachSettings(ctx))
  guarded(ctx, "plan panel", () => attachPlanPanel(ctx))
  const callBridge = createCallBridge()
  guarded(ctx, "voice", () => attachVoice(ctx, callBridge))
  guarded(ctx, "voice call", () => attachCall(ctx, callBridge))
  guarded(ctx, "workbench", () => attachWorkbenchPanel(ctx))
  guarded(ctx, "live output", () => attachLiveOutput(ctx))
})
