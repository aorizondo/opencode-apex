/**
 * Tells the person, once per version, that apex cannot recognise his messages: after an update OpenCode does not load apex's window part
 * (gui/typed.ts) until he approves it, and without it every risky call asks him (core/typed-ledger.ts). Said only when that has just cost
 * him a prompt, and no window of Desktop or Web has said that it can vouch for what is typed in it.
 */

import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { sayHidden } from "./hidden-messages.js"
import { speaking } from "./language.js"
import { pluginLog } from "./plugin-log.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/advisor-text.js"
import { typedWindowPresent } from "./typed-ledger.js"
import { APEX_VERSION } from "./version.js"

const say = personSay(EN, ES)
const TOLD_KEY = "apex:advisor:typed-notice"
/** A window that is open says hello every 20 s: before this, nobody has had the time to. */
export const SETTLE_MS = 60_000
const started = Date.now()

/** A risky call was left to him because nothing marks his messages. Never throws, and the prompt does not wait for it. */
export async function noteUnheard(ctx: Plugin.Context, rootID: string, now: number = Date.now()): Promise<void> {
  try {
    if (now - started < SETTLE_MS || typedWindowPresent(now)) return
    if ((await Effect.runPromise(ctx.storage.get(TOLD_KEY))) === APEX_VERSION) return
    await Effect.runPromise(ctx.storage.set(TOLD_KEY, APEX_VERSION))
    await sayHidden(ctx, rootID, speaking(ctx, rootID, () => say("notRecognised")))
  } catch (error) {
    pluginLog("warn", `[apex.advisor] the notice about unrecognised messages was not sent: ${String(error)}`)
  }
}
