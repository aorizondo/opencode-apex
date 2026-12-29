# Shapes and rules (OpenCode v2.7.0)

Source files are under `packages/`. The live schema is https://opencode.ai/config.json.

## Providers

```jsonc
// Shape only. The verified example, with body.stream_format, is in docs/CONFIG.md of the apex package.
"providers": {
  "selfhost": {
    "name": "Self-hosted voice",
    "settings": { "baseURL": "http://127.0.0.1:8880/v1", "apiKey": "not-needed" },
    "models": {
      "tts-local": { "type": "speech", "name": "Local TTS", "package": "@opencode/ai/providers/openai-compatible/speech" },
      "stt-local": { "type": "transcription", "name": "Local STT", "package": "@opencode/ai/providers/openai-compatible/transcriptions" }
    }
  }
}
```

- Model fields (`schema/src/config/provider.ts`): `modelID`, `type`, `family`, `name`, `releaseDate`, `compatibility`, `package`, `realtime` (`auth`: `ephemeral`, `none` or `direct`), `settings`, `headers`, `body`, `capabilities`, `limit`, `cost`, `variants`, `disabled`. A provider has `name`, `env`, `package`, `settings`, `headers`, `body`, `identity`, `discovery` (read a gateway's model list) and `models`.
- `type` (`schema/src/model.ts`): `chat`, `decision`, `image`, `video`, `realtime`, `embedding`, `transcription`, `speech`, or any string. An unset type is chat. Only chat models are offered for sessions; realtime models that answer in speech are offered as voice models.
- The V1 `provider` key (`core/src/v1/config/provider.ts`) has `options` and models with `provider.npm`/`provider.api`, no `type`, no `package`. `core/src/config/normalize.ts` migrates it into `providers`. The same provider id in both keys with different content is reported as a conflict.
- `enabled_providers` and `disabled_providers` still work: they become `provider.use` deny rules.

## Permissions

- `permissions: [{ "action": "shell", "resource": "git *", "effect": "allow" }]` at the top level of a file, or inside `agents.<id>`.
- Evaluation (`core/src/permission/policy.ts`): `rules.findLast(match)`. The last rule whose action and resource match decides. No match: `ask`.
- Put the general rule first, the exceptions after: `[{shell, *, ask}, {shell, "git status", allow}]`. Reversed, the `ask` wins.
- Across files, later documents are appended after earlier ones: global, then project from the root down, direct files before `.opencode/` ones. The last file's rules win.
- Top-level `permissions` are appended to every existing agent first, then each agent's own. For path actions `~` and `$HOME` expand; shell resources are raw command text and are not rewritten.
- Plugins add their own rules before yours and can settle an `ask` with hooks (apex's advisor and guard do), so the effective answer can differ from the file.

## Agents

`core/src/config/plugin/agent.ts`: for each `agents.<id>`, `disabled: true` removes it; otherwise it updates the agent if it exists (an agent created by a plugin or a built-in) or creates it. The config agent plugin is registered after package plugins, so it runs last. A new agent gets the top-level `permissions` plus its own.

## Experimental flags

Resolution (`core/src/flag/resolve.ts`): `OPENCODE_FLAGS` (`flag`, `-flag`, `all`), then `experimental.<flag>` from the highest-priority config that sets that key (2.7.0; up to 2.6.x, the highest-priority document with an `experimental` block, as a whole), then `experimental.all_flags: true` from the highest-priority document that sets it, then the build default (on for local and dev builds, off for releases; opt-in-only flags off everywhere). `opencode_api` is no longer a flag in 2.7.0: it is a permission, always on. The registry with descriptions: `schema/src/config/flag.ts`. `GET /api/experimental/flag` reports the UI flags and cannot set any.

## MCP

`schema/src/mcp.ts` and `core/src/config/normalize.ts`: `mcp.servers.<name>` is `{ type: "local", command: [...], cwd?, environment?, disabled?, codemode?, timeout?, protocol?, pool? }` or `{ type: "remote", url, headers?, oauth?, identity?, disabled?, codemode?, timeout?, protocol?, pool? }`. The V1 form `mcp.<name>` is migrated. Remote servers use OAuth unless `oauth: false` or an `identity` is given. Use `{env:NAME}` for header and environment secrets.
