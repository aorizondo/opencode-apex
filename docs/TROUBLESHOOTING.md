# Troubleshooting

Symptom, cause, fix, for anyone using apex. Developer notes are at the end.

> **OpenCode V2 only.** OpenCode V1 has a different plugin system (`@opencode-ai/plugin`, config key `plugin`). apex is written for V2 (`@opencode/plugin`, config key `plugins`) and cannot load on V1. That is not a bug. Versions it was checked on: [COMPAT.md](COMPAT.md).

## Where to look

| What | Where |
| --- | --- |
| OpenCode version | `opencode --version` |
| Server log (plugin loading, apex warnings) | `~/.local/share/opencode/log/opencode.log`. For a foreground server: `opencode serve --print-logs`. |
| Installed copy of apex | `~/.cache/opencode/npm/opencode-apex@*` |
| Version, modules on or off, figures | the `apex_stats` tool |
| Where each setting comes from | the `/apex-config` command (its answer is private to you) |

```sh
grep -a "failed to load plugin" ~/.local/share/opencode/log/opencode.log | tail
grep -a "\[apex" ~/.local/share/opencode/log/opencode.log | tail
```

On every load apex logs a `[apex] config: inline=… global=… local=… project=… personal=…` line that says which config sources it found. When a feature cannot work on your OpenCode, apex turns off only that feature and logs `[apex] <feature> is off: <reason>`.

## The plugin does not load

**Symptom:** apex tools do not exist and the log shows `failed to load plugin … target=opencode-apex`.

| Cause in the log | Fix |
| --- | --- |
| `Cannot find package '@opencode/plugin'`, or OpenCode reports a 1.x version | You are on OpenCode V1. Use V2. |
| `Schema.isStartsWith is not a function`, `missing TypeId`, or other errors from inside `effect` | An `@opencode/*` package installed with apex is older than your OpenCode (next section). Force a reinstall. |
| `Plugin must export a default definition…` | `package` points at a file. Point it at the plugin **directory** or at the npm name `opencode-apex`. |
| `Plugin entrypoint not found` | The path in `package` is wrong, or the directory has no `index.ts`. |
| `Duplicate plugin ID` | The same plugin is listed twice with different package strings (for example `opencode-apex` and a local path). Use one string in every config file. |

## Version mismatch with OpenCode (`effect`)

