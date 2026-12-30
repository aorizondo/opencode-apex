# Working on opencode-apex

Guide for people and coding agents who change this repository. To use apex, read the [README](README.md). If you report a vulnerability, read [SECURITY.md](SECURITY.md).

## What this is

A TypeScript plugin for OpenCode V2 (`@opencode/plugin`), run with Bun and published to npm as `opencode-apex`. It loads into the OpenCode server process. A small per-user daemon (`daemon/`) outlives the plugin for tunnels, webhooks, the usage store and voice calls.

## Layout

| Path | What is there |
| --- | --- |
| `index.ts` | Entry point. Reads the config, decides which modules are on, registers each one inside `isolate(...)` so one failure turns off only that module. Also holds the version constant. |
| `*.ts` in the root | The modules: `redact`, `cred`, `guard`, `advisor`, `swarm`, `plan`, `events`, `endpoints`, `extras`, `memory*`, `tour`, `ui`, and so on. Each exports `register(ctx, config)`. |
| `core/` | Shared code: `config.ts` (zod schema, sensitive keys, layers), `settings-schema.ts` (texts and defaults for the settings page), `compat.ts` (`hostHas`, `isolate`), `safe-defaults.ts`, grants, wiki, usage store, voice. |
| `daemon/` | The apex daemon: HTTP routes, tunnels (OpenTunnel), webhooks, credential pages and proxy, voice, usage, embeddings. |
| `gui/` | The Desktop plugin (`plugin.toml`, loaded as raw `.ts`): settings page, plan bar and panel, credential dialog, live output, voice. |
| `client/` | The terminal (TUI) plugin, built to `dist/` by `client/build.mjs`. |
| `mcp/` | MCP servers apex exposes (events, plan app, workbench app). |
| `browser/`, `browser.ts` | The deprecated browser module. |
| `skills/` | Skills shipped to agents (`SKILL.md` each). |
| `bin/` | `apex-call`, the command the voice-call shortcut runs. |
| `scripts/` | Build, test runners, install check, canary, documentation generator. |
| `test/` | One standalone script per suite. |
| `docs/` | User documentation. `docs/design/` is internal history, not user documentation. |

## Commands

```sh
bun install --frozen-lockfile     # Bun and Node 24, as CI does
npm run build                     # kdbx bundle + TUI client to dist/
npm run typecheck                 # server code
npm run typecheck:client          # TUI client
npm run typecheck:host            # against several OpenCode plugin versions (needs a network)
npm test                          # every suite, in a throwaway state directory
npm run check:install             # packs and installs the package like OpenCode, checks one copy of effect
bun -e "await import('./index.ts'); console.log('OK')"   # load smoke test, run from this directory
```

To try a checkout, point OpenCode at the directory: `{ "plugins": [{ "package": "/path/to/opencode-apex" }] }` in a test `opencode.json`. Never develop against your everyday OpenCode data.

## How to test

- Every file in `test/` is a script, not a `bun test` suite: run it with `bun test/<name>.test.ts`. It prints one line per check and exits non-zero on failure.
- A new suite goes into the `test:suites` chain of `package.json` (or the list in `scripts/test-workbench.sh` for `wb-*` suites), or CI never runs it.
- Set `APEX_DAEMON_HOME` (and `XDG_*`) to a throwaway directory when you run a test by hand, so it cannot touch a live daemon. `npm test` does it for you (`scripts/test-isolated.sh`); a test that reaches the real daemon directory fails by design.
- Tests use fake contexts and fake providers. They do not call models and do not need a running OpenCode.
- `prepublishOnly` runs build, tests, both typechecks and the install check. A misaligned dependency cannot be published.

### Tests that guard the documentation

| Test | What it checks |
| --- | --- |
| `docs-config` | `docs/CONFIG.md` lists every setting with its schema default. After a change in `core/config.ts` or the texts of the settings page, run `bun scripts/docs-config.ts --write` and commit the result. |
| `docs-links` | Every relative link and `#anchor` in the Markdown files resolves. |
| `docs-examples` | JSON examples that hold apex settings use real keys and values the schema accepts. |
| `defaults`, `defaults-2-5`, `settings-layout`, `skills-names` | Module defaults in `index.ts`, the 2.5 defaults, the list of modules the settings page shows as on, and skill names. |

## Rules learned the hard way

