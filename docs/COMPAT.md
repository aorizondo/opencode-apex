# Compatibility with OpenCode versions

apex loads and works on OpenCode **2.6.0 and later** (`engines.opencode` stays `>=2.1.0`: earlier 2.x versions load, but are not tested).
What a version lacks turns off only the feature that needs it, with one log line (`[apex] <feature> is off: <reason>`), never the
whole plugin.

## How it works (`core/compat.ts`)

- **By capability, not by version.** `hostHas(ctx, "experimental.push.hook")` looks at the live `ctx`: is that a function? Used where
  a host may lack a piece (phone-push hooks, `ctx.mcp.transform`).
- **`isolate(feature, effect)`** wraps the registration of each module in `index.ts`. A failure or defect while registering one (an API
  that is missing or changed in this OpenCode) turns that module off with one line and the others keep working. `redact`, `cred` and
  `guard` are not isolated on purpose: without them secrets would reach the model or deny rules would stop applying, so a failure there
  stays loud.
- **By version only where nothing can be probed.** `jobCancelIsQuiet(version)`: `?quiet=true` on a job cancel is a parameter of an HTTP
  route that exists from 2.6.4. Before that OpenCode ignores it and the cancel also sends its own notice to the session. The stuck
  watcher (`maintenance.ts`) still cancels, and says so once.
- No wrapper for an API that is the same in every version. Most of what apex uses is.
- Dependency misalignment warnings (`compatibilityWarnings`): OpenCode newer than the `@opencode/plugin` installed with apex, or two
  copies of `effect`.

`node scripts/typecheck-host-matrix.mjs [version ...]` (`npm run typecheck:host`) typechecks the server code and the TUI client against
`@opencode/plugin` 2.6.0, 2.6.3 and latest, installed in a temp folder (nothing is saved here). CI runs it on every pull request
(`.github/workflows/ci.yml`; `latest` may fail without blocking). `test/compat-host.test.ts` runs the registrations against a fake `ctx`
shaped like 2.6.0's and like one without the optional pieces.

## Inventory: what apex uses, per version

Compared on the published packages (`npm pack` of `@opencode/plugin`, `@opencode/client`, `@opencode/schema`, `@opencode/protocol` at 2.6.0,
2.6.3 and 2.6.7) and on the OpenCode repository at tags v2.6.0, v2.6.3 and v2.6.6 (v2.6.7 is published but not tagged there).

| API apex uses | 2.6.0 | 2.6.3 | 2.6.6 / 2.6.7 | What apex does |
| --- | --- | --- | --- | --- |
| `@opencode/plugin` server types (`/effect`: `app`, `location`, `options`, `storage`, `event`, `session.*`, `tool.*`, `permission.*`, `command`, `agent`, `skill`, `model`, `provider`, `aisdk`, `rpc`, `mcp`) | identical | identical | identical | Used as is. `dist/` of the package is byte-identical in all three, and `packages/core/src/plugin/host.ts` (builds the `ctx`) does not change between v2.6.0 and v2.6.6. |
| `ctx.experimental.push.hook` | typed | typed | typed | `hostHas` check kept for hosts without it (quiet pushes, credential probe): that feature off, one line. |
| `ctx.mcp.transform` (extras, automations MCP bridge) | typed | typed | typed | `hostHas` check; off with one line when missing. |
| Hooks (`tool.hook`, `session.hook`, `permission.hook`, `tool.transform`, `agent.transform`, `command.transform`, `experimental.*`) | same | same | same | Used as is; a module whose registration fails is isolated. |
| `@opencode/plugin/tui`, `@opencode/ui` (TUI client) | same types | same | same | `npm run typecheck:client` passes against all three. |
| HTTP routes apex calls: `/api/session[/:id][/prompt\|/view\|/fork\|/message\|/form...]`, `/api/permission/saved`, `/api/rpc/:ns/:method`, `/api/event`, `/api/info`, `/api/model`, `/api/experimental/{job,session/:id/log,generate/speech}` | all present | all present | all present | Used as is. |
| `POST /api/experimental/job/:id/cancel?quiet=true` | parameter ignored | ignored | honoured (from 2.6.4) | Version check (`jobCancelIsQuiet`): the watcher cancels either way and warns once on older hosts. |
| Database tables read (usage store: `session_v2`, `session_message`, `session_part`, `instruction_state`) | present | present | present; `session_v2.doorbell` added (migration `20261218030000`) | apex does not read the new column. |
| Desktop GUI contract (`gui/plugin.toml`) | 1.21 | 1.21 | 1.22 (2.6.4 to 2.6.6), 1.23 (2.6.7) | apex declares `contract = "1.22"`, capabilities `server-rpc`, `microphone` and `process`, and slot `composer.before`, all new in 1.22. See below. |
| Not used by apex, changed meanwhile | | `experimental.secret`, `env_secret.updated` typed | removed from the 2.6.7 types; `plugin.gui include=files` (web and remote GUI plugins), `generate.transcription images`, `ui.recording.finish` | none |

### Desktop GUI part needs OpenCode 2.6.4

The window half of apex (`gui/`, credential dialog, voice strip, settings page, plan panel, workbench) targets plugin contract 1.22, which
OpenCode Desktop implements from 2.6.4. On 2.6.0 to 2.6.3 (contract 1.21) the host reads the capability `server-rpc` in `plugin.toml` as an
unknown value (it enters the enum in 1.22; `server-write` covers `Server.RpcAsync` before) and the slot `composer.before` does not exist, so
the GUI plugin does not load there. The server part, the TUI and the phone channel are not affected: a credential request is answered
there when no window claims it. apex does not declare `server-write` to cover the old hosts: it would widen what the person approves for
every host. Read from the OpenCode sources (`opencode-plugin-runtime/src/sources.rs`, `opencode-plugin-spec`), not run on a 2.6.0 Desktop.
