/**
 * apex for OpenCode Desktop (contract 1.22): the thin entry of the window half. Each part of the window lives in
 * its own module and is attached here:
 *   - gui/cred.ts: the credential card above the composer (slot `composer.before`); its header has the protocol.
 *   - gui/language.ts: tells the server which language this window reads (core/language.ts).
 *   - gui/presence.ts: reports the session this window shows and whether it is in use (core/ui-presence.ts).
 *   - gui/typed.ts: tells the server which messages the person sent from this window (core/typed-ledger.ts).
 *   - gui/settings.ts: the apex settings page (W2).
 *   - gui/plan-panel.ts: the plan panel with list, compact and Gantt views (W3).
 *   - gui/voice.ts: the voice strip above the composer (V1).
 *   - gui/call.ts: the voice call icon (drawn in voice.ts's toolbar slot) and its drawer above the composer (2.4.20).
 *   - gui/live-output.ts: the Live output panel, what a shell command prints while it runs (2.4.11).
 *   - gui/wb-panel.ts: the workbench panel with its tabs (W7, W11, W13; the tab interface is gui/wb-tab.ts).
 *   - gui/machines-panel.ts: the machines panel (experimental; shown only while the machines module is on).
 *
 * Each part attaches on its own: a failure in one is logged and the others still attach (the cred card first). One toast at the
 * end names every part that failed, with the reason of the first. Later lanes add one `guarded(…)` call each. Any edit under gui/ means the
 * person reloads the plugin and approves it again (gui/README.md).
 */

import plugin from "@opencode/plugin"
import { attachCall } from "./call"
import { createCallBridge } from "./call-bridge"
import { attachCred } from "./cred"
import { attachLiveOutput } from "./live-output"
import { attachMachinesPanel } from "./machines-panel"
import { attachPlanPanel } from "./plan-panel"
import { attachLanguage } from "./language"
import { attachPresence } from "./presence"
import { useHostFormats } from "./i18n"
import { attachSettings } from "./settings"
import { attachTyped } from "./typed"
import { attachVoice } from "./voice"
import { attachWorkbenchPanel } from "./wb-panel"
import { say, type WorkbenchKey } from "./workbench-text"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

interface Failure {
  readonly part: WorkbenchKey
  readonly reason: string
}

/** Attaches one part of the window. A failure is logged to the plugin console (English, for logs) and noted; it never stops the others. */
function guarded(failures: Failure[], name: string, part: WorkbenchKey, attach: () => void): void {
  try {
    attach()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`apex: ${name} did not attach: ${reason}`)
    failures.push({ part, reason })
  }
}

/** One toast, in the interface language, for all the parts that did not attach: several at once hid each other. */
function report(ctx: WindowCtx, failures: readonly Failure[]): void {
  if (failures.length === 0) return
  try {
    const locale = ctx.GetService("App").Locale()
    const names = failures.map((failure) => say(locale, failure.part)).join(", ")
    ctx.GetService("Toast").Error(say(locale, "init.unavailable", { name: names }), `${say(locale, "init.unavailableBody")} (${failures[0]!.reason.slice(0, 160)})`)
  } catch {
    // no toast: the console lines are enough
  }
}

export default plugin.defineWindow((ctx) => {
  // The window has no `Intl`: numbers and dates come from the host, in the interface language.
  try {
    useHostFormats(ctx.GetService("I18n") as never)
  } catch {
    // older host: the plain formatters in gui/i18n.ts stay
  }
  const failures: Failure[] = []
  guarded(failures, "language", "init.part.language", () => attachLanguage(ctx))
  guarded(failures, "credentials", "init.part.credentials", () => attachCred(ctx))
  guarded(failures, "presence", "init.part.presence", () => attachPresence(ctx))
  guarded(failures, "typed messages", "init.part.typed", () => attachTyped(ctx))
  guarded(failures, "settings", "init.part.settings", () => attachSettings(ctx))
  guarded(failures, "plan panel", "init.part.plan", () => attachPlanPanel(ctx))
  guarded(failures, "machines panel", "init.part.machines", () => attachMachinesPanel(ctx))
  const callBridge = createCallBridge()
  guarded(failures, "voice", "init.part.voice", () => attachVoice(ctx, callBridge))
  guarded(failures, "voice call", "init.part.call", () => attachCall(ctx, callBridge))
  guarded(failures, "workbench", "init.part.workbench", () => attachWorkbenchPanel(ctx))
  guarded(failures, "live output", "init.part.live", () => attachLiveOutput(ctx))
  report(ctx, failures)
})
