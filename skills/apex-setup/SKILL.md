---
name: apex-setup
description: Diagnose, configure, update and roll back opencode-apex itself. Use when apex misbehaves or a setting does not apply, when the person asks which apex modules are on or what apex is doing, wants to turn a feature on or off, update apex, undo a config change or clean up retired keys. Reads state with apex_stats and /apex-config. Every config change is shown as a diff and needs a yes.
---

# apex setup

## Rule zero: a diff and a yes, every time

Before any write to a config file (even one key, even "just a comma"):

1. Read the file as it is now.
2. Build the complete new text.
3. Show the person the file path and the exact before and after of the lines that change. Secrets appear only as references (`{env:NAME}`, `env:NAME`, `file:PATH`), never as values.
4. Stop and wait for an explicit yes in this conversation. No answer, or a maybe, is a no.
5. Only then write, with the procedure of skill `opencode-config` (backup, validate, one atomic write, no session working).

## 1. Diagnose

1. `apex_stats`: apex version, every module on or off, the figures. Start here.
2. Ask the person to run `/apex-config` and paste the result (its answer is private to them: you cannot read it). It lists the layers, every non-default setting with its layer, what was ignored and why, and whether files changed since apex loaded.
3. Log: `~/.local/share/opencode/log/opencode.log` (`role=server`). Read-only searches:
   `grep -a "\[apex" LOG | tail -40` · `grep -a "failed to load plugin" LOG | tail` · `grep -a "normalization diagnostic" LOG | tail`.
   Each load writes `[apex] config: inline=… global=… local=… project=… personal=…`: which sources apex found.
4. For the person: `/apex-guard`, `/apex-grants`, `/apex-swarm permissions`, `/advisor-stats`, `/apex-call-shortcut status` (the voice-call key). For you: `apex_daemon` and `apex_swarm_models` with `{action: "status"}`.

Signs in the log (failed plugin load, duplicate plugin ID, an ignored sensitive key, an invalid layer, a config file OpenCode skipped because it does not parse, retired-key warnings) and what to do about each: `references/signs.md`.

## 2. Where a setting comes from

Lowest to highest, for a non-sensitive key: defaults; the apex entry of the global `opencode.json(c)`, then `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`; the repository (apex options in the project's `opencode.json(c)` and `.opencode/`, then `<project>/.opencode/apex.jsonc`); your personal file `<global dir>/project/<id>/apex.jsonc`. Objects merge key by key, lists are replaced. An old settings file, if one exists, still counts as a layer: section 6.

- **Global-only keys**: the ones that weaken protection or spend money (`modules.redact`, `modules.guard`, `guard`, `advisor`, `cred`, `grants`, `events.tools`, `swarm.fanout`, `projectConfig`, the voice models…). A repository that sets one is warned about and ignored. Full table: docs/CONFIG.md ("Sensitive keys").
- **Repository trust**: `projectConfig.trust: "ask"` (global or personal) makes a repository's apex settings count only after the person accepts them.
- **Where to write what**: all projects → options of the apex entry in the global `opencode.json(c)`; this project only, private → the personal file; shared with the team → `<project>/.opencode/apex.jsonc` (non-sensitive keys only).
- **The Desktop page** (Settings → apex, needs `modules.ui`) writes key by key, keeps comments and a `.apex.bak`, and has the person confirm sensitive keys. Prefer it when they are at the Desktop app (docs/SETTINGS.md).
- **Reload**: saving `opencode.json(c)` reloads by itself (skill `opencode-config`). `apex.jsonc` files are not watched: after one, the person runs `opencode reload` (or `/reload`).
- In `opencode.json` write `{env:NAME}` or `{file:PATH}` (OpenCode expands them). Never write a literal secret.

## 3. Turn features on or off

Which features are on or off by default, what each is for, and its cost: `references/features.md`. Recommended OpenCode experimental flags and the ones not to combine with apex: `references/flags.md`. Method: read the current value with `apex_stats` or `/apex-config`, explain the gain and cost in two lines, show the diff (rule zero).

## 4. Update apex

1. Installed version: `apex_stats`. Latest: `npm view opencode-apex version`. Changes: `CHANGELOG.md` in the installed package. 2.4.x releases only add: an existing config keeps working.
2. OpenCode (v2.6.6) keeps a bare `opencode-apex` on what is installed; `opencode-apex@latest` or a range (`@^2.4`) it updates by itself; `opencode-apex@2.4.29` is pinned. Changing the string is a config write (rule zero). Use the same string in every config file.
3. Forcing a reinstall: stop OpenCode, delete `~/.cache/opencode/npm/opencode-apex@*`, start it (docs/TROUBLESHOOTING.md). Ask first; never with a session working.
4. Then `apex_stats` shows the new version. A version that fails to load leaves the running one in place; the log says so.

## 5. Roll back

- **A config change**: the backup made before the write (`opencode-config`, "Write"). Restoring is another write: show the diff between now and the backup, get the yes, write atomically.
- **Settings page or migration writes**: the file's `.apex.bak` (one copy, replaced by the next write); `/apex-config-migrate` renames the old file to `.migrated` and never deletes it.
- **A version**: pin the previous one (`opencode-apex@<old>`), as above.
- **Memory**: `/learn-rollback`, `/apex-memory-store undo`.

## 6. Retired and deprecated keys and tools

Accepted so old configs load, but they do nothing. Do not write them; offer to remove them (rule zero) when `/apex-config` or the log shows them.

- Voice engines (2.4.27): `voice.stt.engine`, `voice.stt.credential`, `voice.tts.engine`, `voice.tts.fallback`, `voice.tts.openai`, `voice.tts.piper`, `voice.tts.rate`, `voice.tts.spanglish`, `voice.tts.respell`, `voice.tts.credential`. Write `voice.tts.model` as `providerID/modelID`. Retired in 2.4.42: `voice.stt.model`, `voice.stt.lang`, `voice.stt.prompt` and `voice.maxSeconds` (apex does not dictate; Hex does), `modules.hexTuning` and `hexTuning` (apex no longer tunes Hex).
- `cred.mobile.allowTyped` (2.4): the phone takes secrets on the secure page only. `cred.llm`, `extras.credentialUse`: credentials are managed by apex (`cred.*`, `apex_cred_*`).
- `advisor.hints.manyCallsThreshold` (2.2), `events.listener`, `events.enabled`, `tour.model`, `tour.demos.cred`, `plan.minSteps`, `advisor.learn.nudge.hidden`, `advisor.learn.recall.embeddings.dim`.
- `opencode-apex.jsonc` files: `/apex-config-migrate <global|project|project-file|personal>` moves them.
- Event subscriptions (retired in 2.4.42): `events.subscriptions`, `events.routing`, `promptTemplate`, `deliverAs`, and the tools `apex_subscribe`, `apex_unsubscribe`, `apex_list_subscriptions`. Deprecated but working: `apex_webhook`, `apex_callback_endpoint`, `apex_set_callback_url`. Use skill `apex-automation` and `apex_callback_create`.
