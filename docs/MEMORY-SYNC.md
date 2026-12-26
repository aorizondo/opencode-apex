# Memory sync

Keeps apex's wiki (the agent's memory) in a git repository you choose, so several machines share one memory. Git only moves the
data: apex merges each file itself. Design and decisions: [design/MEMORY-SYNC.md](design/MEMORY-SYNC.md).

## Turn it on or off

Off by default. Two keys turn it on: `modules.memorySync: true` and `memorySync.repo`. Both are sensitive, so they count only from
your global or personal config, never from a repository: the repository would decide where your memory leaves the machine, and
synced orders become standing instructions on every machine ([CONFIG.md](CONFIG.md)). To stop, remove `modules.memorySync`.

## Example

```jsonc
// global config
{
  "modules": { "memorySync": true },
  "memorySync": {
    "repo": "git@github.com:alice/apex-memory.git",
    "machine": "pc"
  }
}
```

Authentication is the machine's own git setup (ssh keys, a credential helper). Nothing secret goes in the config. Git runs
without prompts: an ssh key needs an agent (no passphrase prompt), and the host must already be in `known_hosts`.

## Options

| Key | Default | Notes |
| --- | --- | --- |
| `memorySync.repo` | required | `git@host:path`, `ssh://…`, `https://…` without user or token, or `file://…`. A URL with credentials is refused. |
| `memorySync.branch` | `"main"` | |
| `memorySync.dir` | `"wiki"` | Folder of the repo that holds the wiki. Relative, no `..`. Everything outside it is never read or written. |
| `memorySync.intervalMinutes` | `15` | At least 5. |
| `memorySync.machine` | hostname | Name in commits (`apex-sync <apex@machine>`). Set it in Docker. |

All settings: [CONFIG.md](CONFIG.md#all-settings).

## What is synced

- `<dir>/entities/*.md` (names starting with `_` or `.` are skipped)
- `<dir>/log/YYYY-MM.md`
- `<dir>/orders.json`, **global orders only**. Session and project orders stay on the machine that made them.
- `<dir>/docs/` (text and Markdown, 256 KB each, 4 levels) only with `memory.store: "opencode"` ([MEMORY-IMPORT.md](MEMORY-IMPORT.md)). If both sides changed a file, the local one stays and the other version is kept beside it as `docs/<name>.conflict-<hash>.md`. `scripts/` is never synced.

Never synced: `.history/`, `learn/`, locks, temporary files, grants, credential stores. The rest of the repo is
left alone, so an existing repo with an older snapshot layout keeps working.

## When it runs

At startup, every `intervalMinutes`, two minutes after the last wiki write, and with the command:

| Command | What it does |
| --- | --- |
| `/memory-sync status` | Last result, failures, backoff, auth state, and why a push was held back. |
| `/memory-sync now` | Runs a cycle now (also retries after an auth failure or a backoff). |
| `/memory-sync force` | Runs a cycle and pushes even if the deletion guard stopped it. |

A cycle fetches, merges three ways (base = the last synced commit), pushes without force, then writes the result into
your wiki. A write you make while a cycle runs is kept and goes out in the next one. Two machines pushing at once:
the loser fetches and merges again (up to 3 times, then waits for the next tick).

## Limits and safety

- Your memory leaves the machine: it goes to the repository you named. Use a private one.
- It needs `git` and network access to the remote. Offline, nothing changes locally.
- **Deletion guard**: a cycle that would remove more than 25 % of the remote items or more than 3 pages is not
  pushed. You get one note in the next idle session and `/memory-sync status` says so; incoming changes are still
  applied. Check the wiki, then run `/memory-sync force` if the deletions are intended.
- **Secrets**: every outgoing file and the incoming `orders.json` go through the redact patterns. A file with a hit is
  skipped (logged), never pushed or applied. With `modules.redact` off the scan cannot be trusted, so the machine
  only **pulls** (nothing is pushed); `/memory-sync status` shows `push disabled: redact module off`.
- **Copies**: before sync overwrites or deletes a local page (or `orders.json`) with an incoming version, the old file
  is kept in `<wiki>/.history/`. Symlinks in the wiki are never read or pushed.
- **Incoming files**: only the synced names; plain files only (no symlinks or submodules); 64 KB per page and 2 MB per month log; 2000
  files at most. A name that differs only in case from a local page merges into the local name.

## Failures

- **Offline or timeout**: nothing changes locally; retries back off ×2 up to 4 h. `/memory-sync now` retries at once.
- **Auth failure** (publickey, "Authentication failed", "could not read Username", 403): sync stops, you get one
  note in the next idle session, and it retries only on startup, after a config change, or with `/memory-sync now`.
- **Broken clone**: the apex clone (`<state>/apex/memory-sync/repo.git`) is deleted and cloned again; state is kept.
- **Invalid remote `orders.json`**: orders are skipped for that cycle, with a warning.

## First sync with an existing repository

Enable it on the server first (its pages go to `wiki/`), then on the PC (union, no deletions), then run one
consolidation pass (`/learn-consolidate`) on **one** machine only. Do not run consolidation on two machines that
share a repo.
