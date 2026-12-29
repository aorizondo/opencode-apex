# Memory from other systems

apex keeps a wiki of what it learns about you and your projects. This page covers how to bring in memories you already have:
Claude Code's memory files, your own notes, and OpenCode's `home_memory` layout. It also covers the daily review pass.

## Turn it on or off

| What | Default | Key |
| --- | --- | --- |
| Background import of Claude Code memories | off | `memory.import.claude.enabled` |
| The `/apex-memory-import` command | always available | none |
| Your own notes as memory | off (empty list) | `memory.sources` |
| Store in OpenCode's `home_memory` layout | `opencode` for a new install, `apex` once apex has memory or a value is written | `memory.store` |
| Daily review pass | on | `advisor.learn.daily.enabled` |

The whole `memory` block and the `advisor` block are sensitive: they count only from your global or personal config, never from
a repository, so a repository cannot point apex at a file or change where memory lives ([CONFIG.md](CONFIG.md)).

The background import does nothing when `~/.claude/projects` does not exist. The example below turns it on.

## Example

```jsonc
{
  "memory": {
    "import": { "claude": { "enabled": true, "intervalMinutes": 60 } },
    "sources": [
      { "path": "~/notes/runbooks", "glob": "**/*.md", "mode": "index" },
      { "path": "~/notes/people.md", "mode": "ingest", "project": "Acme" }
    ]
  }
}
```

One-off import from a chat:

```text
/apex-memory-import claude --dry-run
/apex-memory-import claude
/apex-memory-import claude --undo
```

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `memory.import.claude.enabled` | `false` | background import of Claude Code memories |
| `memory.import.claude.intervalMinutes` | `60` | minutes between imports (at least 5) |
| `memory.sources` | `[]` | list of `{ path, glob?, mode, project? }` |
| `memory.store` | `"apex"` | `"apex"` or `"opencode"` |
| `advisor.learn.daily.enabled` | `true` | daily review pass |
| `advisor.learn.daily.hour` | `3` | local hour the day's run may start |
| `advisor.learn.daily.maxSessions` | `8` | sessions per run |
| `advisor.learn.daily.maxChars` | `60000` | transcript characters per run |

