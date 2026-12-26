> Internal design notes, not user documentation. Built: `modules.memorySync` ships, off by default. For users: [MEMORY-SYNC.md](../MEMORY-SYNC.md).

# Memory sync (design, 2.3)

Opt-in module that keeps the wiki (apex memory) in sync with a git repo the person chooses, so several machines
(a PC and a server) share one memory. Git only moves data; apex merges each file type itself (3-way, set
semantics). Decided 2026-12-17 after an oracle review of the first draft (5 blockers, all addressed below).

## Options

| Key | Default | Notes |
| --- | --- | --- |
| `modules.memorySync` | `false` | opt-in; sensitive (trusted sources only) |
| `memorySync.repo` | — (required) | `git@…`, `ssh://…`, `https://…` without user or token, `file://…` (tests). A URL with credentials is refused. Sensitive. |
| `memorySync.branch` | `"main"` | |
| `memorySync.dir` | `"wiki"` | subdirectory of the repo; no `..`, not absolute |
| `memorySync.intervalMinutes` | `15` | minimum 5 |
| `memorySync.machine` | `os.hostname()` | set it in Docker (hostname changes on recreate) |

Auth is the machine's own git credentials (ssh keys, gh credential helper). Nothing secret in config.
`modules.memorySync` and `memorySync` go in `SENSITIVE_CONFIG_PATHS` (core/config.ts): `repo` decides where
memory leaves the machine, and synced orders become standing instructions everywhere.

## Synced files

`<dir>/entities/*.md` (skip names starting with `_` or `.`), `<dir>/log/YYYY-MM.md`, and `<dir>/orders.json`
(global-scope orders only). Nothing else in the repo is read or written. Never synced: `.history/`, `learn/`,
locks, tmp files, grants, cred stores, session/project orders.

## Triggers

Startup; every `intervalMinutes`; 2 minutes after the last wiki write (newest mtime, 1-minute tick); the command
`/memory-sync now|status|force`. Backoff on failure (below).

## Cycle

0. Skip if a consolidation pass is active, or the lease `<state>/apex/memory-sync/sync.lease` is held (pid +
   timestamp, stale after 10 min, never waits). No network call ever runs inside `withFileLock`.
1. `git fetch` into the bare clone `<state>/apex/memory-sync/repo.git` (clone on first run).
2. Snapshot L of the synced files under the wiki lock (milliseconds).
3. B = tree of `state.lastSyncedCommit` at `<dir>`; R = `origin/<branch>:<dir>` (`ls-tree -r` + `cat-file --batch`).
   If lastSyncedCommit is missing or not an ancestor of origin (force push): B = empty (union, no deletions).
4. M = merge(B, L, R); then the deletion guard and the outgoing secret scan.
5. If M ≠ R: build a commit with a temporary `GIT_INDEX_FILE` (`read-tree origin`, `hash-object -w`,
   `update-index --index-info`, `write-tree`, `commit-tree -p origin`, no parent on an empty branch). Author
   `apex-sync <apex@<machine>>`, message `sync: <machine> +<added> -<removed>`. Push `<sha>:refs/heads/<branch>`
   without force. Rejected → back to 1, at most 3 times.
6. Apply under the wiki lock: for each file with M ≠ L, re-read Lnow; if Lnow ≠ L write merge(L, Lnow, M) instead
   (writes made during the network phase survive). `writeAtomic`; orders through `withFileLock(ordersFile)`. Delete a
   file only if Lnow == L.
7. Save state (`lastSyncedCommit`, `lastOkAt`, failures 0) in `<state>/apex/memory-sync/state.json`. A crash
   between 5 and 7 is safe: the next cycle re-merges against the old base and the merge is idempotent.

Git runs through async `spawn` (pattern of core/daemon-client.ts), never `execSync`. Env:
`GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=15"`, 60 s timeout per command,
`-c core.hooksPath=/dev/null`.

## Merge rules

- Entity page: split by `## ` section. Every non-empty, non-heading line is an item; identity = trimmed line without
  the ` ⟨src:…⟩` tag. Result = (L∩R) ∪ (L−B) ∪ (R−B); local order kept, remote additions after the section's last
  local item. Tag conflict on a shared item: the side that changed it since base wins, else user > approved > agent >
  tool > none. Title and preamble: single value (L == B → R, else L).
- Pages: deleted on one side and unchanged on the other → delete; deleted vs edited → keep the edited one. Over the
  25-line cap → written as is (consolidation picks it up).
- Log month file: entry = block from its `## ` header to the next; identity = the whole block. Same 3-way formula
  (a plain union would bring back rolled-back entries), then stable sort by the header timestamp.
- Orders: by id, same formula, global scope only. Session/project orders stay local and are never pushed.
- Deletion guard: do not push when the cycle removes > 25 % of the items or > 3 pages compared with R; status says
  `/memory-sync force`. An empty or unreadable local file never counts as "delete everything".
- Pure, deterministic: merge(M, M, M) = M; swapping L and R gives the same set.

## Required changes outside the module

- One `withWikiLock(dir)` (short, in-process + cross-process) around `upsertEntity`, `appendLog`, `rewritePage`,
  the rollbacks (core/learn-store.ts undo paths) and the sync apply step.
- Librarian `rewrite` (learn.ts): refuse when the page mtime is newer than the pass start ("page changed during this pass; skip it", no retry).
  Sync is deferred while a pass is active.
- `undoEntityWrite`: when sync touched the page after the backup (mtime newer than the backup), fall back to
  `undoBullet` instead of restoring the whole page.

## Incoming safety

Only the synced set; names through `sanitizeName`; plain files only (no symlinks/submodules); per-file cap 64 KB (2 MB for a month log, which holds the whole month);
file-count cap 2000. Run the secret scanner (redact patterns) on incoming orders and on everything outgoing; a file
with a hit is skipped and a warning logged.

## Failures

Offline/timeout: local unchanged, backoff ×2 up to 4 h. Auth failure (publickey, "Authentication failed", "could
not read Username", 403): mark auth-failed, one toast, retry only on startup, config change or `/memory-sync now`.
Rejected push: 3 retries then next tick. Invalid remote orders.json: skip orders this cycle, warn. Broken clone:
delete and reclone, keep state. Case-only name clash: merge into the existing local name, warn. Run consolidation
on one machine only when two machines share a repo (document it).

## First sync (your-user/apex-memory)

The person keeps the existing private repo. The module ignores everything outside `wiki/` (the old snapshot under
`state/` stays untouched). Enable on the server first (its pages go to `wiki/`), then on the PC (union, no
deletions), then one consolidation pass on one machine.

## Hindsight migration (not part of the module)

Runs once, on the server (close to Hindsight), by its agent through the Hindsight MCP and the memory tools, after
sync is live: the 4 directives into `User.md` (prefers/avoid), ~15 high-value mental models condensed into entity
pages, one `links` bullet per project entity pointing to the Hindsight model id, one log entry
`Source: tool · import-hindsight`. Raw facts and documents stay in Hindsight (still running, read through MCP).
