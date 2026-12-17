# Memory sync

Keeps the apex wiki (the agent's memory) in a git repo you choose, so several machines (a PC and a server) share one
memory. Git only moves the data; apex merges each file itself. Off by default. Design and decisions:
[design/MEMORY-SYNC.md](design/MEMORY-SYNC.md).

## Turn it on

```jsonc
// <config>/opencode/opencode-apex.jsonc (global file: these keys are sensitive, see CONFIG.md)
{
  "modules": { "memorySync": true },
  "memorySync": {
    "repo": "git@github.com:you/apex-memory.git",
    "machine": "pc"            // optional; default is the hostname (set it in Docker)
  }
}
```

| Key | Default | Notes |
| --- | --- | --- |
| `memorySync.repo` | required | `git@host:path`, `ssh://…`, `https://…` without user or token, or `file://…`. A URL with credentials is refused. |
| `memorySync.branch` | `"main"` | |
| `memorySync.dir` | `"wiki"` | Folder of the repo that holds the wiki. Relative, no `..`. Everything outside it is never read or written. |
| `memorySync.intervalMinutes` | `15` | Minimum 5. |
| `memorySync.machine` | hostname | Name in commits (`apex-sync <apex@machine>`). |

`modules.memorySync` and `memorySync` are **sensitive keys**: they count only from the global config, never from a
project file (the repo decides where your memory leaves the machine, and synced orders become standing
instructions on every machine).

Authentication is the machine's own git setup (ssh keys, a credential helper). Nothing secret goes in the config.
Git runs without prompts: an ssh key needs no passphrase prompt (use an agent), and a host must already be in
`known_hosts`.

## What is synced

- `<dir>/entities/*.md` (names starting with `_` or `.` are skipped)
- `<dir>/log/YYYY-MM.md`
- `<dir>/orders.json`, **global orders only**. Session and project orders stay on the machine that made them.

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

## Safety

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

## First sync with an existing repo

Enable it on the server first (its pages go to `wiki/`), then on the PC (union, no deletions), then run one
consolidation pass (`/learn-consolidate`) on **one** machine only. Do not run consolidation on two machines that
share a repo.
