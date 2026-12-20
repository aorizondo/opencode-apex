/**
 * apex for OpenCode Desktop (contract 1.22): the thin entry of the window half. Each part of the window lives in
 * its own module and is attached here:
 *   - gui/cred.ts: the credential card above the composer (slot `composer.before`); its header has the protocol.
 *   - gui/settings.ts: the apex settings page (W2).
 *   - gui/plan-panel.ts: the plan panel with list, compact and Gantt views (W3).
 *   - gui/voice.ts: the voice strip above the composer (V1).
 *
 * Later lanes (workbench, memory, proposals) add one `attach…(ctx)` call each. Any edit under gui/ means the person
 * reloads the plugin and approves it again (gui/README.md).
 */

import plugin from "@opencode/plugin"
import { attachCred } from "./cred"
import { attachPlanPanel } from "./plan-panel"
import { attachSettings } from "./settings"
import { attachVoice } from "./voice"

export default plugin.defineWindow((ctx) => {
  attachCred(ctx)
  attachSettings(ctx)
  attachPlanPanel(ctx)
  attachVoice(ctx)
})
