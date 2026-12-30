/**
 * The script of `/apex-tour` (docs/design/TOUR.md): the text tour.ts sends to the person's session.
 * It used to be a packaged skill; a command that already knows the mode and the step has no use for a
 * skill the model must load first. Names in it are checked against the code by test/skills-names.test.ts.
 */

import type { Locale } from "../gui/i18n.js"

export type TourMode = "first-run" | "update" | "repeat"

/** Step names `/apex-tour <step>` knows. Anything else runs the whole tour. */
export const TOUR_STEPS = ["stats", "redact", "advisor", "swarm", "automations", "credentials", "machines", "news", "config"] as const

const rules = (language: Locale): string => `Guide the person through apex in their own environment, in ${language === "es" ? "Spanish, the language of their OpenCode, unless they write in another one" : "their language"}, a few lines per message. Show, don't tell: every claim is backed by a live demo or by their own figures.
- Figures come from \`apex_stats\`. Never invent a number or simulate a result. A module that is off: say what it would do and how to turn it on, and do not run its demo.
- Demos touch no real data (tools \`apex_tour_probe\`, \`apex_tour_fake_secret\`, \`apex_tour_webhook\`). Public URLs only with consent given in this conversation.
- \`tour.demos.webhook: "off"\` disables the webhook demo (\`apex_stats\` → \`demos\`).
- Any step can be skipped. Changes to the config: skill \`apex-setup\`, which shows the diff and waits for a yes.`

