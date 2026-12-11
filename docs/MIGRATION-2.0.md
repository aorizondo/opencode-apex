# Migrating from 1.6.0 to 2.0

2.0 changes some defaults and removes one tool. Nothing needs editing if you accept the new defaults.
Each change below says how to restore the 1.6.0 behaviour. Keys are in the apex config files
(`opencode-apex.jsonc`) or the inline plugin options; see [CONFIG.md](CONFIG.md).

## Breaking and removed

- **Sensitive settings count only from the global config (2.0.1).** Guard, advisor, redact, cred, tempAccess,
  endpoints, events server and tools, grants, extras and browser connection settings are ignored when they come
  from the project file (`.opencode/opencode-apex.jsonc`) or the project's `opencode.json` plugin entry, unless
  they equal the global value. Move them to `<config>/opencode/opencode-apex.jsonc` or to the global `opencode.json`.
  The full list is `SENSITIVE_CONFIG_PATHS` in `core/config.ts`; a warning names each ignored key.
- **`apex_advisor_propose` is removed.** The advisor no longer proposes learnings and is not asked for them.
  The librarian extracts learnings from the transcript in one pass (`apex_librarian_learn`). No setting
  restores the tool. Queued proposals from older versions are still decided by the librarian.
- **Events from config subscriptions are silent notes.** `events.subscriptions[].deliverAs` defaults to
  `"synthetic"` (was `"prompt"`). Restore per subscription: `"deliverAs": "prompt"`, or keep `"synthetic"`
  and set `"resume": true` to wake the agent. `apex_subscribe` still defaults to `"prompt"`.
- **Learning auto-apply gate.** Lessons and corrections with no entity or skill target are written to the
  wiki without approval (`advisor.learn.autoApply`, default `true`), when the scanner raises no warning and
  a redaction engine is active. Restore: `"advisor": { "learn": { "autoApply": false } }`, which sends them
  to `/learn-pending`.
- **The daemon starts on first use, not at plugin load.** It starts with `apex_tunnel`, `apex_webhook`,
  `apex_daemon`, an `events.ingest`, or a registry entry left from earlier. An event automation needs the
  daemon running: on a fresh machine run `apex_daemon({action:"status"})` once. No setting restores the
  eager start. After an upgrade from 1.6.0: `apex_daemon` status no longer spawns the daemon, and its
  no-spawn poll stops a running 1.6.0 daemon. The `apex` MCP entry keeps the dead port until the next use.
- **Permission cache is per root session.** The advisor's decision cache key now includes the root session ID.
  An allow the person gave in one session's chat is no longer reused in another session. Cached verdicts from
  1.6.0 are not reused. No setting restores the shared cache.
- **Ephemeral wake notes.** A wake note and its turn leave the model context once they end
  (`notes.ephemeral`, default `true`). The person still sees them. Restore: `"notes": { "ephemeral": false }`.

## Changed defaults

| Key | 1.6.0 | 2.0 | Restore 1.6.0 behaviour |
| --- | --- | --- | --- |
| `modules.plan` | `false` | `true` | `"modules": { "plan": false }` |
| `modules.guard` (2.0.1) | `false` | `true`, report mode: records decisions, changes none | `"modules": { "guard": false }` |
| `events.subscriptions[].deliverAs` | `"prompt"` | `"synthetic"` | `"deliverAs": "prompt"` per subscription |
| `advisor.learn.nudge` | 15 turns / 20 tools / 30 min (per 1.6.0 changelog) | off; when on: 60 / 400 / 240 min | `"advisor": { "learn": { "nudge": { "enabled": true, "maxTurns": 15, "maxToolCalls": 20, "cooldownMinutes": 30 } } }` |
| `advisor.feed.maxPermissionChars` | `3000` | `1500` | `"advisor": { "feed": { "maxPermissionChars": 3000 } }` |
| `advisor.conversationMessages` | `10` | `4` | `"advisor": { "conversationMessages": 10 }` |
| `advisor.learn.autoApply` | (approval only) | `true` | `"advisor": { "learn": { "autoApply": false } }` |
| `notes.ephemeral` | (no flag: notes kept) | `true` | `"notes": { "ephemeral": false }` |
| `advisor.librarian.rotateAfterPasses` | (none) | `20` (`0` = never) | `"advisor": { "librarian": { "rotateAfterPasses": 0 } }` |
| `APEX_MCP_IDLE_PING_MS` | (none) | `5000` | env variable, bridge poll while the daemon is absent |

The nudge thresholds of 1.6.0 are the ones in its changelog entry; the 2.0 values apply when the nudge is on.

## Command and wording changes

- `/apex-tour novedades` is now `/apex-tour news`, and `/apex-tour cifras` is now `/apex-tour stats`. The
  Spanish names still work.
- Wake notes and webhook or callback texts say that only `prompt` or `resume: true` subscriptions wake
  the agent.

## New features

Each line gives the one step that enables it. Features that cost model tokens are off by default.

- **Plan recital** (block at the end of each request): `"plan": { "recite": "always" }`
  (or `"after-compaction"`).
- **Nightly skill pass** (counts skill use, marks `stale` / `archived`, deletes nothing):
  `"advisor": { "librarian": { "nightly": "0 4 * * *" } }`.
- **Pin and promote learned skills**: `/learn-pin <id>`, `/learn-unpin <id>`, `/learn-promote <id>`. No config.
- **Swarm figures**: `/apex-swarm stats`, `/apex-swarm baseline <member>`. No config.
- **Swarm advice** (`apex_swarm_advice`, read-only, build and plan): available with the swarm on. No config.
- **Low-risk exploration** (sends a share of `low` delegations to the next candidate):
  `"swarm": { "explore": { "enabled": true, "rate": 0.05 } }`.
- **Forms for clashes and the advisor breaker**: `"modules": { "ui": true }`. Forms are on once `ui` is on
  (`ui.clashForm`, `ui.breakerForm`).
- **Memory fork** (memory notes go to a throwaway copy instead of waking the root session):
  `"advisor": { "learn": { "deliver": "fork" } }`.
- **Memory nudge** with the 2.0 thresholds: `"advisor": { "learn": { "nudge": { "enabled": true } } }`.
- **Tour figures for advisor and swarm**: `/apex-tour stats`. No config.
