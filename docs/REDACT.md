# Redact: keep secrets away from the model

Redact finds secrets (API keys, tokens, connection strings) in everything OpenCode is about to send to the model. It
replaces each one with a readable marker such as `[SECRET:github-pat:AbC…]`. The model only sees the marker. When the model
passes the marker to a tool, apex puts the real value back, so the tool still works.

## Turn it on or off

- **Default: on**, in strict mode. You do not need to set anything.
- Switch: `modules.redact` (`true` or `false`).
- The whole `redact` block and `modules.redact` are sensitive. They count only from your own global config or your personal
  project file, never from a repository. See [CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only).
- Hiding secrets **before OpenCode stores them** is a separate switch and is **off** by default: `redact.source.enabled: true`
  (see [Redaction at the source](#redaction-at-the-source)).
- To only watch what would be hidden, set `redact.mode` to `"warn"`: the text is sent unchanged and each finding is logged
  at debug level.
- With `modules.redact` off, nothing rewrites messages. Two things still work: markers in tool arguments are restored
  (a marker the model copied from an earlier turn), and text that apex itself injects (memory recall, the plan reminder,
  advisor notes, read-aloud text) is still redacted, always in strict mode.

## Example

Add your own token shape and fix the encryption key (the whole `redact` block goes in your global config):

```jsonc
{
  "redact": {
    "patterns": ["\\bmy-token-[A-Za-z0-9]{16}\\b"],
    "key": "env:APEX_REDACT_KEY"
  }
}
```

Then, with `my-token-AAAABBBBCCCCDDDD` in a file the model reads, the model sees `[SECRET:custom-0:…]`. If it passes that
marker to a tool, the tool gets the real value.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `mode` | `"strict"` | `strict` replaces secrets with markers. `warn` only logs. |
| `bundles` | 38 bundles | Groups of detectors. Setting it **replaces** the default list. |
| `patterns` | `[]` | Your own regexes, added to the bundles. Each shows as `custom-<index>` in the marker. Always active and case-sensitive. |
| `minConfidence` | `"medium"` | Drops detectors below this level (`low`, `medium`, `high`). |
| `allowlist` | `[]` | Regexes tested on each detected secret. A match is left visible. |
| `prefix` / `suffix` | `"[SECRET:"` / `"]"` | Marker delimiters. Changing them orphans old markers. |
| `key` | `""` | The encryption key. See [The encryption key](#the-encryption-key). |
| `restore.toolInput` | `true` | Put the real value back in tool arguments. |
| `source.enabled` | `false` | Clean tool results, your prompts and recorded steps **before** OpenCode stores them. See [Redaction at the source](#redaction-at-the-source). |
| `source.incremental` | `true` | With `source.enabled`: remember how far each session was scanned. |

All keys and texts: [CONFIG.md](CONFIG.md#all-settings). In JSON, write a regex word boundary as `\\b` (a plain `\b` is a
backspace). An invalid regex is skipped with a warning. An unknown bundle name is skipped with a warning that lists the valid
names.

## Limits

What it covers:

- The system prompt, every message (your prompts, earlier answers, tool results) and the tool definitions, right before
  each request. It works the same over HTTP, WebSocket or ACP providers.
- With `source.enabled` (off by default), tool results, your text prompts and the steps apex sees are also cleaned before they are
  stored, so the saved history holds markers.
- Every secret in your credentials file feeds the same engine by exact value. See [CRED.md](CRED.md).

What it does **not** cover:

- **It matches by shape, not by meaning.** `ghp_…` or `AKIA…` are found. A loose password, an opaque token or a secret the
  model splits or re-encodes is not.
- **Some detectors are off.** `low` confidence detectors, and the bundles `pii` (email, phone, SSN, credit card), `network`
  (public IPv4) and `datadog` are not active by default, because they would turn ordinary code into markers.
- **Only what goes to the model is hidden.** Model answers and reasoning keep the markers, so you see `[SECRET:…]` in the chat.
- **A tool receives the real value.** What it does with it (writes a file, sends a request) is outside redact. Other plugins
  and Code Mode scripts see markers, not values.
- **Stored text outside the hooks stays as it was:** synthetic messages (API, shell notices, subagent reports), attachments,
  OpenCode's raw shell output files, and anything stored before the option was on. These are still cleaned when sent to the
  model, but the saved history keeps them in the clear.
- **Changing the key orphans old markers.** They no longer decrypt and reach tools as plain text.
- **Marker equality is visible.** The same secret always gives the same marker, so anyone who sees two markers knows they hide
  the same value.
- **`warn` mode protects nothing.** It only logs.
- The RPC `apex/redact.process` returns the text unchanged while the module is off.

Cost: a regex scan of new text only. Results are cached and the history is not scanned again on every step.

## How it works

### Marker format

```text
{prefix}{patternName}:{base64url(iv || tag || ciphertext)}{suffix}
```

- `patternName` is the detector that matched (`github-pat`, `aws-access-key-id`, `custom-0`), so you know what was hidden.
- Encryption is AES-256-GCM, which is authenticated: a changed payload does not decrypt. There is no lookup table: the marker
  is the encrypted secret, so nothing is lost on restart. Only the key matters.
- The same secret gives the same marker (same key, any session or restart), so history does not change between requests. The IV
  comes from an HMAC of the secret under a separate key, so two different secrets never share an IV.
- Text that looks like a marker but was not made with your key is left alone.

### Where redaction and restoring happen

| Direction | Hook | What it touches |
| --- | --- | --- |
| To the model: redact | `session.hook("context")` | System prompt, messages, tool definitions, right before each request. |
| To a tool: restore | `tool.hook("execute.before")` | Arguments of each tool call, when `restore.toolInput` is `true`. |

The session history keeps the original text unless source redaction cleaned it (below).

### Markers never break paths

Credential values from the `.kdbx` file are masked by exact text, so a value that is really a name would turn paths into
`/home/[SECRET:…]/x`. Three rules prevent that:

- **Machine names are not secrets.** A protected field equal (ignoring case) to the OS username, the hostname, or a segment of
  the home or project directory is not masked. apex logs one warning per entry and field (names only, never the value). The
  value still works as a credential.
- **A default password is masked only where a password goes.** `postgres`, `changeme` or a password equal to its own user name
  stay readable in ordinary text (`010_postgres`). They are masked after `password=`, `PGPASSWORD=`, `--password`, `-p` or inside
  `user:…@host`. Another plain word is masked as a whole word only. apex logs once which entry has one: change it.
- **A whole path segment that reads like a name is not masked.** A literal that is exactly one segment of a filesystem path
  (a word that starts like a path: `/`, `~`, `C:\`; never inside a URL) stays readable, unless it looks like a random token:
  8 or more characters with three of lower case, upper case, digits and symbols; or 12 or more with a digit or both cases and
  high entropy; or 20 or more characters. In doubt, it is masked.

### The encryption key

`redact.key` is resolved in this order:

| `redact.key` value | Example | Key material |
| --- | --- | --- |
| `env:NAME` | `"env:APEX_REDACT_KEY"` | The value of that environment variable |
| `file:/path` | `"file:/home/me/.config/opencode/apex.key"` | The file's content, trimmed |
| `hex:…` | `"hex:0011aaff…"` | The hex string |
| `base64:…` | `"base64:AAEC…"` | The base64 string |
| any other text | `"my secret phrase"` | The text itself |
| empty (default) | `""` | The `APEX_REDACT_KEY` environment variable, if set |

1. The material becomes a 32-byte key with SHA-256. The same material always gives the same key, so markers decrypt across
   restarts and machines.
2. If there is no material (empty value, unset variable, missing or empty file), apex reuses the key saved in
   `~/.config/opencode/apex.key`.
3. If that file does not exist, apex generates a random key, saves it there (mode `0600`) and logs a warning.

Pitfalls:

- `file:` paths may start with `~/`. Any other relative path is resolved against the server's working directory: prefer an
  absolute path.
- `env:NAME` with an unset variable goes straight to the saved key file. It does **not** fall back to `APEX_REDACT_KEY`.
- Pick the key once (an environment variable is the usual choice) and keep it.
- The log shows which source was used and a short fingerprint, never the key.

### Guarantees

1. **Single pass.** All matches of all detectors are collected on the original text and overlaps are resolved (longest wins).
   A detector never matches inside a marker made in the same pass.
2. **Idempotent.** Existing markers are protected, so text can flow prompt → context → tool result → context without being
   encrypted twice.
3. **Safe degradation.** A corrupt or foreign marker is left as is.

### Redaction at the source

Without it, redaction acts on what is **sent**: OpenCode stores the originals. With `redact.source.enabled` (off by default; turn it on with
`"redact": { "source": { "enabled": true } }`; strict mode only), apex also cleans text **before OpenCode stores it**.

| What | Cleaned before storage? | How |
| --- | --- | --- |
| Tool results and errors | yes | `tool.hook("execute.after")`: text parts, `output`, `metadata`, error message. Non-text parts are untouched. |
| Your prompt | yes | `session.hook("prompt")`: the text. Attachments are not touched. |
| Messages recorded by a step | yes | `session.hook("experimental.step")`: those already in the list when the hook runs. |
| Synthetic messages (API, shell notices, subagent reports) | **no** | OpenCode stores them with no plugin hook. They are cleaned only when sent. |

With `redact.source.incremental` (the default), apex keeps a watermark per session in plugin storage: the last settled message
id, a hash of the pattern set and keyed fingerprints of the exact secrets. It holds no text and no secret.

- A session with no mark gets the normal full redaction for that send, and a background pass sets the mark. Nothing is sent
  unscanned in the meantime.
- Afterwards each send scans only the messages after the mark.
- A revert or compaction moves the mark back. Changing patterns, allowlist or prefix resets it. A new exact secret triggers a
  pass for that secret only.

## Detectors and bundles

apex ships **104 detectors in 41 bundles**, each with a confidence level (`low`, `medium`, `high`). Some have an extra check:
the Luhn checksum for credit cards, and private ranges excluded for IPv4.

**On by default (38 bundles):**

```text
aws github gitlab slack jwt pem bearer env
openai anthropic google stripe npm database
azure terraform vault heroku vercel supabase digitalocean cloudflare
observability pypi rubygems twilio sendgrid postman mailgun mailchimp
linear shopify square docker kubernetes cohere huggingface discord
```

**Off by default** (noisy or personal data; add them to `bundles` yourself, and keep the default names or you lose them):

| Bundle | Detects |
| --- | --- |
| `pii` | email, US phone number, US SSN, credit card (Luhn-checked) |
| `network` | public IPv4 addresses |
| `datadog` | Datadog API keys |

`minConfidence` decides how many are active:

- `medium` (default): 96 detectors with the default bundles. It skips `cohere-key` and `redis-connection-string`.
- `low`: all 98 detectors of the default bundles.
- `high`: only the unambiguous ones (78).

## Redact from outside: RPC `apex/redact.process`

The same engine is available on the OpenCode server's RPC endpoint (see [EVENTS.md](EVENTS.md#the-rpc-methods)).
It uses your detectors, allowlist, key and marker format.

```text
POST /api/rpc/apex/redact.process?location[directory]=<project>
{"input": {"text": "token ghp_…", "mode": "strict"}}
→ {"output": {"redacted": "token [SECRET:github-pat:…]", "findings": [{"pattern": "github-pat"}]}}
```