const STEPS: Record<(typeof TOUR_STEPS)[number], string> = {
  stats: `**stats** (not in first-run mode): call \`apex_stats\`, show \`since\` and the \`rendered\` lines, then what is on: \`modules\` and \`features\` (\`modes\` has the mode of each); a module in \`failed\` is off. No figures yet: "come back in a week with \`/apex-tour stats\`".`,

  redact: `**redact**: with \`modules.redact\` on:
  1. \`apex_tour_fake_secret\` \`{mode: "create"}\` returns \`path\` and \`hash\`.
  2. Read the file at \`path\`: you see only \`[SECRET:…]\` markers. Do not try to recover the value.
  3. \`apex_tour_fake_secret\` \`{mode: "hash", value: <the marker>}\`: the hash equals the one from create. The tool got the real value, the model never did.
  Off: explain it and show \`"modules": { "redact": true }\`.`,

  advisor: `**advisor**: with \`modules.advisor\` on, call \`apex_tour_probe\`. The advisor settles its permission with a reason, without asking the person. With \`advisor.decisive\` false it only annotates: say so. Off: the person would have been asked, which is what the advisor saves.`,

  swarm: `**swarm**: with \`modules.swarm\` on, \`build\` orchestrates and hands small read-only questions to cheaper models. Ask one about the project and delegate it to \`explore\`. Show the model table with \`apex_swarm_models\` (\`{action: "status"}\`). Say what \`swarm.autoAllow\` does and how to turn it off. Show the plan if one is active (\`/apex-plan\`).`,

  automations: `**automations** (ask first: it publishes a URL on the Internet until you delete it at the end of the demo). Skip with an explanation if \`demos.webhook\` is \`off\` or \`modules.events\` or \`modules.endpoints\` is off. \`modules.automations\` is off by default since 2.5: when it is off, say so and offer to turn it on (\`{ "modules": { "automations": true } }\` in the global apex config, or the Automations switch in the settings page, then reload OpenCode); skip if they do not want it. On a yes:
  1. \`apex_callback_create\` \`{name: "apex-tour-<4 random letters>", verify: "hmac", public: true, ttlDays: 1}\` returns \`id\`, \`url\`, \`secretFile\`. No public \`url\`: say so, delete it and stop.
  2. Create the automation of skill \`apex-automation\` (trigger \`callback.received\`, \`args: {callback: <id>}\`) so the callback wakes this session.
  3. \`apex_tour_webhook\` \`{url, secretFile, header: "x-signature", encoding: "hex"}\` signs with the secret and returns \`ok\` and \`status\`. Never read the secret file yourself.
  4. When the wake-up arrives, read it with \`apex_callback_read\` and say what came. Clean up: \`apex_callback_delete\` and delete the automation.`,

  credentials: `**credentials**: explain that a secret can be typed in a form the agent never sees and used through a local proxy (\`apex_cred_*\`, skill \`apex-credentials\`). Do not ask for a real secret in chat.`,

  machines: `**machines** (experimental, on by default): with \`modules.machines\` on and OpenCode's \`machines\` flag on (apex turns it on), call \`apex_machine_list\` and show each environment's \`phase\`. Never call \`apex_machine_up\`, \`apex_machine_suspend\`, \`apex_machine_destroy\`, \`apex_machine_update\` or \`apex_machine_door\`, never open the door, never ask for a secret. Off: say how to turn it on (\`modules.machines\` or \`OPENCODE_FLAGS=machines\`; docs/MACHINES.md).`,

  news: `**news**, apex 2.0 to 2.5. Show what the person's setup lacks first (\`apex_stats\` → \`modules\` and \`features\`); what is in \`features.optional\` is off on purpose, so present it as an option with its catch in a few words, never as a gap; at most 5 lines per area; "opt-in" means off until they turn it on, and everything marked "on since 2.5" is on unless they turned it off (docs/MIGRATION-2.5.md):
  - 2.5.0-beta.1, on by default: the stuck-agent watcher acts (\`maintenance.stuck.mode\`), workbench, \`swarm.safeDefaults\`, \`swarm.fanout\`, \`swarm.compactionAgent\`, idle compaction in hold mode, memory nudge, daily pass, plan checks/progress/todowrite alias/bar, live shell output, \`cred.env.inject\`, \`redact.source.enabled\`; \`projectConfig.trust\` asks before a repository's settings count. Still off: Claude memory import (it was on in beta.1 to beta.5), voice, model downloads, \`apex_llm\`, the .kdbx file, memory sync.
  - Defaults that changed in 2.0 to 2.2: \`plan\` on (\`modules.plan\`); the daemon starts on first use; lessons reach the wiki without approval when clean (\`advisor.learn.autoApply\`: \`off\`, \`quoted\`, \`wiki\`); wiki recall on, one \`[apex · recall]\` message and nothing when no entry matches; \`guard\` on, enforce mode since 2.1 (\`/apex-guard\`).
  - Credentials (2.1, phone since 2.3): \`apex_cred_*\`, a KeePass file only apex writes, approvals in Desktop, TUI or the phone. Opt-in: \`cred.kdbx.enabled\`; \`cred.env.inject\` (secrets into shell commands, values hidden) is on since 2.5 and works once the .kdbx is on.
  - Automations (2.1): \`apex_callback_create\` plus OpenCode automations on the \`apex\` MCP events. The old subscription tools were removed in 2.4.42. \`modules.automations\` is off by default since 2.5.0-beta.6: with it off those automations do not fire, and the plan and workbench views inside the chat are not there (webhooks and callbacks still work).
  - Settings (2.1 to 2.4): Desktop → Settings → apex (\`modules.ui\`, on since 2.5); \`/apex-config\` shows where each value comes from; \`/apex-config-migrate\` moves the old file; a personal per-project file and a repository file (2.4.15); \`projectConfig.trust\` asks before a repository's settings count (since 2.5). With no way to ask (a headless run, CI) those settings do not count, with one log line; \`projectConfig.trust: "always"\` in your global config restores 2.4.
  - Memory (2.2 to 2.4): \`/learn-rollback\`, \`/learn-approve all\`; \`/apex-memory-import claude\` (the background import is off by default since 2.5.0-beta.6) and \`memory.store\` (a new install gets OpenCode's folder since 2.5.0-beta.6; apex memory that already exists keeps apex's); \`advisor.learn.daily.enabled\` is on since 2.5; \`modules.memorySync\` (git-shared wiki) is opt-in.
  - Swarm (2.4, on since 2.5): \`swarm.safeDefaults\` (careful permissions), \`swarm.fanout.enabled\` (\`apex_agent\`, \`apex_worker\` from Code Mode; \`apex_llm\` needs \`swarm.fanout.llm.enabled\`), \`swarm.compactionAgent\`, \`/apex-swarm permissions\`.
  - Compaction (2.4.10): \`modules.idleCompact\` in \`hold\` mode prepares the summary while the cache is warm (on since 2.5).
  - Plan (2.4.12), all on since 2.5: \`plan.checks\`, \`plan.progress\`, \`plan.todoAlias\`, \`plan.bar\`.
  - Redaction at the source (2.4.14, on since 2.5): \`redact.source.enabled\` keeps secrets out of the stored history.
  - Live output of shell commands (2.4.11): Desktop panel and \`/apex-live-output\` in the TUI.
  - Voice (2.4.20 to 2.4.28, opt-in): \`voice.enabled\`; read-aloud \`voice.tts.model\` uses an OpenCode provider, apex has no speech engine of its own, and it does not dictate; \`voice.call.enabled\` is a live voice call whose butler can direct several sessions.
  - OpenCode flags (2.4.42, opt-in): \`hostFlags.mode\` \`suggest\` or \`manage\`, \`/apex-flags\` (view, apply, undo); never over a flag the person wrote.
  - One autonomy setting (2.4.42, opt-in): \`autonomy\` \`manual\`, \`supervised\` or \`unattended\`, for every function without its own key.
  - Workbench (2.4.0, on since 2.5): \`workbench.enabled\`, usage dashboards, stuck-session watcher (\`maintenance.stuck.mode\`, \`unattended\` since 2.5).
  - Fixes for load time, notices and desktop plugin trust are in CHANGELOG.md. Migration notes: docs/MIGRATION-2.0.md, docs/MIGRATION-2.1.md and docs/MIGRATION-2.5.md in the package.`,

  config: `**config**: list the modules and features that are off (\`apex_stats\` → the off lists of \`modules\` and \`features\`, but \`features.optional\` are options with a catch, not gaps; \`failed\` ones broke while loading: say so, do not offer them), what each would give and what it costs. Idle compact and guard have no demo: say so. Then autonomy, from \`apex_stats\` → \`autonomy\`: one table with each function, its value and its source (\`own\`: its own key; \`general\`: \`autonomy\`; \`default\`), marking the ones with \`on\` false as off; \`needsOwnKey\` means the general level does not reach it. The three levels of \`autonomy\`: \`manual\` only shows, \`supervised\` waits for a yes, \`unattended\` acts and can be undone. With forms on, \`apex_tour_config\` opens the apex setup form and applies nothing. To change anything, offer skill \`apex-setup\`: it always shows the diff first and waits for a yes.`,
}

