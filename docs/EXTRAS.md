# Extras — MCP servers that apex adds to OpenCode

The Extras module adds MCP servers to OpenCode's configuration when the plugin loads, so one apex config brings
them along. It has two presets and room for any other server.

| Preset | Server name | Package | Default |
| --- | --- | --- | --- |
| `extras.credentialUse` | `credential-use` | [credential-use-mcp](https://github.com/aorizondo/credential-use-mcp) | `"auto"`: on when `cred.kdbx` is on |
| `extras.astGrep` | `ast-grep` | [ast-grep-edit-mcp](https://github.com/aorizondo/ast-grep-edit-mcp) | off |

A server you configured yourself under the same name in `opencode.json` wins: apex leaves it alone and logs a
warning. The switch is `modules.extras` (on by default; with no preset on and no `extras.mcp`, it adds nothing).

## credential-use

The agent runs the credential CRUD itself and you approve each step in a form or a local page, prefilled with
what it proposes. When it needs a secret you have not stored, you type it and the model never sees it. It also
opens local HTTP proxies that add the auth to requests, once you approve them for a time or a number of uses, and
can read a value (`cred_reveal`) only when you approve that one read. With apex, even a revealed value reaches
the model as a `[SECRET:cred-…]` marker, which apex turns back into the real value when the agent passes it to a
tool.
It brings its own instructions and a skill (`credential-use:credential-use`), and emits `credentials.changed`
events that an OpenCode automation can listen to.

apex starts it on the same file as [`cred.kdbx`](CRED.md), so whatever it stores is redacted at once. The
password is passed **by reference**: `env:VAR` becomes `CREDUSE_KDBX_PASSWORD_ENV=VAR` (local MCP servers
inherit OpenCode's environment) and `file:/path` becomes `CREDUSE_KDBX_PASSWORD_FILE`. A literal password is
copied as it is, with a warning.

```jsonc
"extras": {
  "credentialUse": {
    "enabled": "auto",               // true | false | "auto"
    "package": "credential-use-mcp@0",
    "secretInput": "form",           // preferred way to ask: "form" or "url" (falls back to the other)
    "urlAccess": "loopback",         // pages on 127.0.0.1, "opentunnel" (remote sessions) or "both"
    "approvalMinutes": 15,           // proposed when approving a proxy
    "approvalUses": 0,               // proposed request count (0: time only)
    "environment": {}                // any CREDUSE_* override, applied last
  }
}
```

`enabled: true` without `cred.kdbx` also works: the server uses its own file and settings from `environment`,
but apex will not redact what it stores (a warning says so).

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
