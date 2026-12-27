# Language

What apex writes for you is in the language of your OpenCode: Spanish when the interface is in Spanish, English in any other language. That covers command descriptions and answers, notices, forms, approvals, the one-use page for the phone, the settings page, the panels and the terminal screens. Command names and the words you type after them are never translated.

What a model reads (prompts, tool descriptions and their results, skills) and the technical log are always in English.

## Turn it on or off

There is nothing to turn on. To fix a language whatever OpenCode uses, set `language` in your **global** config or your personal project file:

```jsonc
{ "language": "es" }
```

It accepts `en` and `es`. It is **not set** by default. A repository cannot set it.

## How apex knows it

| Where | Source |
| --- | --- |
| Desktop and Web | The interface language of the app (`App.Locale()`), followed live. |
| Terminal | `LC_ALL`, `LC_MESSAGES`, then `LANG`: OpenCode's terminal interface is English only and names no language. |
| Server | It has none. Each window and each terminal tells it theirs when it opens, when the language or the session changes, and once a minute. |

The server keeps the last one in `<state>/apex-language.json` (`~/.local/state/opencode` by default), so it is right from the start next time. Before any window has ever said anything, it is English.

## Several windows in different languages

- **An answer, a form or a notice** goes in the language of the window that shows that session. If several show it, the one you used last.
- **Command descriptions** follow the window you used last: OpenCode keeps one list of commands for all of them. They change when you move to the other window.
- `language`, when set, wins over all of this, also in the screens of the window (they change within a minute of opening).

## Limits

- The window needs the apex Desktop plugin and the terminal its apex plugin: without them nobody tells the server, and it stays in the last language it knew.
- When a text is read by you and by the agent at the same time, it is in English: the reason in a permission prompt, the plan file (`apex_plan_show`), and what the agent itself says about a tool's result. The agent answers you in the language you write in.
- Errors from other programs (git, the file system, a provider) are shown as they come, after a translated sentence.
- Workbench proposals keep their evidence in English, except the ones about dictation. The apps apex shows inside the conversation (plan and workbench) are in English.

For contributors: the words are in `core/text/*-text.ts` (`EN` and `ES`), read with `personSay` (`core/speaking.ts`). `test/person-text.test.ts` fails when a translation is missing or a text for a person is written outside a catalogue.

Related: [CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only), [SETTINGS.md](SETTINGS.md).