/** The message `/apex-tour` sends. `step` is a name from TOUR_STEPS, or "" for the whole tour. */
export function tourScript(input: { mode: TourMode; step: string; version: string; language?: Locale }): string {
  const one = (TOUR_STEPS as readonly string[]).includes(input.step) ? (input.step as (typeof TOUR_STEPS)[number]) : undefined
  // Whole tour: no figures on a new install, news only after an update (`/apex-tour news` always works).
  // machines is named only (`/apex-tour machines`): the whole script is over its size guard (test/module-state.test.ts).
  const whole = TOUR_STEPS.filter((name) => (name !== "stats" || input.mode !== "first-run") && (name !== "news" || input.mode === "update") && name !== "machines")
  const steps = one ? [STEPS[one]] : whole.map((name) => STEPS[name])
  const cleanup = !one || one === "redact" ? "\nBefore the last message remove the fake secret: `apex_tour_fake_secret` `{mode: \"remove\", path}`." : ""
  return [
    `[apex · tour] apex ${input.version}, mode ${input.mode}, ${one ? `step ${one} only` : "whole tour, 3 to 5 minutes, welcome first and a short close at the end"}. Call \`apex_stats\` first.`,
    rules(input.language ?? "en"),
    ...(one ? [] : ["Steps, in order:"]),
    ...steps.map((text, index) => (one ? text : `${index + 1}. ${text}`)),
    `${cleanup}\nClose by naming \`/apex-tour <step>\` (${TOUR_STEPS.join(", ")}) and \`/advisor-stats\`.`.trim(),
  ].join("\n")
}