All settings: [CONFIG.md](CONFIG.md#all-settings).

## Import Claude Code memories

`/apex-memory-import claude [--project <dir>] [--dry-run]`. `--undo` reverts the last run. The background import runs 20 s after
load, then every `intervalMinutes`. It is never on the startup path, and one process owns it.

- Source: `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<slug>/memory/*.md`. apex only reads there, it never writes.
- `MEMORY.md` is an index and is not imported. Symlinks, binary files and files over 64 KB are skipped. At most 300 files per
  project, top-level files only.
- Frontmatter used: `name`, `description`, `metadata.type` (or `type`). An unknown or missing type is treated as `reference`.
- Mapping: `user` becomes facts of entity `User`. `feedback` becomes "prefers" bullets of `User` (the Why / How to apply text stays
  in the bullet). `project` becomes facts of the project's entity. `reference` becomes an entity named after the memory.
  `[[name]]` links become `related: [[name]]` bullets.
- Project: the folder name is the path with every non-alphanumeric character turned into `-`, so it is ambiguous. apex walks the real
  directories to resolve it. With several matches or none, the memory is imported without a project (entity `Claude-imports`) and
  the report says so. `--project <dir>` skips the guessing.
- Every bullet ends with `⟨src:claude:<slug>/<file>⟩`. Recall shows it as `src:import (unverified)`.
- Untrusted text goes through the same scanner as learning proposals. A secret (found by the redaction engine, or a `[SECRET:`
  marker), text that looks like an instruction to the agent, invisible Unicode or `curl | sh` skips the file. External URLs are
  masked to `‹host›`. Bullets are cut at 600 characters. Reports name files and reasons, never content.
- Incremental: a ledger in `<wiki>/.import/claude.json` keeps mtime, size, hash and the bullets written per file. An edited source
  marks its earlier bullets `⟨sup:claude-update⟩` (recall hides them, they stay on disk) and writes new ones. If you edited the
  earlier bullet by hand, it is left alone and the new one is added beside it. A deleted source is reported once; the wiki keeps it.
- Undo removes the bullets of the last real run and clears its marks (pages keep a `.history/` copy). One undo level only.
  With the background import on, an undone import comes back on the next run: turn it off to keep it out.

## Your own notes: `memory.sources`

Each entry has a `path` (folder or file; `~` works), an optional `glob`, a `mode` and an optional `project` label.

- `mode: "index"` (default): recall and `apex_memory_search` read the files in place. Nothing is copied into the wiki.
  - Only `.md`, `.markdown` and `.txt`. At most 200 files per source, 128 KB per file, 4 MB in total, 60 entries per file, depth 6.
    `node_modules`, `.git`, hidden folders and binary files are skipped. A symlink whose target is outside the folder is refused.
  - Files are split by heading and paragraph, parsed once per mtime and size, and refreshed in the background (at most every 30 s).
    The first turn after a restart may not see them yet.
  - A passage with a secret, invisible Unicode or instruction-like text is left out. URLs are masked. Recalled lines show
    `src:import (unverified)` and `(file:/abs/path.md)`. They are never sent to the embedding index.
- `mode: "ingest"`: new or changed files go to the librarian as a learning pass, through the normal proposal path (scanner,
  `advisor.learn.autoApply` level, approval, rollback). Two files per tick, one tick every 30 min, the first 90 s after load. The
  text reaches the librarian marked `[tool]`, so it never counts as your own words. A file longer than 4,500 characters goes in
  several pieces, one per tick. A file with a secret is skipped. Ledger: `<wiki>/.import/sources.json`.
- `project` is only a label for now: it does not restrict recall to that project's sessions. `watch` is accepted and has no effect.

## Daily review pass

Once a local day, from `advisor.learn.daily.hour`, the librarian reviews sessions it has not processed (after restarts, or sessions
that never went idle), across projects. It skips apex's own helper sessions and sessions apex does not watch. It skips sessions with
too little work (the `minUserTurns` and `minToolCalls` of the idle review) and sends at most `maxSessions` and `maxChars` of
transcript per run. Results go through the usual path: scanner, redaction, `autoApply` level, approval and `/learn-rollback`.
One run at a time across OpenCode processes (a lock in `<state>/apex/learn/daily.json`, expires after 30 min). After the machine was
off it catches up with one run. If the librarian is busy, the day is not spent and a later tick tries again. It uses model quota.

## `memory.store: "opencode"`

With `opencode`, apex keeps its memory in the layout OpenCode's `home_memory` feature prepares (`<XDG_DATA_HOME>/opencode/files/`
with `memory/`, `docs/`, `scripts/`; skills in `<config>/skills/<name>/SKILL.md`). apex's wiki lives inside `memory/`:
`entities/<Name>.md`, `log/YYYY-MM.md`, `orders.json`. `advisor.learn.wiki.dir` is overridden. Turn apex off and `home_memory` on (or
the reverse) and both see the same files. apex does not use `memory/projects/`.

- Learned skills in this mode are written to `<config>/skills/<id>/SKILL.md` with `apex: learned` in the frontmatter. apex does
  not load a learned skill from its own store when one with the same id is already there. Rollback still works.
