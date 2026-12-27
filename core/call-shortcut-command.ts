/**
 * `/apex-call-shortcut install [keys] | remove | status` (2.4.32): the global keyboard shortcut of the voice call
 * (core/call-shortcut.ts says what it writes). `install` shows the plan and asks in a form of the session; nothing is written
 * before the person chooses Install. Answers only to the person (core/hidden-messages.ts), without a model turn.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin/effect"
import { applyPlan, DEFAULT_KEYS, describePlan, planInstall, removeAll, statusLines, type Sys } from "./call-shortcut.js"
import { commandArgument } from "./command-args.js"
import { sayHidden } from "./hidden-messages.js"
import type { FormDraft } from "./ui-forms.js"
import { CHOICE_KEY } from "./ui-forms.js"
import { createForm, getForm, serverJson } from "./ui-server.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/call-text.js"
import { commandText, speaking } from "./language.js"

const say = personSay(EN, ES)
const tag = (text: string): string => say("tag", { text })


export interface ShortcutDeps {
  readonly sys: Sys
  /** The apex-call script of this apex. */
  readonly bin: string
  /** Shows the plan before the question (the form itself has little room). */
  readonly show?: (text: string) => Promise<void>
  /** Asks the person to confirm; false when they decline, never answer or no form could be shown. */
  readonly confirm: (title: string) => Promise<boolean>
}

export const realSys = (): Sys => ({
  home: homedir(),
  env: process.env,
  platform: process.platform,
  run(command, args) {
    const done = spawnSync(command, [...args], { encoding: "utf8", timeout: 8000 })
    return { ok: done.status === 0, out: `${done.stdout ?? ""}${done.stderr ?? ""}` }
  },
})

/** The text of the command. Pure apart from the files and calls behind `deps`. */
export async function runShortcutCommand(deps: ShortcutDeps, argument: string): Promise<string> {
  const [verb, ...rest] = argument.trim().split(/\s+/).filter(Boolean)
  if (verb === "status" && rest.length === 0) return say("tagLines", { text: statusLines(deps.sys).join("\n") })
  if (verb === "remove" && rest.length === 0) return say("tagLines", { text: removeAll(deps.sys).join("\n") })
  if (verb !== "install") return tag(say("usage", { keys: DEFAULT_KEYS }))
  const plan = planInstall(deps.sys, rest.join("+").replace(/\++/g, "+") || DEFAULT_KEYS, deps.bin)
  if (typeof plan === "string") return tag(plan)
  const shown = describePlan(plan)
  if (plan.clash) return tag(say("nothingWritten", { plan: shown }))
  // Desktops this does not drive have nothing to confirm: the steps are the answer.
  if (plan.files.length === 0) return say("tagLines", { text: shown })
  await deps.show?.(tag(say("willDo", { plan: shown })))
  if (!(await deps.confirm(say("confirm", { keys: plan.keys })))) return tag(say("notConfirmed", { plan: shown }))
  return say("tagLines", { text: `${applyPlan(deps.sys, plan).join("\n")}\n${say("tryIt", { keys: plan.keys })}` })
}

const CONFIRM_MS = 5 * 60_000

export function registerCallShortcut(ctx: Plugin.Context, options: { directory: string }): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-call-shortcut",
        description: commandText(ctx, "apex-call-shortcut"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const text = yield* Effect.promise(() => speaking(ctx, sessionID, async () => {
              try {
                const bin = fileURLToPath(new URL("../bin/apex-call.mjs", import.meta.url))
                return await runShortcutCommand({ sys: realSys(), bin, show: (line) => sayHidden(ctx, sessionID, line), confirm: (title) => confirmInForm(options.directory, sessionID, title) }, commandArgument(input.prompt, "apex-call-shortcut"))
              } catch (error) {
                return tag(say("failed", { error: String(error instanceof Error ? error.message : error) }))
              }
            }))
            yield* Effect.promise(() => sayHidden(ctx, sessionID, text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.call-shortcut] command failed: ${String(cause)}`)))),
      })
    })
  })
}

/** A form of the session with Install / Cancel, waited for up to CONFIRM_MS. */
async function confirmInForm(directory: string, sessionID: string, title: string): Promise<boolean> {
  const call = serverJson(directory)
  const draft: FormDraft = {
    title,
    fields: [{ key: CHOICE_KEY, type: "string", title: say("confirmField"), required: true, custom: false, options: [{ value: "install", label: say("install") }, { value: "cancel", label: say("cancel") }], default: "cancel" }],
    metadata: { apex: "call-shortcut" },
  }
  const formID = await createForm(call, sessionID, draft)
  if (!formID) return false
  const until = Date.now() + CONFIRM_MS
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, 1500))
    const state = await getForm(call, sessionID, formID)
    if (state === "missing") return false
    if (state?.status === "cancelled") return false
    if (state?.status === "answered") return state.answer[CHOICE_KEY] === "install"
  }
  return false
}
