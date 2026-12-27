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
- **Secrets**: every outgoing file and the incoming `orders.json` are read whole by the redact patterns. In a log month or an entity
  page only the entry (log) or the line (page) with the hit stays out of what is pushed: the rest of the file syncs, the local file is
  never changed, and you get one notice in the next idle session with the file and the line (never the value). When the secret
  cannot be told apart from the rest, and in documents and orders, the whole file is held back (not pushed, not updated) and you get a notice too.
- **Private keys**: a page with a private key, or anything that looks like part of one (a `BEGIN` or `END` line without the other, two
  lines of an encoded body), is held back whole. A log month is held back too, unless each key starts and ends inside one entry:
  then only that entry stays. In doubt nothing is sent, so a page that quotes such a line without a key is also held.
- **A secret that was already synced** (new patterns can flag an old line): nothing is deleted. It stays in the repository and on your
  other machines, and you get a notice. Change the secret; removing the line removes it everywhere except from the git history.
- With `modules.redact` off the scan cannot be trusted, so the machine only **pulls** (nothing is pushed); `/memory-sync status`
  shows `push disabled: redact module off`.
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

## Moving the memory and two machines

The repository has the same layout whatever store a machine uses (`entities/`, `log/`, `orders.json`), so a machine can move its
memory between apex's folder and OpenCode's ([MEMORY-IMPORT.md](MEMORY-IMPORT.md#move-the-memory-between-apex-and-opencode))
without the other machine noticing. Only `docs/` depends on the store: it is synced when the memory is in OpenCode's folder and not
otherwise. A move never changes the sync state: the files are copied byte for byte, so the next cycle sees the same memory.

| Case | What happens |
| --- | --- |
| One machine moved, the other not | Both sync as before. The moved one also syncs `docs/`; the other ignores `docs/` and leaves it in the repository when it pushes. |
| Both moved | Same. The one that moves later receives the `docs/` it never had (it counts as new, not as deleted). |
| Both move at the same time | Each move is local and independent; they converge by the normal merge. Nothing is shared during the move. |
| Back to apex's folder | `docs/` stops being synced from that machine: the repository keeps its copy, the local `docs/` stays where it is. Moving to OpenCode's folder again reconciles: if both changed a document the local one stays and the other is kept beside it as `<name>.conflict-<hash>.md`. |
| A sync cycle meanwhile | The move holds the sync lease. A cycle during it is skipped with `a memory move is running`, with no backoff, and runs after. A move that died does not stop the sync. |
| A process started before the move | Its cycle follows the memory to the folder it is in now (one warning in the log) and never reads the old folder, so the backup is not mistaken for deletions. `docs/` start or stop being synced with the move, too. |
| Conflict copies of a move | They live in `.conflicts/`, which is never read or pushed. |
| A plugin older than 2.4.42 on the same machine | Not detectable: it syncs the old folder. The deletion guard limits the damage. Update all windows before moving. |

`/memory-sync status` shows which folder this machine syncs and whether `docs/` goes along. `scripts/` is never synced.

## First sync with an existing repository

Enable it on the server first (its pages go to `wiki/`), then on the PC (union, no deletions), then run one
consolidation pass (`/learn-consolidate`) on **one** machine only. Do not run consolidation on two machines that
share a repo.