- **A change in `gui/` is not finished until it has been seen in a window.** Types and unit tests draw nothing: 2.4.43 shipped a panel that failed on its first draw, and five parts never loaded in OpenCode Web. Run `bun scripts/web-serve.ts` and open each panel ([docs/WORKBENCH.md](docs/WORKBENCH.md#look-at-the-window-before-a-release)).
- **A plugin that comes from a server is a remote plugin**: it may only hear and call its own server. Subscribe through `gui/server-events.ts`, and expect the host to throw or give `null` where the types say `undefined`.

**Loading**
- Import only the V2 packages `@opencode/plugin` and `@opencode/plugin/effect`, never the V1 `@opencode-ai/plugin`.
- Never declare `effect` as a regular dependency: OpenCode serves its own copy, and two copies break `Schema` checks. `npm run check:install` fails when there are two.
- Tool and RPC schemas are plain JSON Schema, not `effect` `Schema.Struct`. A schema built by another copy disables the plugin with `undefined is not an object (evaluating 'ast._tag')`.
- The plugin must start with no configuration. Every field of the schema has a `.default()`; never add a required top-level field.
- No per-directory state at module level. The module is imported once per process and registered once per directory: mutable state belongs inside `register()`. The event bus is global: filter session events by directory.
- Registrations must not crash the plugin. Wrap new modules in `isolate("name", effect)`. `redact`, `cred` and `guard` are the exception on purpose: a failure there must stay loud.
- A feature that needs something a host may lack checks `hostHas(ctx, "…")` and turns itself off with one log line.

**Imports and constants**
- An import cycle that reads a top-level `const` fails only at run time, with "Cannot access 'X' before initialization", and the editor and `tsc` stay silent. Put constants shared by several modules in a leaf module that imports nothing from the modules that use it, and never read an imported constant while a module is loading.
- Type-only re-exports must say so: `export type { Foo }`. `export { Foo }` of a type fails at run time.
- Check that a name you import really exists (grep). Run the load smoke test and `npm run typecheck` before you call a change done.

**Defaults**
- Defaults live in three places that must agree: the zod schema in `core/config.ts`, the fallbacks in `index.ts` (`?? true`), and the duplicated objects (`core/stuck-rules.ts`, `core/memory-track.ts`, `redact.ts`, `cred.ts`). The tests `defaults`, `defaults-2-5`, `safe-defaults-equivalence` and `settings-layout` read them; change all copies together.
- Which modules are on by default is also written in `gui/settings-layout.ts` (`MODULE_DEFAULT_ON`) for the settings page. A test compares it with `index.ts`.
- Installing the plugin must be enough. A new feature is on by default only when it is local, cheap, reversible and tested. It stays off when it needs a download, a paid model, a third party, a plain-text secret or a decision of the person (see `docs/design/DEFAULTS-2.5.md` for the reasoning). A key the person wrote must keep its value; where a new default changes the meaning of an old config, keep the old meaning (`keepTwoFourMeaning` in `core/config.ts`).

**Config keys**
- Every new key needs: a zod entry with a default, an English description in `core/settings-schema.ts` (`DESCRIPTIONS`), a title and a Spanish help text in `gui/settings-text.ts`, and a place in `gui/settings-layout.ts`. `settings-schema`, `settings-layout` and `docs-config` fail when one is missing. The limits on text length are enforced by `settings-layout`.
- A key that weakens protection, spends money or sends data elsewhere is **sensitive**: add it to `SENSITIVE_CONFIG_PATHS` in `core/config.ts`. A repository can never set it; it counts only from the global config or the personal file. A hostile repository is the threat model, since its files are read.
- Secrets are never shown or logged: references (`env:NAME`, `file:PATH`) only, and the key is listed in `isSecretSettingPath`.
- Remove no key silently. A retired key stays in the schema, does nothing, and its description says so.

**Text**
- Code, logs, commit messages and documentation are in English. Text the model reads (tool descriptions, prompts) stays short and in English. Every text a person reads exists in English and Spanish and lives in a catalogue: `gui/*-text.ts` and `client/tui-*-text.ts` for the screens, `core/text/*-text.ts` for what the server writes (command descriptions, replies, notices, forms). Command names are never translated.
- On the server, run what writes for a person inside `speaking(ctx, sessionID, …)` (`core/language.ts`) and read the words with `personSay` (`core/speaking.ts`). Outside it everything is English, so a model or a log never gets Spanish; a text that has both readers is written twice (`person` and `model`). `test/person-text.test.ts` fails on a missing translation or a loose sentence. How it works for the user: [docs/LANGUAGE.md](docs/LANGUAGE.md).
- A statement in the documentation must be true in the code. When you change behaviour, change the page in the same commit.
- **A `view.Memo` that draws a `ui.field` must carry the editor's `Version()` in its key**: without it the fields did not take focus or show typed text (2.5.1, the machines panel and the workbench). `test/gui-memo-editors.test.ts` checks it.

## Documentation

- One home for each topic: `docs/<MODULE>.md` for a module, `docs/CONFIG.md` for settings (do not copy key tables into other pages: link to them). The index is [docs/README.md](docs/README.md).
- Module pages follow one shape: what it does, how to turn it on or off, an example that works, options, limits.
- History goes to `CHANGELOG.md`, not to the pages. `docs/design/` keeps the design notes of features; each file says at the top that it is internal and whether it was built.
- Images are in `docs/images/` and are referenced from the README by absolute `raw.githubusercontent.com` URLs on `main`, so they also show on npm. Use invented data only.

## Release and beta

1. Work on a branch `feat/<version>` or `docs/<topic>`; merge through a pull request into `main`. Local checks first: `npm run build && npm run typecheck && npm run typecheck:client && npm test`.
2. Bump the version in `package.json` **and** in the `VERSION` constant in `index.ts` (the publish workflow checks both and the tag). Add `## [x.y.z] — date` to `CHANGELOG.md` (the workflow fails without it). Put new work under `## [Unreleased]` until then.
3. Publishing is a GitHub Release with tag `vX.Y.Z`. `.github/workflows/publish.yml` publishes with npm Trusted Publishing (no token in the repository) and picks the dist-tag: any version with a hyphen (`2.5.0-beta.3`) goes to `next`; a normal version goes to `latest`; a version lower than `latest` goes to `legacy-X.Y`. Never publish by hand.
4. A beta is a semver pre-release: `2.5.0-beta.1` sorts before `2.5.0`. The daemon is replaced when the plugin is newer, and betas compare correctly (`compareVersions`, `newerVersion`).
5. After publishing, check that `npm view opencode-apex version` (or `opencode-apex@next`) shows the version before you reload a running OpenCode: it installs the package from npm when it reloads.

## Commits and pull requests

- English, imperative, in the style of the history: `feat(voice): …`, `fix(redact): …`, `docs: …`, `test: …`. One logical change per commit, small.
- A change to behaviour comes with its test, its documentation and an entry in `CHANGELOG.md` under `[Unreleased]`.
- Do not commit secrets, local paths, host names, or real names and data in examples, tests or screenshots.
- Agents: never push, open a pull request or publish unless the person asked for it in this conversation.
