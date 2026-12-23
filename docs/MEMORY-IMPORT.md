# Memory from other systems (2.4.16)

Everything here is opt-in, global or personal config only (the whole `memory` block is in `SENSITIVE_CONFIG_PATHS`:
a repository can never point apex at a file or change where memory lives). A 2.4.15 setup behaves the same.

## Import Claude Code memories

`/apex-memory-import claude [--project <dir>] [--dry-run]`, and `/apex-memory-import claude --undo` for the last run.
Optional background import: `memory.import.claude.enabled: true` (first run 20 s after load, then every
`memory.import.claude.intervalMinutes`, default 60; never on the startup path; one owner per process).

- Source: `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<slug>/memory/*.md`. apex only reads there, it never writes.
- `MEMORY.md` is an index and is not imported. Symlinks, binary files and files over 64 KB are skipped; at most 300 files per project.
- Frontmatter `name`, `description`, `metadata.type` (or `type`). Unknown or missing type is treated as `reference`.
- Mapping: `user` → entity `User` (facts); `feedback` → entity `User` (prefers; the Why / How to apply text stays in the bullet);
  `project` → the project's entity (facts); `reference` → an entity named after the memory. `[[name]]` links become `related: [[name]]` bullets in `links`.
- Project: the folder name is the path with every non-alphanumeric character turned into `-`, so it is ambiguous. apex walks the real
  directories to resolve it. With several matches or none, the memory is imported without a project (project memories go to entity
  `Claude-imports`) and the report says so. `--project <dir>` skips the guessing.
- Every bullet ends with `⟨src:claude:<slug>/<file>⟩`. Recall shows it as `src:import (unverified)`.
- Untrusted text: same scanner as learning proposals. A secret (detected by the redaction engine, or a `[SECRET:` marker) skips the
  file; text that looks like an instruction to the agent, invisible Unicode or `curl | sh` skips it too. External URLs are masked
  to `‹host›`. Bullets are cut at 600 characters. Reports name files and reasons, never content.
- Incremental: a ledger in `<wiki>/.import/claude.json` keeps mtime, size, hash and the bullets written per file. An edited source
  marks its earlier bullets `⟨sup:claude-update⟩` (superseded: recall hides them, they stay on disk) and writes the new ones. If you edited
  the earlier bullet by hand, it is left alone and the new one is added beside it. A deleted source is reported once; the wiki keeps it.
- Undo: removes the bullets of the last real run and clears the marks it made (pages keep a `.history/` copy).

With the background import on, an undone import comes back on the next run: turn it off to keep it out (the command says so).

Limits: one undo level; the `feedback` text is not split into a separate "order" (it is a preference bullet, not a standing order);
only top-level `*.md` files of a memory folder are read.

## `memory.sources`

```jsonc
"memory": { "sources": [
  { "path": "~/notes/runbooks", "glob": "**/*.md", "mode": "index" },
  { "path": "~/notes/people.md", "mode": "ingest", "project": "Acme" }
] }
```

- `mode: "index"` (default): recall (and `apex_memory_search`) read the files **in place**; nothing is copied into the wiki. `.md`, `.markdown`
  and `.txt` only; at most 200 files per source, 128 KB per file, 4 MB in total, 60 entries per file, depth 6; binary files and hidden
  folders skipped; a symlink whose target is outside the folder is refused (and noted). Files are split by heading and paragraph, parsed once
  per mtime+size and refreshed in the background (at most every 30 s); the turn only reads the last result, so the first turn after a restart
  may not see them yet. A passage with a secret, invisible Unicode or instruction-like text is left out; URLs are masked. Recalled lines show
  `src:import (unverified)` and the file: `(file:/abs/path.md)`. They are never sent to the embedding index.
