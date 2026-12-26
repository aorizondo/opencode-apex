# Compatibility with OpenCode versions

apex loads and works on **OpenCode 2.6.0 and later**. `engines.opencode` says `>=2.6.0`: CI typechecks against 2.6.0, 2.6.3 and the latest release, and nothing older is tested. What a version lacks turns off only the feature that needs it, with one log line (`[apex] <feature> is off: <reason>`), never the whole plugin.

## How apex copes

- **By capability, not by version.** `hostHas(ctx, "shell.hook")` looks at the live `ctx` and asks whether a piece exists. Used where a host may lack it: phone-push hooks (`experimental.push.hook`), `mcp.transform` (extras, the automations bridge), `shell.hook` (`shell.unbuffer`, `cred.env.inject`), `rpc.register`, and the hooks idle compaction needs.
- **A module that fails to register is isolated.** `isolate(feature, effect)` wraps each module in `index.ts`: a failure turns that module off with one line and the others keep working. `redact`, `cred` and `guard` are not isolated on purpose: without them secrets would reach the model or deny rules would stop applying, so a failure there stays loud.
- **By version only where nothing can be probed.** `POST /api/experimental/job/:id/cancel?quiet=true` is honoured from OpenCode 2.6.4. Before that OpenCode ignores the parameter and the cancel also sends its own notice to the session. The stuck watcher still cancels, and says so once.
- **Alignment warnings** in the log: OpenCode is newer than the `@opencode/plugin` installed with apex, or two copies of `effect` exist. Fix: reinstall apex ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#version-mismatch-with-opencode-effect)).

## What was checked per version

Compared on the published `@opencode/plugin`, `@opencode/client`, `@opencode/schema` and `@opencode/protocol` packages at 2.6.0, 2.6.3 and 2.6.7, and on the OpenCode repository at tags v2.6.0, v2.6.3 and v2.6.6.

| What apex uses | 2.6.0 | 2.6.3 | 2.6.6 / 2.6.7 |
| --- | --- | --- | --- |
| Server plugin types (`@opencode/plugin/effect`: `app`, `location`, `options`, `storage`, `event`, `session.*`, `tool.*`, `permission.*`, `command`, `agent`, `skill`, `model`, `provider`, `aisdk`, `rpc`, `mcp`) | identical | identical | identical |
| `ctx.experimental.push.hook`, `ctx.mcp.transform`, the hooks (`tool.hook`, `session.hook`, `permission.hook`, `tool.transform`, `agent.transform`, `command.transform`, `experimental.*`) | typed | typed | typed |
| TUI client (`@opencode/plugin/tui`, `@opencode/ui`) | same types | same | same |
| HTTP routes apex calls (`/api/session…`, `/api/permission/saved`, `/api/rpc/:ns/:method`, `/api/event`, `/api/info`, `/api/model`, `/api/experimental/{job,session/:id/log,generate/speech}`) | present | present | present |
| `job/:id/cancel?quiet=true` | ignored | ignored | honoured (2.6.4 on) |
| Usage store tables (`session_v2`, `session_message`, `session_part`, `instruction_state`) | present | present | present (a `doorbell` column was added; apex does not read it) |
| Desktop plugin contract | 1.21 | 1.21 | 1.22 (2.6.4 to 2.6.6), 1.23 (2.6.7) |

## The Desktop window part needs OpenCode 2.6.4

The window half of apex (credential dialog, voice strip, settings page, plan panel, workbench) targets Desktop plugin contract 1.22, which OpenCode implements from 2.6.4. On 2.6.0 to 2.6.3 (contract 1.21) the host does not know the capability `server-rpc` that `gui/plugin.toml` declares, and the slot `composer.before` does not exist, so the window plugin does not load there.

The server part, the TUI and the phone channel are not affected: a credential request is answered by the TUI or the phone when no window claims it. apex does not declare `server-write` to cover the old hosts, because that would widen what you approve on every host. This was read from the OpenCode sources, not run on a 2.6.0 Desktop.

## For contributors

`npm run typecheck:host` (`node scripts/typecheck-host-matrix.mjs [version …]`) typechecks the server code and the TUI client against `@opencode/plugin` 2.6.0, 2.6.3 and latest, installed in a temporary folder. CI runs it on every pull request (`latest` may fail without blocking). `test/compat-host.test.ts` runs the registrations against a fake `ctx` shaped like 2.6.0's and like one without the optional pieces.
