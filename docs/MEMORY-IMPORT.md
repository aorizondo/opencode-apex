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

Limits: one undo level; the `feedback` text is not split into a separate "order" (it is a preference bullet, not a standing order);
only top-level `*.md` files of a memory folder are read.
