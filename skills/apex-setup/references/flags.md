# OpenCode experimental flags and apex

A flag is turned on with `experimental.<flag>: true` in an `opencode.json` or with `OPENCODE_FLAGS=<flag>` in the server's environment (`-flag` turns one off). A plugin cannot change them: OpenCode's flag service is read-only for plugins and its HTTP route is `GET` only (OpenCode v2.6.6). Writing `experimental` in `opencode.json` is a config write: rule zero, and the reload that follows. `OPENCODE_FLAGS` needs the server restarted.

| Flag | With apex |
| --- | --- |
| `sqlite_fts` | recommended: `advisor.related.content` finds related past sessions by content |
| `subagent_join` | recommended with the swarm: `plan` marks a step delivered when the child's report arrives, not when its run ends |
| `model_speeds`, `model_promotions` | optional: swarm models accept `@speed`, and `apex_swarm_models status` shows promotions |
| `mcp_apps` | optional: shows the apex plan and workbench views as MCP Apps on Desktop and Android |
| `project_overlay` | optional: OpenCode loads `<global dir>/project/<id>/` too. apex reads its personal file there either way |
| `home_memory` | not needed: apex keeps the memory in either store. If it is on with `memory.store: "opencode"`, apex steps back (no automatic writing, no recall) |
| `idle_compaction` | not together with `modules.idleCompact`: apex then prepares nothing |
| `env_secrets` | not together with `cred.env.inject`: apex then injects nothing |
| `codemode_agents` | not needed with `swarm.fanout`: apex's tools go through the swarm's roles, lanes and quota, the flag's `agent()` does not |
| `todo` | with it on, `plan.todoAlias` registers nothing |

OpenCode builds from releases keep flags off unless named; local and dev builds default most to on, except the opt-in-only ones (`todo`, `env_secrets`, `model_speeds`, `idle_compaction`, `codemode_wait`).