apex and OpenCode are both written with the [`effect`](https://effect.website) library. OpenCode serves `effect` and `@opencode/plugin` to plugins from its own copy, and refuses to load them from a plugin's own `node_modules`. The other `@opencode/*` packages (`@opencode/schema`, `@opencode/client`, `@opencode/plugin-browser`) come from apex's `node_modules` and run on the host's `effect`, so they must come from the same release line as your OpenCode. When they do not, errors come from deep inside `effect`.

apex keeps them aligned: `@opencode/plugin` and `@opencode/plugin-browser` are `^2.7.0` dependencies, `effect` is only an optional peer (`^4.0.0`), and on load apex warns in the log when OpenCode is a newer minor version than the `@opencode/plugin` installed with apex, or when two copies of `effect` exist. Before each publish, `scripts/check-install.mjs` installs the package the way OpenCode does.

**What you have to do yourself.** OpenCode caches installed plugins and does not move to a new release on its own. After upgrading OpenCode, or to move to a new apex release, update the plugin (OpenCode 2.6.6 and later):

```sh
opencode plugin check                  # lists plugins and says "update available"
opencode plugin update opencode-apex   # installs the newest version
opencode reload
```

If that does not work (an older OpenCode, or a spec that is not a plain package name), force a reinstall:

1. Stop OpenCode: `opencode service stop` for the background service, or close the app. Never with a session working.
2. Delete the cached copy: `rm -rf ~/.cache/opencode/npm/opencode-apex@*`.
3. Start OpenCode again. The first time a directory is used, it installs apex again (a few seconds).

More on versions and release channels: [MIGRATION-2.5.md](MIGRATION-2.5.md#beta-channel).

## RPC calls fail

apex's RPC methods are HTTP endpoints of the OpenCode server:

```text
POST <server>/api/rpc/apex/<method>?location%5Bdirectory%5D=<url-encoded project dir>
Authorization: Basic <base64 of "opencode:<server password>">
Content-Type: application/json

{"input": { … }}
```

The `apex_callback_endpoint` tool prints the exact URLs for the current project and says where the password is stored. The settings and workbench methods live in the `apex-ui` namespace and exist only with `modules.ui`.

| Response | Cause | Fix |
| --- | --- | --- |
| `401 Unauthorized` | No or wrong Basic auth | User `opencode`, plus the server password (`apex_callback_endpoint` → `auth.password`). |
| `rpc.unavailable` ("RPC is unavailable: apex") | apex is not loaded **in the directory you targeted**: it failed to load, it is configured only for another project, or the location parameter is wrong | Check the log. Use `location[directory]=…` (URL-encoded `location%5Bdirectory%5D=`). `?directory=` is **ignored**. |
| The call works but acts on the wrong project | The location parameter was missing or misspelled, so the server used its default directory | Always send `location[directory]`. |
| `rpc.invalid_input`, e.g. `Missing key at ["payload"]` | The body does not match the method | The body must be `{"input": {…}}`. `events.ingest` needs `source` and `payload`; `tools.run` needs `tool`. |
| `events.ingest` answers "the events module is disabled (modules.events=false)" | `modules.events` is `false` | Turn the module on. |

## `events.ingest` succeeds but nobody wakes up

`{"accepted": true, "delivered": []}` is the normal answer: `delivered` is always empty since 2.4.42 and says nothing about who reacted. The event is published as `apex.event`, and an OpenCode [automation](AUTOMATIONS.md) must be waiting for it.

- There must be an active automation in **the project the call names** (`location[directory]`), with `{ type: "event", server: "apex", event: "apex.event", args }`. Its `args.source` and `args.type` must equal the event's (exact text, no globs).
- Still using `events.subscriptions` or `apex_subscribe`? They were removed in 2.4.42 and do nothing: turn each one into an automation ([before and after](MIGRATION-2.1.md#events-became-automations)).
- `events.sources` (global) must include `"external"`, as it does by default.
- Sending the same `eventID` again within 5 minutes is accepted but not published again, on purpose.
- The automation exists and is active, but does not run: see [below](#an-automation-on-the-apex-server-does-not-fire).

## Automations stop after an hour, or after a restart

This is OpenCode V2 behaviour, not an apex bug. OpenCode loads plugins per project directory and unloads a directory's plugins after 60 minutes without session activity there. After a restart nothing is loaded until something uses that directory. So nothing that runs inside the plugin survives on its own: timers, open ports, watchers. What survives is the RPC: the server loads the directory's plugins if needed, as part of the call itself.

Keep the clock (cron, a systemd timer) and the door (a webhook relay, n8n) **outside** OpenCode, and have them call the RPC. The bundled `apex-automation` skill explains the pattern.

## An automation on the `apex` server does not fire

1. `modules.automations` must be `true` (global config; off by default since 2.5). When it is off and automations on `apex` exist, apex says so once each time OpenCode starts.
2. A trigger on an event of another plugin (`rpc.<plugin>.*`) is refused unless the global setting `events.sources` lists `"plugins"`.
3. Look at the daemon: `apex_daemon status` shows `bridge` (projects, subscriptions, open streams, feeds). Subscriptions at 0 with an
   active automation means OpenCode has not reconnected yet (it retries every 1 to 30 s); the daemon log is the path `apex_daemon status` gives.
4. The plugin starts the daemon again by itself within 10 s when it dies. If it cannot run the bridge twice in a row, the project
   falls back to one local process per project, says so once and goes back when the daemon answers; `events.bridge: "process"` forces that on purpose.

## The first call is slow

- First use after installing or upgrading: OpenCode downloads apex and its dependencies from npm. Expect 20 to 30 seconds once.
- First call to a directory that is not loaded (idle unload or restart): the server loads every plugin of that directory first, about 5 seconds.

Scripts should use generous timeouts and retry with backoff on that first call.

## `tools.run` fails

| `error` | Cause | Fix |
| --- | --- | --- |
| `tool denied for tools.run (events.tools.deny): …` | The tool matches `events.tools.deny` (`question`, `subagent`, `execute` and `apex_*` by default) | Change `events.tools.deny` if you really need it. |
| `tool not in events.tools.allow: …` | Not in `events.tools.allow` (default `*`) | Add it, or a glob such as `easypanel_*`. |
| `tool not registered in this project: …` | No tool with that exact id here, e.g. an MCP server not enabled in this project | Use the exact tool id the agent sees (MCP tools are usually `<server>_<tool>`). |
| `timed out after … ms` | The tool did not finish in `events.tools.timeoutMs` (default 120000), for example while a permission question nobody answers is pending | Add an `allow` rule for that action to the agent in `events.tools.agent` (default `build`), or enable the advisor. |
| A generic message such as `Unable to write …` | The tool ran but a permission rule (`deny`) blocked it, or it failed | Check that agent's permissions and the log. |
| `tools.run is disabled (events.tools.enabled=false)` | Turned off in config | Set `events.tools.enabled: true`. |

## A setting does not seem to apply

1. Run `/apex-config`: it lists the layers apex read, every non-default setting with the layer it came from, what was ignored and why, and whether files changed since apex loaded. Layers and order: [CONFIG.md](CONFIG.md#where-apex-reads-settings-from).
2. **A key you set in a repository does nothing.** Keys that weaken protection or spend money (`guard`, `advisor`, `cred`, `redact`, `swarm.fanout`, the voice models…) count only from your global config or your personal file; a repository that sets one is warned about and ignored ([CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only)).
3. **None of a repository's apex settings count.** `projectConfig.trust` is `"ask"` by default: the first time a repository brings apex settings you are asked, and until you accept they do not count. With nobody to ask (headless) they do not count at all. An accepted answer applies at the next load ([CONFIG.md](CONFIG.md#repository-trust)).
4. **When it loads.** Saving `opencode.json` reloads apex by itself. `apex.jsonc` files (repository and personal) are not watched: run `opencode reload`. `modules.redact` and `modules.endpoints` need `opencode service restart`. Closing the window does not restart the service.
5. **A module switch goes in `modules` only**: `"modules": { "guard": true }`.
6. **An invalid value.** apex logs `[apex] config invalid (…): <layer> ignored` and drops the layer that broke validation. If even the trusted layers are invalid it logs `defaults used`. A file OpenCode cannot parse is skipped with `[apex] config <label> invalid` or `opencode config invalid`.
7. **A retired key** is accepted and ignored with a warning, for example `events.enabled` (use `modules.events`) and `events.listener` (use the `events.ingest` RPC).

## A permission request appears and goes away by itself

Look at the last lines of `<state>/opencode/permission-record.jsonl`, or run `apex_stats` ([ADVISOR.md](ADVISOR.md#who-answered-a-request)). Each request the host published has a line with how it ended and how long it took.

| What the line says | Cause | Fix |
| --- | --- | --- |
| `"end":"once"` and `"ms"` under about 1500, for the same `action` again and again | A client answers by itself (an auto-accept setting, an extension, another window) | Find the client that auto-accepts and turn that off. To have apex judge those requests instead, add the tool to `advisor.actions` (`browse_*` covers a whole family). |
| `"end":"gone"` | Inferred: the call or the turn ended and apex saw no reply. Usually the tool stopped waiting and OpenCode dropped the request | Look at why the call or the turn stopped. If a reply came later, a line with `"replaces":"gone"` follows and gives the real end. |
| `"reason":"filtered-action"` | The advisor does not judge this tool, so you were asked | Add it to `advisor.actions`, or empty the list to have every tool judged. |
| `"reason":"none"` | No note from apex reached it: OpenCode's rules, the guard's rules or the swarm's role policy asked, or the note was lost | Check those rules for this tool. |
| No line at all | Answered before it was published (a rule, a grant or the advisor), `modules.grants` is off, never closed (24 hours, or over 500 open), or the write failed | `/advisor-stats` shows the advisor's decisions. |
## A credential request does not show up

The paths and the phone form are explained in [CRED.md](CRED.md#which-client-answers).

| Symptom | Cause | Fix |
| --- | --- | --- |
| The Desktop dialog is missing after apex's `gui/` files changed | The plugin's trust is a hash of its files; a changed plugin is not trusted yet | Reload, then approve the plugin in Settings › Extensions › Plugins ([CRED.md](CRED.md#desktop-dialog)). |
| The tool answers `no-ui` | `cred.mobile.enabled` is `false` and no Desktop or TUI claimed the request, or `modules.ui` is off | Turn it on, or open the Desktop app or the TUI. |
| The tool answers `no-tunnel` | Entry and show need the tunnel for the one-time page | Run `apex_tunnel` once. Approvals still work with the phone form. |
| `no-ui` for entry or show and no phone form opened | apex sees no registered device for the push (none, no push API, or the send failed) | Register the OpenCode mobile app, or answer in the Desktop dialog or the TUI ([CRED.md](CRED.md#opencode-mobile-app)). |
| The phone form shows a link but the push with the code never arrived | The device is expired or paused, or another plugin's `send` hook skipped the push | Answer at the computer, or wait for the request to time out. |
| The secure page says "This page is closed" after three wrong codes | The third wrong code kills the page and cancels the request | Ask again: a new request has a new code and page. |
| "This page is closed" after saving | Not an error: the save went through and the page closes once the plugin has the values | Nothing to do. |
| The page answers 410 and the request is cancelled | Another browser opened the page link after the first one bound it | Open the link only in the browser that shows the request; ask again. |
| No code on the phone | The code push goes out only once the page is open, under its own archived child session titled `apex · secure code`. Tapping the notification opens OpenCode and removes it | Pull down the notification shade and read the code without tapping. Use **Send the code again** on the page (3 at most, 15 s apart). If it still fails, look for `code push: no archived session` in the log. |
| Load warning: `"cred.mobile.allowTyped" is retired` | The key is from an older config | Remove it. |

## A change in the Machines panel is not saved

The Setup view of the Machines panel refuses a change in words and writes nothing. The rules are in [MACHINES.md](MACHINES.md#when-a-change-is-refused).

| Symptom | Cause | Fix |
| --- | --- | --- |
| "Not saved: Create, step 2 › shell. This key is not one apex reads here." (any "Not saved: …") | The message names the field and the reason. Here, a step has a key the runtime does not read | Fix or remove that field and save again. |
| "The key … holds a secret in plain text. Write {{cred.NAME}} there and store the secret as a credential." | A literal secret under a key such as authorization, token, key, secret, password or cookie, also in a command's `env` | Store the secret as a credential (Setup, Credentials, **Add credential**) and write `{{cred.NAME}}` or `{{env.NAME}}` there. `env:NAME` and `file:PATH` are refused in a machine step. |
| "Providers are read-only while … holds a secret in plain text" | One provider holds a literal secret, which locks every provider | Move that secret to a stored credential in the config file. |
| "A machine operation is running. Changes wait until it ends." | Saving the config reloads apex and would cut the operation | Wait until the machine's operation ends, then save again. |
| "The change is not saved yet. Try Confirm again." | At confirm a machine operation runs or the machines could not be read; the change is still pending | Press **Confirm** again before the card expires (120 seconds). |
| "The review expired. Make the change again." or "The change was not saved." | The card expired, the config changed in between, or a rule now refuses. The message is general at this step: it does not name the field | Make the change again. |
| "Set in your personal file, so it is read-only here." | The entry comes from your personal file | Change it there. The Setup view writes the global config only. |
## The browser tools say "No desktop browser is connected"

That message comes from OpenCode: no browser is attached to the session. To let agents use your own browser, install OpenCode's [browse](https://opencode.ai/product/browse) and use its tools.

---

# Developer notes

## Running a local checkout

Point OpenCode at the plugin **directory**, not a file:

```jsonc
// opencode.json
{ "plugins": [{ "package": "/path/to/opencode-apex" }] }
```

Then, in that directory:

```sh
bun install
npm run typecheck                 # tsc --noEmit
npm test                          # sh scripts/test-isolated.sh
npm run typecheck:client          # the TUI client
npm run check:install             # install like OpenCode does: one effect copy, plugin imports
bun -e "await import('./index.ts'); console.log('OK')"   # load smoke test
```

`prepublishOnly` runs the build, `test`, `typecheck`, `typecheck:client` and `check:install`: a misaligned dependency cannot be published. To watch the plugin load, run a throwaway server in the foreground: `opencode serve --port 4096 --print-logs --log-level info`.

## Rules that keep apex loading

- **V2 imports only**: `@opencode/plugin` and `@opencode/plugin/effect`, never the V1 package `@opencode-ai/plugin`.
- **No own `effect` version.** OpenCode serves `effect` and `@opencode/plugin`. Import them freely but never declare `effect` as a regular dependency.
- **Keep `@opencode/plugin` current.** It pulls the `@opencode/schema` and `@opencode/client` that match the host. Keep its range in step with the OpenCode versions you support ([COMPAT.md](COMPAT.md)).
- **Tool and RPC schemas are plain JSON Schema**, not `Schema.Struct` from `effect`. A schema built by another copy of `effect` is not recognized and the plugin is disabled with `undefined is not an object (evaluating 'ast._tag')`.
- **The RPC definition needs an `id`** (`{ id: "apex", methods, events }`).
- **The plugin must start with no configuration at all.** Every field of the Zod schema in `core/config.ts` has a `.default()`. Never add a required top-level field.
- **No per-directory state at module level.** The module is imported once per process and registered once per directory: mutable state belongs inside `register()`.
- **The event bus is global.** `ctx.event.subscribe()` delivers events from every directory. Filter session events by `event.location.directory`.
- **Register a module with `isolate`** ([COMPAT.md](COMPAT.md#how-apex-copes)) and probe optional host pieces with `hostHas`.

## Effect 4, not 3

The API names changed: `Effect.catch` (not `catchAll`), `Effect.andThen` (not `zipRight`), `Effect.promise`, `Stream.tap` / `Stream.runDrain` / `Effect.forkScoped`. Each module exports `register(ctx, config): Effect<…, never, Scope>`. Registrations use `yield* ctx.tool.transform(…)`, `ctx.session.hook(…)` or `ctx.permission.hook(…)`; cleanup goes in `Effect.addFinalizer`.

## Bun quirks

- `bun -e` resolves bare imports from the current directory, not from the imported file. Run smoke tests from the plugin directory.
- `bun install` can hang silently when `package.json` references a package that does not exist on npm. Check with `npm view <pkg> version`.
- Type-only re-exports must be marked: `export { apexBus }` plus `export type { ApexBus }`. Mixing them fails at run time.
- Stale `node_modules` symlinks (for example to a temporary test directory) cause `Not a directory` errors when loading. Remove them first.

The editor does not catch two failures that the runtime does: importing a name another file does not export, and a type-only re-export in a value position. Always run the load smoke test and `npm run typecheck`.