- [Memory sync](MEMORY-SYNC.md) also syncs `docs/` in this mode and never `scripts/`.
- Setting the key does not move anything: use the command below. The first value of a new install is decided in one place
  (`resolveMemoryStore`, `core/memory-home.ts`): the place of the last move, else the value you wrote, else the default. The default
  is `apex` in every 2.4.x; the plan is that 2.5.0 makes `opencode` the default **only for a new install** (nothing written and no
  memory in apex's folder). Memory already in apex stays where it is until you decide to move it.

## Move the memory between apex and OpenCode

`/apex-memory-store` moves the memory in both directions, any number of times. What you did last is what counts: nothing you wrote is
lost and nothing you deleted or corrected comes back. When apex cannot tell, it does not switch and says why.

| Command | What it does |
| --- | --- |
| `/apex-memory-store` or `status` | Where the memory is and why, how much is in each folder, what a move would copy, merge or keep apart, the last move, an interrupted move, and a config that disagrees. |
| `move opencode` / `move apex` | Moves the memory there. Add `--dry-run` to see the plan and write nothing. |
| `back` | Moves it to the other store. |
| `undo` | Undoes the last move: the memory goes back (what was written meanwhile comes with it) and the copies that move made are removed from the other folder if nobody edited them. |
| `migrate opencode\|apex` | The 2.4.41 copy-only command (no switch). It only works before the first move. |

What moves: entities, log, standing orders (global, project and session), the marks inside them (`⟨src:…⟩`, `⟨sup:…⟩`,
`Superseded:`), `.history/` copies, the import ledgers (`.import/`), and the learned skills. What does not: OpenCode's own files in
`memory/` (`projects/`, notes you wrote there), `docs/` and `scripts/`.

How a move is made, so you can trust it:

1. **Copy.** Every file is written to a temporary name and renamed, with its modification time (recall dates depend on it). Nothing is
   deleted and nothing at the source is changed.
2. **A destination that already has files.** It depends on where they come from:
   - *The folder memory left in an earlier move* (`back`, `undo`, or moving again). Apex keeps a record of what it held, so it knows what is
     simply old: the live file replaces it, and what you deleted, revoked or corrected meanwhile stays so. If somebody edited that
     folder since, what was added there is added to the live version. Every page replaced or deleted is kept in
     `.history/<name>.<hash>.premove`. Copies made by `migrate` that nobody edited count as old too.
   - *Files apex knows nothing about* (a first move). Nothing says which is newer, so both stay: entity pages (line by line, in their
     section) and log months (entry by entry: date, title and text) are merged and orders are joined by id.
   - *What cannot be joined* (two versions of a skill, of the index or of the same order, a page deleted on one side and edited on the
     other): one version is used, the live one if apex knows the other is a backup and the destination's if not, and the other goes to `.conflicts/`
     of the destination, outside `entities/` so it is neither recalled nor synced. `status` and the move report list them.
3. **Check.** With the writers' lock held, what changed since the first copy is copied again, then every file is read back and compared
   (count and sha256). If anything fails, nothing is switched and the memory stays where it was. If the lock is lost meanwhile (a very
   slow disk, a suspended computer), everything is checked again, up to three times, and then the move stops without switching.
4. **Switch.** Only then `<state>/apex/memory-store.json` says where the memory is. The old folder stays as a backup with a
   `.moved-to.txt` note. One exception: OpenCode loads every skill in its skills folder, so when the memory leaves it the learned skills
   that arrived equal are removed from there (they would be active twice). One you had put there yourself, or that differs, stays, and
   the report names it.
5. **Cut in the middle?** Run the same command again: it goes on from the memory as it is now, not from the half-made copy. Nothing
   is duplicated and no merge is repeated.

Two things stop a move before anything is written:

- **Symbolic links** in the memory or among the learned skills. Apex does not follow them (sync does not either) and would not leave them out in
  silence: replace the link with a copy of the file, or remove it.
- **The record of the old folder is missing** (`<state>/apex/memory-move-base-<n>.json`; also after a move made with a preview of
  2.4.42) and something differs. Move the file it names, or the whole old folder, aside and run the command again.

That record holds the text of the pages, log and orders of the backup, and while a move is unfinished
`<state>/apex/memory-move.files.jsonl` holds what it replaced. Both stay on this computer, like the memory.

After the switch the old folder takes no writes. A session that started before the move keeps working: its writes (memory tools, the
learn passes, learned skills, standing orders, imports, sync) go to the folder the memory is in now, recall and the librarian read it, and
apex steps back or not for OpenCode's `home_memory` according to where the memory is. A write straight into the
old folder by code that takes its lock is refused with a clear error. A plugin older than 2.4.42 knows nothing of the pointer and would
keep writing in the old folder: update every OpenCode first, and reload the other windows (`opencode reload`) after a move.

While a move runs, memory sync waits (it holds the same lease) and a second move waits or says it cannot. [Memory sync](MEMORY-SYNC.md#moving-the-memory-and-two-machines)
explains two machines.

If the config says one store and the memory is in the other (after a move), apex uses where the memory is and says so once in the log and
in `status`; set `memory.store` to match or remove it. Learned-skill rollback, `/learn-rollback`, `/learn-pin` and `/learn-promote` follow the moved folder.

`memory.import.claude` is off by default (it was on in 2.5.0-beta.1 to beta.5; a value you wrote keeps its meaning). Set `memory.import.claude.enabled: true` to turn the background import on. It works with both stores: its ledger moves with the memory, so a second import
after a move adds nothing twice.

## Limits

- Imports are one way: apex reads Claude Code's files and your notes, and never writes into them.
- Imported text is shown as unverified in recall.
- The `feedback` text of Claude Code memories is a preference bullet, not a standing order.
- With `memory.store: "opencode"` **and** OpenCode's `home_memory` on (both write in one folder), apex steps back: it runs none of its
  automatic writers (idle review, daily pass, consolidation, nightly pass, source ingest, background Claude import) and injects no recall
  (one writer, one injection: OpenCode's). A command you run yourself still works. Search and the agent's own `apex_memory_save` stay.
  `hostFlags` proposes `home_memory` off, because apex does that job (also in OpenCode's folder); a value you wrote is never changed. The flag is read the way OpenCode reads
  it (`OPENCODE_FLAGS`, then the config); a build that turns it on by default cannot be told apart from off.
- Ingest and the daily pass spend model quota (the librarian). Index mode and the Claude import use no model.
