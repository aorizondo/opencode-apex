# Compatibility with OpenCode versions

apex 2.5 loads and works on **OpenCode 2.7.0 and later**. `engines.opencode` says `>=2.7.0`, and CI typechecks against 2.7.0 and the latest release. An older host gets one warning (`[apex] OpenCode <version> is not supported: apex 2.5 needs OpenCode 2.7.0 or newer`) and nothing is promised for it. What a version lacks turns off only the feature that needs it, with one log line (`[apex] <feature> is off: <reason>`), never the whole plugin.

## How apex copes

- **One version floor.** `MIN_HOST_VERSION` (2.7.0, core/compat.ts) is the only decision by version.
- **By capability, not by version.** `hostHas(ctx, "shell.hook")` looks at the live `ctx` and asks whether a piece exists. Used where a host may lack it: phone-push hooks (`experimental.push.hook`), `mcp.transform` (extras, the automations bridge), `shell.hook` (`shell.unbuffer`), `rpc.register`, and the hooks idle compaction needs.
- **A module that fails to register is isolated.** `isolate(feature, effect)` wraps each module in `index.ts`: a failure turns that module off with one line and the others keep working. `redact`, `cred` and `guard` are not isolated on purpose: without them secrets would reach the model or deny rules would stop applying, so a failure there stays loud.
- **Alignment warnings** in the log: OpenCode is newer than the `@opencode/plugin` installed with apex, or two copies of `effect` exist. Fix: reinstall apex ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#version-mismatch-with-opencode-effect)).

## What was checked for 2.7.0

- **SDK types:** `npx tsc --noEmit -p .` with `@opencode/plugin` and `@opencode/plugin-browser` 2.7.0 installed: no errors.
- **Flag registry** at OpenCode v2.7.0 (`packages/schema/src/config/flag.ts`): every flag in core/host-flags-table.ts is checked against it (docs/HOST-FLAGS.md).
- **Routes, hooks and events** apex uses: unchanged in 2.7.0.
- **Desktop GUI host API** (`packages/desktop/plugins/opencode.d.ts`) and the **TUI plugin API**: additive only, nothing apex uses was removed or changed.
- Not re-run live on a 2.7.0 host in this check; the flag and route claims come from the sources, not from a running server.

## Removed in 2.5 because of OpenCode 2.7.0

- `cred.env.mirror`: OpenCode emptied its env secret table, so a mirrored copy has nothing to be read back by. The option is retired.
- The voice butler's scratch folder route (`POST /api/experimental/location/scratch`): gone in 2.7.0.
- apex's reads of `experimental.subagent_join`, `compaction_jobs`, `idle_compaction` and `env_secrets`: these flags are not in the 2.7.0 registry (or, for `env_secrets`, have no effect), so apex no longer reads them and writes none of them.

## The Desktop window part

The window half of apex (credential dialog, voice strip, settings page, plan panel, workbench) targets Desktop plugin contract 1.22, which OpenCode implements from 2.6.4. 2.7.0 is above that.

## For contributors

`npm run typecheck:host` (`node scripts/typecheck-host-matrix.mjs [version …]`) typechecks the server code and the TUI client against `@opencode/plugin` 2.7.0 and latest, installed in a temporary folder. CI runs it on every pull request (`latest` may fail without blocking). `test/compat-host.test.ts` runs the registrations against a fake `ctx` shaped like 2.6.0's and like one without the optional pieces.
