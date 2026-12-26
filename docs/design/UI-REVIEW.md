# UI review: what apex shows, and the rules it is checked against

Status: review done for 2.4.41 (2026-12-26). The rules below are what a new screen or text must follow. They come from
OpenCode 2.6.6 (`packages/desktop/crates/opencode-plugin-spec/docs/{writing-a-plugin,api}.md`, `plugins/opencode.d.ts`, the
first-party plugins in `packages/desktop/plugins/`, the TUI feature plugins in `packages/tui/src/feature-plugins/`).

## What OpenCode does (checked in its source)

- **Language.** Desktop: `App.Locale()` and `App.LocaleChanged`, plus the `I18n` service (`T`, `Number`, `Date`, `RelativeTime`,
  `Plural`). A plugin may ship `locales/<id>.json`; the app has about 70 catalogues. The Desktop plugin window has **no `Intl`**:
  numbers and dates must come from the `I18n` service (apex wires it in `gui/init.ts` through `gui/i18n.ts`). The TUI has no locale
  API and is English only; its helpers use the system locale. The server side of a plugin gets **no language at all** (no locale in
  the RPC context, no config key): server text is English unless a client passes its language (the voice call and read aloud do).
- **Theme.** Semantic tokens only (`"text-weak"`, `"status-danger"`, `"surface-1"`…); the host follows the system or the picked theme and
  redraws. `ui.hex` is for a literal colour. TUI: `ctx.theme.text.*`, nothing else.
- **Commands.** `ctx.AddCommand({ id, title, description, slash })`: sentence-case title, description a short phrase. Server commands
  (`/goal`): lowercase or sentence case, no full stop, argument hints in brackets `[pause|resume|clear]`.
- **Components.** `ui.button` with `size: "small"` in rows, variants `neutral`, `ghost`, `submit`; `ui.settingsRow`/`ui.settingsList` for a
  settings page; icon-only buttons carry a `label`/`help`; rows use `align: "center"`; `view.Memo` keyed on a version that includes the
  locale; contributions are withdrawn by the host when the half goes away; re-register what was computed outside a render on
  `I18n.Changed`/`App.LocaleChanged`.
- **Toasts.** Only for the result of something the person did, or a failure that needs them. Never for background state.
- **Manifest.** `plugin.toml`: `name`, one-sentence `description`, `capabilities` limited to what is used (the "Enable plugin?" prompt lists
  them), `authors`, `homepage`, `license`.

## Rules apex checks against

### 1. Text
1. True against the code. 2. Clear to someone who does not know apex's internals: no module ids (`apex-ui`), RPC names, config keys in prose
(a key may appear where the person must type it), no version numbers, no debug wording ("no answer", "rpc"). 3. Short, sentence case, no full
stop on titles and buttons, argument hints in `[a|b]`. 4. One word per thing (glossary below). 5. Plurals and units right (`.one`/`.other`;
`s`, `min`, `h`, `kB`). 6. An error says what to do ("Try again in a moment"), never only what failed. 7. Text meant for the model stays
English and is not touched by any of this.

### 2. Language
1. Every visible string of `gui/` and `client/` comes from a catalogue with `EN` and `ES` of the same keys and placeholders
(`gui/*-text.ts`, `client/tui-*-text.ts`); `makeSay(EN, ES)` in `gui/i18n.ts`. Spanish for `es*`, English for every other language.
2. Dates, numbers, durations and sizes through `formatNumber/DateTime/Time/Duration/Bytes` (host `I18n` in Desktop). 3. What changes with the
language redraws live: locale in the `view.Memo` key, titles and commands re-registered on `LocaleChanged`. 4. The terminal reads
`LC_ALL`, `LC_MESSAGES`, `LANG`. 5. Server text is English (see below). 6. Tests: `ui-text-*.test.ts` fail when a key lacks a language or a
placeholder, `ui-text-scan.test.ts` fails when a visible literal is hardcoded in `gui/` or `client/`.

### 3. Themes
Only tokens (no `#rrggbb`, no `rgb(`, no ANSI codes); disabled and weak text still `text-weak` or stronger (WCAG AA is the host token's job, so
never lighten it); a status is never shown by colour alone (a word or icon goes with it); terminal: `ctx.theme.*`, no colour when the host asks for none.

### 4. Fit
Host components and sizes; rows `align: "center"`; narrow panel (about 420 px) and window (520 px) must not clip or overflow (wrap, stack,
dropdown instead of segmented control); icon-only buttons have a label; empty, loading, error and offline states each have a sentence; nothing
steals focus; no toast without a person's action; a hidden panel does no work; the control sits where OpenCode puts such things
(settings page under Settings › Plugins, panel in the session side region, composer pill/toolbar for the call and read aloud).

### 5. Integration
Ids namespaced (`apex-…`, `live-output.open`); commands do not clash with OpenCode's; settings searchable (`entries`); contributions are withdrawn
on reload (the host does it; `AddDialog` and commands are re-added only when closed); no duplicate entries after a reload.

## Glossary (one word per thing)

| English | Español | Not |
|---|---|---|
| workbench | banco de trabajo | dashboard, cockpit |
| permission advisor (advisor) | asesor de permisos | breaker, oracle |
| librarian | bibliotecario | |
| swarm (the orchestrator and its subagents) | enjambre | fleet |
| subagent | subagente | helper agent (log text only) |
| live output | salida en vivo | shell output |
| command (a shell command) | comando | shell command |
| plan, step | plan, paso | task list (only where it is the OpenCode todo) |
| credential | credencial | secret (only for the value) |
| memory | memoria | wiki (config key `…wiki…` only) |
| proposal | propuesta | |
| module | módulo | |
| guard | reglas por agente (guardia) | meta-permissions |
| trial detection | detección de prueba | shadow mode |

## Findings and what was done (2.4.41)

Fixed (details in CHANGELOG):
- The settings page died with "failed to render" when many groups were open: `groupViews` looped every key once per group and compared
  values with `JSON.stringify` each time; in the plugin interpreter that went over the 250 ms script budget. Now one pass.
- Live output, plan, credential dialogs, workbench tabs and every terminal screen were English only; now English and Spanish, live.
- The `/apex-guard` report was always Spanish; now English like every other command reply.
- Validation errors, secret summaries and "saved · …" notes on the settings page were English on a Spanish page.
- The settings module grid overflowed a narrow window; module titles leaked `apex-ui`; the Live output header did not line up.
- Slash command descriptions: one style, hints in brackets, no backticks.

## Proposals (not built)
- **Rename the plugin id** `opencode-apex-cred` (it now does much more) to `apex`; needs a new trust approval and moves saved state.
- **Prefix every server command with `apex-`** (`advisor-stats`, `learn-*`, `memory-sync`, `browser-target`), keeping the old names as aliases for a release.
- **Ship `locales/<id>.json`** and use `I18n.T` so the other host languages (and the host's own plural rules) are available; the current two-language
  catalogues would become the `en` and `es` files. Large mechanical change, needs a plural and ordering review.
- **Pass the client language to the server** on RPC calls (a `lang` field) so slash replies, forms and notices could be Spanish; OpenCode gives the server no locale.
- **Virtualise the settings page** (about 300 keys): all groups and every Advanced section open still cost about 320 ms in the plugin interpreter.
- **Unify `[apex·memory]` and `[apex · x]` tags**; the first is matched by the silent-sentinel logic and by tests.
