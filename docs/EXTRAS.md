# Extras — MCP servers that apex adds to OpenCode

The Extras module adds MCP servers to OpenCode's configuration when the plugin loads, so one apex config brings
them along. It has two presets and room for any other server.

| Preset | Server name | Package | Default |
| --- | --- | --- | --- |
| `extras.astGrep` | `ast-grep` | [ast-grep-edit-mcp](https://github.com/aorizondo/ast-grep-edit-mcp) | off |

The credential-use preset is gone since 2.1: apex manages the credential file itself, see [CRED.md](CRED.md).
`extras.credentialUse` is accepted for old configs and only warns; [MIGRATION-2.1.md](MIGRATION-2.1.md) lists the steps.

A server you configured yourself under the same name in `opencode.json` wins: apex leaves it alone and logs a
warning. The switch is `modules.extras` (on by default; with no preset on and no `extras.mcp`, it adds nothing).

## Credentials (moved to apex)

Since 2.1 apex manages the credential file itself, with no MCP server: see [CRED.md](CRED.md) and [MIGRATION-2.1.md](MIGRATION-2.1.md).
The `extras.credentialUse` block is no longer used; it is accepted for old configs and only warns.

## ast-grep

Structural search and rewrite with [ast-grep](https://ast-grep.github.io) patterns (`ast_grep_search`,
`ast_grep_edit`; edits are a preview until `apply: true`). It needs the `ast-grep` binary
(`npm i -g @ast-grep/cli`, `brew install ast-grep` or `cargo install ast-grep`).

```jsonc
"extras": {
  "astGrep": {
    "enabled": true,
    "package": "ast-grep-edit-mcp@0",
    "root": "",          // paths are resolved from here; empty: the project directory
    "environment": {}    // e.g. { "AST_GREP_BIN": "/opt/bin/ast-grep" }
  }
}
```

## Any other server

Each entry of `extras.mcp` has the same shape as an entry of `mcp.servers` in `opencode.json`. An entry with a
preset's name replaces that preset.

```jsonc
"extras": {
  "mcp": {
    "docs": { "type": "remote", "url": "https://mcp.example.com/mcp" },
    "everything": { "type": "local", "command": ["npx", "-y", "@modelcontextprotocol/server-everything"] }
  }
}
```

Presets start through `npx`, which downloads the package the first time, so they get a 120 s startup timeout.
Pin a version (`"package": "credential-use-mcp@0.1.0"`) if you want to update on your own schedule.
