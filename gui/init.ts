/**
 * apex for OpenCode Desktop (contract 1.22): the thin entry of the window half. Each part of the window lives in
 * its own module and is attached here:
 *   - gui/cred.ts: the credential card above the composer (slot `composer.before`); its header has the protocol.
 *
 * Later lanes (settings, plan panel, workbench, voice) add one `attach…(ctx)` call each. Any edit under gui/ means
 * the person reloads the plugin and approves it again (gui/README.md).
 */

import plugin from "@opencode/plugin"
import { attachCred } from "./cred"

export default plugin.defineWindow((ctx) => {
  attachCred(ctx)
})
