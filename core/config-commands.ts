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
  out.push(
    project.projectless
      ? "apex config · no project (no personal file, no repository layer)"
      : `apex config · project ${project.id ? plain(project.id, 64) : "(unknown id)"} · personal file ${project.personalFile ? `${plain(project.personalFile, 160)}${project.personalExists ? "" : " (absent: normal)"}` : "none"}`,
  )
  const trust = project.trust
  out.push(`Repository settings: trust ${trust.mode} · ${trust.state}${trust.keyCount > 0 ? ` · ${trust.keyCount} key${trust.keyCount === 1 ? "" : "s"}` : ""}${trust.state === "pending" ? " · NOT counting until you accept them" : trust.state === "rejected" ? " · NOT counting (you rejected them)" : ""}`)
  out.push("Layers, lowest first:")
  for (const layer of view.layers) out.push(`  ${layer.counted ? "•" : "×"} ${plain(layer.label, 80)} · ${layer.keys} key${layer.keys === 1 ? "" : "s"}${layer.counted ? "" : " (not counted)"}`)
  out.push("Settings that differ from the default:")
  if (view.settings.length === 0) out.push("  (none)")
  for (const item of view.settings.slice(0, MAX_LINES)) {
    out.push(`  ${safeKey(item.path)} = ${item.hidden ? "‹hidden›" : safeInline(item.value, 70)}  ← ${plain(item.layer, 60)}`)
  }
  if (view.settings.length > MAX_LINES) out.push(`  … and ${view.settings.length - MAX_LINES} more (the settings page lists them all)`)
  if (view.ignored.length > 0) {
    out.push("Ignored:")
    for (const item of view.ignored.slice(0, 30)) out.push(`  ${item.path ? `${safeKey(item.path)} ` : ""}from ${plain(item.layer, 60)}: ${plain(item.reason, 160)}`)
    if (view.ignored.length > 30) out.push(`  … and ${view.ignored.length - 30} more`)
  }
  if (view.changedSinceLoad) {
    out.push(`Files changed since apex loaded${view.changed.length > 0 ? ` (${view.changed.slice(0, 12).map((path) => safeKey(path)).join(", ")}${view.changed.length > 12 ? ", …" : ""})` : ""}: the values above are what the files say now; the running apex keeps the loaded ones until it loads again (restart OpenCode, or reload its locations).`)
  }
  return out.join("\n")
}

const SCOPES = ["global", "project", "project-file", "personal"] as const

/** The text of `/apex-config-migrate <where>`. Pure over the service. */
export async function runMigrate(settings: SettingsService, argument: string): Promise<string> {
  const where = argument.trim().split(/\s+/)[0] ?? ""
  if (!(SCOPES as readonly string[]).includes(where)) {
    return [
      "Usage: /apex-config-migrate <where>",
      "  global        <config>/opencode-apex.jsonc → the apex options of your global opencode.json",
      "  project       <project>/.opencode/opencode-apex.jsonc → the apex options of the project's opencode.json",
      "  project-file  <project>/.opencode/opencode-apex.jsonc → <project>/.opencode/apex.jsonc (comments kept)",
      "  personal      <project>/.opencode/opencode-apex.jsonc → your personal file for this project (its sensitive keys are not moved)",
      "The old file is renamed to .migrated, never deleted or overwritten. Nothing moves until you run this.",
    ].join("\n")
  }
  const reply = (await settings.migrate({ scope: where as never })) as Record<string, unknown>
  if (typeof reply.error === "string") return `apex: ${plain(reply.error, 300)}`
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => safeKey(String(item))) : [])
  const lines = [`apex: migration ${where}: ${reply.note === "nothing to migrate" ? "nothing to migrate" : "done"}`]
  if (list(reply.moved).length > 0) lines.push(`  moved: ${list(reply.moved).join(", ")}`)
  if (list(reply.dropped).length > 0) lines.push(`  not moved (obsolete or sensitive): ${list(reply.dropped).join(", ")}`)
  if (list(reply.skipped).length > 0) lines.push(`  kept as they were: ${list(reply.skipped).join(", ")}`)
  const pending = reply.pending as { pendingID?: unknown } | null | undefined
  if (pending && typeof pending.pendingID === "string") {
    await settings.cancel({ pendingID: pending.pendingID })
    lines.push("  sensitive keys wait for your confirmation, which only the settings page can give: they were NOT moved and the old file stays. Open the page, or move them by hand.")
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
      const run = (name: string, description: string, body: (argument: string) => Promise<string>) =>
        editor.add({
          name,
          description,
          execute: (command) =>
            Effect.gen(function* () {
              const text = yield* Effect.promise(() => body(commandArgument(command.prompt, name)))
              yield* Effect.promise(() => sayHidden(ctx, String(command.sessionID), text))
            }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.config] /${name} failed: ${String(cause)}`)))),
        })
      run("apex-config", "Show where each apex setting comes from (layer), what is ignored and why", async () => renderExplanation(await settings.explain()))
      run("apex-config-migrate", "Move the obsolete opencode-apex.jsonc files to their new places (global | project | project-file | personal)", (argument) => runMigrate(settings, argument))
    })
  })
}
