/**
 * `/apex-config` and `/apex-config-migrate` (2.4.15): see where each apex setting comes from, and move the obsolete
 * `opencode-apex.jsonc` files to their new places. Both answer only to the person (core/hidden-messages.ts), without a model turn.
 *
 *   /apex-config                    every non-default setting with its value and layer; what was ignored and why
 *   /apex-config-migrate <where>    global | project | project-file | personal (see docs/CONFIG.md, "Moving the old files")
 *
 * Sensitive values are never printed. A migration that would move sensitive keys into a trusted place waits for the
 * confirmation of the settings page: the command cancels that pending change and says so.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import { homedir } from "node:os"
import type { Plugin } from "@opencode/plugin/effect"
import { commandArgument } from "./command-args.js"
import { sayHidden } from "./hidden-messages.js"
import { createSettings, type SettingsExplanation, type SettingsService } from "./settings.js"
import { safeInline, safeKey } from "./project-config.js"
import { personSay, phrase, sayN } from "./speaking.js"
import { EN, ES, PHRASES_ES } from "./text/config-text.js"
import { commandText, speaking } from "./language.js"
import type { CommandName } from "./text/commands-text.js"
import type { ProjectTrustState } from "./config.js"

const say = personSay(EN, ES)

const MAX_LINES = 60

/** Text apex wrote itself (labels, reasons, paths it computed): control characters out, cut. Not Markdown-escaped, so paths stay readable. */
function plain(text: unknown, max = 160): string {
  // eslint-disable-next-line no-control-regex
  const clean = String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** The text of `/apex-config`. Pure. Values are cut and escaped: a repository's file is untrusted text. */
export function renderExplanation(view: SettingsExplanation): string {
  const out: string[] = []
  const project = view.project
  const keys = (n: number): string => sayN(say, "keys", n)
  const layerName = (text: string, max: number): string => plain(phrase(PHRASES_ES, text), max)
  out.push(
    project.projectless
      ? say("headNone")
      : say("head", { id: project.id ? plain(project.id, 64) : say("unknownId"), file: project.personalFile ? `${plain(project.personalFile, 160)}${project.personalExists ? "" : say("absent")}` : say("noFile") }),
  )
  const trust = project.trust
  out.push(
    say("trust", { mode: trust.mode, state: say(`state.${trust.state as ProjectTrustState}`), keys: trust.keyCount > 0 ? ` · ${keys(trust.keyCount)}` : "" }) +
      (trust.state === "pending" ? say("trustPending") : trust.state === "rejected" ? say("trustRejected") : ""),
  )
  out.push(say("layers"))
  for (const layer of view.layers) out.push(`  ${layer.counted ? "•" : "×"} ${layerName(layer.label, 80)} · ${keys(layer.keys)}${layer.counted ? "" : say("notCounted")}`)
  out.push(say("differ"))
  if (view.settings.length === 0) out.push(say("none"))
  for (const item of view.settings.slice(0, MAX_LINES)) {
    out.push(`  ${safeKey(item.path)} = ${item.hidden ? say("hidden") : safeInline(item.value, 70)}  ← ${layerName(item.layer, 60)}`)
  }
  if (view.settings.length > MAX_LINES) out.push(say("moreSettings", { n: view.settings.length - MAX_LINES }))
  if (view.ignored.length > 0) {
    out.push(say("ignored"))
    for (const item of view.ignored.slice(0, 30)) out.push(say("ignoredItem", { path: item.path ? `${safeKey(item.path)} ` : "", layer: layerName(item.layer, 60), reason: layerName(item.reason, 160) }))
    if (view.ignored.length > 30) out.push(say("more", { n: view.ignored.length - 30 }))
  }
  if (view.changedSinceLoad) {
    out.push(say("changed", { list: view.changed.length > 0 ? ` (${view.changed.slice(0, 12).map((path) => safeKey(path)).join(", ")}${view.changed.length > 12 ? ", …" : ""})` : "" }))
  }
  return out.join("\n")
}

const SCOPES = ["global", "project", "project-file", "personal"] as const

/** The text of `/apex-config-migrate <where>`. Pure over the service. */
export async function runMigrate(settings: SettingsService, argument: string): Promise<string> {
  const where = argument.trim().split(/\s+/)[0] ?? ""
  if (!(SCOPES as readonly string[]).includes(where)) {
    return say("usage")
  }
  const reply = (await settings.migrate({ scope: where as never })) as Record<string, unknown>
  if (typeof reply.error === "string") return `apex: ${plain(reply.error, 300)}`
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => safeKey(String(item))) : [])
  const lines = [say("migration", { where, result: say(reply.note === "nothing to migrate" ? "nothing" : "done") })]
  if (list(reply.moved).length > 0) lines.push(say("moved", { list: list(reply.moved).join(", ") }))
  if (list(reply.dropped).length > 0) lines.push(say("dropped", { list: list(reply.dropped).join(", ") }))
  if (list(reply.skipped).length > 0) lines.push(say("skipped", { list: list(reply.skipped).join(", ") }))
  const pending = reply.pending as { pendingID?: unknown } | null | undefined
  if (pending && typeof pending.pendingID === "string") {
    await settings.cancel({ pendingID: pending.pendingID })
    lines.push(say("pendingKeys"))
  }
  if (typeof reply.note === "string" && reply.note !== "nothing to migrate") lines.push(`  ${plain(reply.note, 400)}`)
  return lines.join("\n")
}

export function registerConfigCommands(ctx: Plugin.Context, input: { directory: string }): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const settings = createSettings({
      projectDir: input.directory,
      projectId: (ctx.location as { project?: { id?: string } }).project?.id,
      home: homedir(),
      storage: {
        get: (key) => Effect.runPromise(ctx.storage.get(key as never)) as Promise<unknown>,
        set: (key, value) => Effect.runPromise(ctx.storage.set(key as never, value as never)).then(() => undefined),
      },
    })
    yield* ctx.command.transform((editor) => {
      const run = (name: CommandName, body: (argument: string) => Promise<string>) =>
        editor.add({
          name,
          description: commandText(ctx, name),
          execute: (command) =>
            Effect.gen(function* () {
              const text = yield* Effect.promise(() => speaking(ctx, String(command.sessionID), () => body(commandArgument(command.prompt, name))))
              yield* Effect.promise(() => sayHidden(ctx, String(command.sessionID), text))
            }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.config] /${name} failed: ${String(cause)}`)))),
        })
      run("apex-config", async () => renderExplanation(await settings.explain()))
      run("apex-config-migrate", (argument) => runMigrate(settings, argument))
    })
  })
}
