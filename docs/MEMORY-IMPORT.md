# Memory from other systems

apex keeps a wiki of what it learns about you and your projects. This page covers how to bring in memories you already have:
Claude Code's memory files, your own notes, and OpenCode's `home_memory` layout. It also covers the daily review pass.

## Turn it on or off

| What | Default | Key |
| --- | --- | --- |
| Background import of Claude Code memories | off | `memory.import.claude.enabled` |
| The `/apex-memory-import` command | always available | none |
| Your own notes as memory | off (empty list) | `memory.sources` |
| Store in OpenCode's `home_memory` layout | `apex` | `memory.store` |
| Daily review pass | off | `advisor.learn.daily.enabled` |

The whole `memory` block and the `advisor` block are sensitive: they count only from your global or personal config, never from
a repository, so a repository cannot point apex at a file or change where memory lives ([CONFIG.md](CONFIG.md)).

Both background jobs are off until you turn them on (keys above). The background import does nothing when `~/.claude/projects`
does not exist.

## Example

```jsonc
{
  "memory": {
    "import": { "claude": { "enabled": true, "intervalMinutes": 60 } },
    "sources": [
      { "path": "~/notes/runbooks", "glob": "**/*.md", "mode": "index" },
      { "path": "~/notes/people.md", "mode": "ingest", "project": "Acme" }
    ]
  },
  "advisor": { "learn": { "daily": { "enabled": true } } }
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
| `advisor.learn.daily.enabled` | `false` | daily review pass |
| `advisor.learn.daily.hour` | `3` | local hour the day's run may start |
| `advisor.learn.daily.maxSessions` | `8` | sessions per run |
| `advisor.learn.daily.maxChars` | `60000` | transcript characters per run |

All settings: [CONFIG.md](CONFIG.md#all-settings).

## Import Claude Code memories

`/apex-memory-import claude [--project <dir>] [--dry-run]`. `--undo` reverts the last run. With `memory.import.claude.enabled` on, the background import runs 20 s after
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

With `advisor.learn.daily.enabled` on, once a local day, from `advisor.learn.daily.hour`, the librarian reviews sessions it has not processed (after restarts, or sessions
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

- `/apex-memory-store migrate opencode|apex [--dry-run]` copies. `/apex-memory-store undo` removes the files the last migration
  created, if nobody edited them since. The original is never moved or deleted. A different file already at the destination is
  kept, and the source is copied beside it as `<name>.from-apex.md` or `.from-opencode.md`. Learned skills (`learned-*`) are copied
  too; a different skill with the same id is left alone.
- Learned skills in this mode are written to `<config>/skills/<id>/SKILL.md` with `apex: learned` in the frontmatter. apex does
  not load a learned skill from its own store when one with the same id is already there. Rollback still works.
- [Memory sync](MEMORY-SYNC.md) also syncs `docs/` in this mode and never `scripts/`.

## Limits

- Imports are one way: apex reads Claude Code's files and your notes, and never writes into them.
- Imported text is shown as unverified in recall.
- The `feedback` text of Claude Code memories is a preference bullet, not a standing order.
- With `memory.store: "opencode"` **and** OpenCode's `home_memory` on (both write in one folder), apex runs none of its automatic
  writers: idle review, daily pass, consolidation, nightly pass, source ingest and background Claude import. A command you run
  yourself still works. Reads (recall, search) and the agent's own `apex_memory_save` stay. The flag is read the way OpenCode reads
  it (`OPENCODE_FLAGS`, then the config); a build that turns it on by default cannot be told apart from off.
- Ingest and the daily pass spend model quota (the librarian). Index mode and the Claude import use no model.