- `mode: "ingest"`: new or changed files go to the librarian as a learning pass (two files per tick, a tick every 30 min, first one 90 s after
  load), through the normal proposal path: scanner, `advisor.learn.autoApply` level, approval, rollback. The text reaches the librarian marked
  `[tool]`, so it never counts as your own words. A file longer than one piece (4,500 characters) goes in several, one per tick. Ledger: `<wiki>/.import/sources.json` (mtime + hash + how far it got). A file with a secret is skipped.
- `project`: a label kept in the config; it does not yet restrict recall to that project's sessions. `watch`: accepted, no effect (files are
  re-checked on the refresh interval).
- Global or personal config only: a repository can never point apex at a path.

## Daily pass (`advisor.learn.daily`)

Opt-in (`advisor.learn.daily.enabled`, default `false`; the `advisor` block is global/personal config only). Once a local day, from
`hour` (default 3), the librarian reviews sessions it has not processed: restarts, sessions that never went idle. It looks across projects
(every root in apex's registry), skips apex's own helper sessions and sessions apex does not watch, skips sessions with too little work (the
same `minUserTurns` / `minToolCalls` as the idle review) and sends at most `maxSessions` (default 8) and `maxChars` (default 60000) of
transcript per run. The passes go through the same path as the idle review: scanner, redaction, autonomy level (`autoApply`), approval and
`/learn-rollback`; the librarian session is archived like the other helper sessions. One run at a time across OpenCode processes: a lock in
`<state>/apex/learn/daily.json` that expires after 30 min. After the machine was off it catches up with one run, not one per missed day. If the librarian is busy or not available before anything was sent, the day is not spent and a later tick tries again. When
OpenCode's `home_memory` is on it does nothing (apex does not run a second writer). Each pass carries one line of related past sessions
(titles only; by content when `sqlite_fts` is on, see `advisor.related.content`).

## `memory.store: "opencode"` and OpenCode's `home_memory`

Default `apex` (today's store). With `opencode`, apex keeps its memory in the layout OpenCode's `home_memory` feature prepares (read from
OpenCode 2.6.6, `packages/core/src/plugin/home-memory.ts`): `<XDG_DATA_HOME>/opencode/files/` with `memory/`, `memory/projects/<name>/`, `docs/`,
`scripts/`, and skills in `<config>/skills/<name>/SKILL.md`. OpenCode puts no fixed format inside `memory/`, so apex's wiki lives inside it:
`memory/entities/<Name>.md`, `memory/log/YYYY-MM.md`, `memory/orders.json` (`advisor.learn.wiki.dir` is overridden by the store). Turn apex off
and `home_memory` on (or the reverse) and both see the same files. `memory/projects/` is OpenCode's own convention and is not used by apex.

- `/apex-memory-store migrate opencode|apex [--dry-run]` copies; `/apex-memory-store undo` removes the files the last migration created when
  nobody edited them since. The original is never moved or deleted; a different file already at the destination is kept and the source is
  copied beside it as `<name>.from-apex.md` / `.from-opencode.md`. Learned skills (`learned-*`) are copied to/from the skills folder; a different
  skill with the same id is left alone.
- Learned skills in this mode are written to `<config>/skills/<id>/SKILL.md` (where `home_memory` writes its own), with `apex: learned` in the
  frontmatter; apex does not load a learned skill from its own store when one with the same id is already there. Rollback still works (the
  ledger records the path).
- Memory sync also syncs `docs/` (text and Markdown, 256 KB, 4 levels; both sides changed: the local file stays and the other version is kept
  beside it as `docs/<name>.conflict-<hash>.md`) and **never `scripts/`**. Machines without this mode ignore `docs/` in the repo.
- With this store **and** OpenCode's `home_memory` on (both write in the same folder), apex runs none of its automatic writers: idle review, daily pass, consolidation, nightly, source
  ingest and the background Claude import (a person-run command still works). Reads (recall, search) and the agent's own `apex_memory_save` stay.
  The flag is read like OpenCode reads it (`OPENCODE_FLAGS`, then the config); a build that turns it on by default cannot be told apart from off.
