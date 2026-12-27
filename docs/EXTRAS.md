# Extras: MCP servers that apex adds to OpenCode

When the plugin loads, apex can add MCP servers to OpenCode's configuration, so one apex config brings them along. There is one
ready-made server (ast-grep) and room for any other.

## Turn it on or off

The module is on by default (`modules.extras`), but with no server chosen it adds nothing. Choosing one is a setting of yours:

- `extras.astGrep.enabled: true` adds the ast-grep server. It is off by default.
- `extras.mcp.<name>` adds any server you describe.

The whole `extras` block and `modules.extras` are sensitive (they start programs): they count only from your global or
personal config, never from a repository ([CONFIG.md](CONFIG.md)). To turn the module off: `"modules": { "extras": false }`.

## Example

```jsonc
{
  "extras": {
    "astGrep": { "enabled": true },
    "mcp": {
      "docs": { "type": "remote", "url": "https://mcp.example.com/mcp" },
      "everything": { "type": "local", "command": ["npx", "-y", "@modelcontextprotocol/server-everything"] }
    }
  }
}
```

Each entry of `extras.mcp` has the shape of an entry of `mcp.servers` in `opencode.json`: `type` is `local` or `remote`.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `extras.astGrep.enabled` | `false` | adds the `ast-grep` server |
| `extras.astGrep.package` | `ast-grep-edit-mcp@0` | npm package started with `npx -y` |
| `extras.astGrep.root` | empty | folder the server searches; empty means the project |
| `extras.astGrep.environment` | `{}` | environment variables for the server, for example `{ "AST_GREP_BIN": "/opt/bin/ast-grep" }` |
| `extras.mcp` | `{}` | any other server; an entry named `ast-grep` replaces the preset |

All settings: [CONFIG.md](CONFIG.md#all-settings).

## ast-grep

The `ast-grep-edit-mcp` npm package searches and rewrites code by its structure with
[ast-grep](https://ast-grep.github.io) patterns. Its tools are `ast_grep_search` and `ast_grep_edit`; an edit is only a preview
until you pass `apply: true` (this comes from that package, not from apex). It needs the `ast-grep` program on your machine
(`npm i -g @ast-grep/cli`, `brew install ast-grep` or `cargo install ast-grep`).

## Limits

- A server you already configured under the same name in `opencode.json` wins. apex leaves it alone and logs a warning.
- The ast-grep server starts through `npx`, which downloads the package the first time (startup timeout 120 s). Only name a
  package you trust in `extras.astGrep.package`. Pin a version (`ast-grep-edit-mcp@0.1.0`) to update on your own schedule.
- Servers you add in `extras.mcp` are not checked by apex. They run with your rights.
- It needs an OpenCode that lets plugins change the MCP config. Without that, apex logs that the servers were not added.
- `extras.credentialUse` is retired: apex keeps the credential file itself, see [CRED.md](CRED.md). The key is still accepted
  and does nothing (writing it logs one line); only the `CREDUSE_KDBX_*` variables of its `environment` are still read. A server named `credential-use` in `extras.mcp` is never added, and while OpenCode's own config
  has one, apex does not write the credential file ([MIGRATION-2.1.md](MIGRATION-2.1.md)).
