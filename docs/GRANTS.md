# Remembered permissions

When OpenCode asks you to allow something and you answer "once", apex remembers a narrow version of that permission for the project, so the same request does not ask again. It does the same for what the [permission advisor](ADVISOR.md) allows. On top of that, a safe profile lets plain read-only commands through without asking.

## Turn it on or off

On by default. The block is `grants` (it is not a module switch). Everything in it is global-only: a repository cannot change it.

```jsonc
{ "grants": { "enabled": false } }
```

`"profile": "off"` turns off only the safe profile. `fromUser` and `fromAdvisor` choose which answers create grants.

## Example

Keep grants for 30 days and let the project's tests run without asking:

```jsonc
{ "grants": { "ttlDays": 30, "profileTests": true } }
```

Look at what apex remembers, in OpenCode:

```text
/apex-grants
/apex-grants revoke <id>
/apex-grants clear
/apex-grants stats
```

## What can be remembered

| Action | What the grant covers |
| --- | --- |
| `shell` | The exact command, or `<cmd> *` for plain read-only commands with simple arguments |
| `external_directory` | The project root (never the session directory or a parent of it) |
| `read`, `edit`, `write`, `patch` | The exact file |
| `webfetch` | The origin of the URL, or the exact URL when the host is `localhost`, private, `*.internal` or an IP address. A GET or HEAD covers only GET and HEAD. Your own "once" on another method covers only that method; from the advisor, a POST, PUT, PATCH or DELETE is asked every time. An older grant with no method counts as GET and HEAD |

What you approve lasts `ttlDays` and each use extends it. What the advisor allowed lasts 24 hours from that moment, and using it does not extend it; when you approve the same thing yourself, the grant becomes yours. What it allows in the [risk classes](SWARM.md#risk-classes) `publish-push`, `deploy`, `upload-exfil`, `credentials` and `external-messaging`, when you turned them on, is never remembered, and neither is its allow of any call that needs [your own words](ADVISOR.md#who-can-authorise): only a grant of yours answers those.

Never remembered: destructive commands; commands with quotes, `$`, `*` or shell wrappers; names that look like secrets; any other action. A deny, an `ask` forced by a [guard](GUARD.md) rule or by a parallel session, and a request that carries a reason are never turned into allow.

For a [risk class](SWARM.md#risk-classes) set to `person`, only a grant **you** made for exactly the same command, file, folder or address answers. What the advisor allowed, the safe profile, `grants.allow` and your wider grants (`git log *`, a whole site, a project root for one of its folders) do not. So a `webfetch` to a public site, which is remembered as the whole site, asks every time.

A folder where writing means running code is never granted, however it is reached: Claude Code's config and install, autostart and git config, the homes of package managers and runtimes (npm, bun, cargo, rustup, nvm, deno, pyenv), the whole cache, and system trees (`/usr`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/boot`, `/var/lib`, `/var/spool/cron`, `/etc`).

Answering "always" creates the same narrow grants as "once". Then apex removes, from the rules OpenCode saved with that answer for this project, the `shell` and `external_directory` ones that are broader than apex would grant (a bare `*`, `rm *`, `curl *`, a folder that contains the session directory). It logs which ones; no message reaches you. Other actions you allowed "always" are kept: that is your explicit choice. Rejecting creates nothing.

## The safe profile

Before a request reaches the advisor or you, apex lets these through without asking:

- read-only shell commands whose path arguments stay inside the project (`~`, `$`, `/proc`, `/sys`, `/dev`, `.git` and sensitive folders are refused);
- read-only `git` subcommands, only when the repository's `.git/config`, `.gitattributes` and `.git/info/attributes` hold no `fsmonitor`, `external`, `textconv`, `filter.`, `pager` or `command` setting.

The profile does not save what it allows as grants, and does not cover a request with a reason, a forced ask, or a sub-agent of the advisor.

`grants.profileTests: true` also lets these exact commands run: `npm test`, `npm run test`, `bun test`, `bun run test`, `pnpm test`, `yarn test`, `pytest`, `go test ./...`, `cargo test`. Tests run project code, so it is off by default.

`grants.allow` adds your own entries, `{ "action": "shell", "pattern": "make lint" }`. They go through the same checks as grants: a bare `*`, destructive or sensitive rules and folders apex would not grant are ignored, with a log line. A webfetch entry takes `https://host/*` for a public host, or an exact URL, and covers every method.

## Options

All keys are in [All settings](CONFIG.md#all-settings) under `grants`: `enabled`, `fromUser`, `fromAdvisor`, `ttlDays` (for what you approved; sliding: each use extends it; `0` means no expiry), `maxPerProject`, `profile`, `profileTests`, `allow`.

`/apex-grants stats` shows, per project and day (30 days kept), how many requests the profile, the grants, the advisor and you settled, and how you answered ("once", "always", "reject").

## Limits

- Grants are per project. A grant does not outlast `ttlDays` without use, or the `maxPerProject` limit (the least used go first).
- The project's own `opencode.json` is not separated from your settings: an agent that can write it can already change OpenCode's permissions, which apex does not control.
- No model tool creates or deletes grants; only you do, with `/apex-grants`.
