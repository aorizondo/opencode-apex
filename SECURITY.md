# Security

## Report a vulnerability

Use GitHub's private vulnerability reporting: open the repository's **Security** tab, choose **Report a vulnerability**, and describe the problem. Only the maintainers see it. Please do not open a public issue for a vulnerability, and do not send secrets: describe how to reproduce it with fake values.

Include the apex version (`apex_stats` prints it), the OpenCode version (`opencode --version`), and the settings that matter. You will get an answer in the report. Fixes ship as a normal release; the changelog says what was fixed once users have had time to update.

## What apex is, from a security view

apex runs inside the OpenCode server process, with the rights of your user. It is not a sandbox. It adds protections around what agents see and do, and each one has limits. This page says what each covers and what it does not. Treat apex as one layer, not as the only one.

Supported versions: the latest release on `latest`, and the current pre-release on `next`.

## Threat model

What apex tries to stop:

- a model, or text it reads, leaking a secret to a provider or into stored history;
- an agent doing a risky action without a person or a rule deciding;
- a repository you open changing apex's behaviour through its own files;
- another program on your machine, or the Internet, reaching your OpenCode server through apex's endpoints.

What apex does not try to stop: a process already running as your user with your server password; a malicious OpenCode, provider or model host; a person who approves everything.

## Each protection

| Protection | Covers | Does not cover |
| --- | --- | --- |
| **Redaction** ([REDACT.md](docs/REDACT.md)) | Secrets that match a known shape, and every value in your credential file, in the system prompt, messages, tool results and tool definitions sent to the model. Optionally cleaned before OpenCode stores them. | Secrets with no known shape; text the model splits or re-encodes; detectors that are off by default (`pii`, `network`, low confidence); model answers (they keep markers); the real value a tool receives; stored synthetic messages, attachments and raw shell output files. `warn` mode only logs. |
| **Credential store** ([CRED.md](docs/CRED.md)) | An encrypted KeePass (`.kdbx`) file only apex writes. Every add, edit, remove, show, reveal and proxy open asks you first, in a Desktop or TUI dialog or on a one-time phone page. Local proxies add HTTP authentication so the model never sees the secret. | A process running as your user that knows the server password can answer a request. `apex_cred_reveal` hands the value to the next tool. Shell variables are plain text while a command runs. No proxy for SSH or databases. |
| **Guard** ([GUARD.md](docs/GUARD.md)) | Allow, deny and ask rules per agent, tool and path, applied on every permission check. Only your own config can set them. | Calls that never reach the permission hook. A config `deny` is final and never reaches apex, so it cannot be refined or logged. Report mode records only. It does not hide tools from the model. |
| **Permission advisor** ([ADVISOR.md](docs/ADVISOR.md)) | A model judges permission requests, with a timeout, a cache and a circuit breaker; it falls back to asking you. Only your messages count as authority. | It is a model: a wrong allow is possible. It sends commands and recent redacted activity to the advisor model. Use guard rules for what must never bend. |
| **Remembered permissions** ([GRANTS.md](docs/GRANTS.md)) | Narrow grants for read-only or exact actions, with expiry; never destructive commands, shell wrappers, secret-like names or folders where writing runs code. | A grant is as safe as your answer to the first prompt. The project's own `opencode.json` is not separated from your settings. |
| **Repository trust** ([CONFIG.md](docs/CONFIG.md#repository-trust)) | A repository's apex settings count only after you accept them (`projectConfig.trust: "ask"`), per content hash. Keys that weaken protection or spend money (the sensitive keys) never count from a repository. | After you accept, the repository's non-sensitive keys apply, including prompt additions. Accept only repositories you trust. With `trust: "always"` there is no gate. |
| **Tunnels, callbacks and webhooks** ([ENDPOINTS.md](docs/ENDPOINTS.md), [EVENTS.md](docs/EVENTS.md)) | Public URLs exist only when an agent or you create one. Webhooks are verified (GitHub, Stripe, Slack, HMAC or token) and wake a session without exposing the server password. They can have a time limit. | A public URL is public: anyone who has it can send requests, and only verified or token-bearing ones are accepted. The tunnel provider relays the traffic. `tools.run` lets outside programs run the tools you allow: keep `events.tools.allow` short. |
| **Plugin UI** ([SETTINGS.md](docs/SETTINGS.md)) | On by default (`modules.ui`; `false` turns it off). Windows and forms talk to the server through an authenticated RPC. Changes to sensitive keys ask for confirmation. Secret values are never shown. | A confirmation is a usability step, not a boundary against code that holds the server password. Writes go to your config files (a `.apex.bak` copy is kept). |
| **Voice** ([WORKBENCH.md](docs/WORKBENCH.md#voice-read-aloud)) | Off until you choose a model. Read-aloud and calls go only to the provider you chose. In a call, only the butler of your own local server reaches the sessions of the app's other servers; `voice.call.crossServer: true` in your local apex lets the butler of any server you call do it. Streamed read-aloud uses a one-time loopback URL. | Audio or text reaches that provider. The call model may be a paid, remote service. Another process on your machine could try the loopback URL during its few seconds of life. A permission can be allowed by voice in a call: only `once`, only after your own clear yes in your transcribed words (never the voice model's reading), only for the last one read out and for a minute; the delicate ones are read in full first and need a yes the code understands. |

## Where data goes

| Data | Goes to | When |
| --- | --- | --- |
| Prompts, tool results (redacted) | Your model provider, through OpenCode | Always, as without apex |
| Permission request, command, recent session activity (redacted) | The advisor model | When a permission is asked |
| Transcript text | The librarian model | The daily review and learning, when on |
| Audio, speech text | The provider of the voice model you chose | Only after you choose one |
| The wiki | A git repository you name | Only with `modules.memorySync` on |
| Requests from the Internet | Your OpenCode server, through a tunnel | Only for endpoints you create |
| A model file (roughly 130 to 190 MB) | Downloaded from a public model host | Only after you agree, for recall by meaning |
| An npm package | Downloaded with `npx` | Only with `extras.astGrep.enabled` |
| Anything else | Nowhere: apex has no telemetry and no account | |

apex reads `~/.claude/projects/*/memory` only to import memories (read only), and never writes there.

## Reduce the exposure

- Keep `modules.redact`, `modules.guard` and `projectConfig.trust: "ask"` on.
- Put `cred.kdbx.enabled` and a strong master password on a machine you control; List a machine in `cred.env.machines` only if you control it: its commands can read the variables you list for it.
- Give `events.tools.allow` the shortest list that works, and set a time limit on public URLs.
- Sensitive keys count only from your global config or personal file. Keep those files private.
- Remote machines (`modules.machines`, experimental) give the server a full shell on each machine in the `machines` block of your global config, and whoever controls a machine can feed text to the agent. List only machines you control. Binding values, join strings and the server password are never shown or logged. See [MACHINES.md](docs/MACHINES.md#secrets).
- Remote machines are on by default. apex writes one key, `experimental.machines`, to your global OpenCode config when the module is on and nothing else sets the flag (once; `/apex-flags undo` removes it). With that flag on, OpenCode's machine-link socket is reachable by whoever can reach the server; it is protected by its encrypted handshake. To opt out, set `modules.machines` to `false`, and run `/apex-flags undo` to remove the key.
- The Machines panel (and its Setup view) can start, suspend, update and destroy machines, start and stop the door, and edit `machines.providers`, `machines.environments` and `cred.env.machines`. It acts as you, not as an agent. Providers and environments are written to the global config only; entries set in your personal file are read-only in the panel. Every write goes through the settings review card: the change is staged, shown as a diff with its warnings, and written only when you press Confirm within 120 seconds. The server checks its rules when the change is staged and again at confirm. Destroy asks by default (`machines.confirmDestroy`). The panel cannot turn the door on, rotate its token or show it. See [the panel](docs/MACHINES.md#the-panel).
- The panel never shows a secret value, the door token, a join string or a binding value. A plain-text secret in a provider reaches the panel as `[masked]`, and a masked value is never accepted back. Secrets reach a machine only through `cred.env.machines`; "All variables" gives that machine every stored variable, so the panel asks first and the review warns.
- The secret rule of the Setup view: a literal secret is refused. Under a key that contains authorization, token, key, secret, password, cookie or x-auth (also inside a command's `env`) only `{{cred.NAME}}` or `{{env.NAME}}` is accepted, with an optional `?` and an optional `Bearer`, `Basic` or `Token` in front. `env:NAME` and `file:PATH` are refused. Variables (`vars`) are not checked: they are plain constants that show in the review and in the file, so do not put a secret in them. See [the secret rule](docs/MACHINES.md#the-secret-rule).
- What the panel does not protect against: its confirmation is a usability step, not a boundary, as for the settings page: anyone who holds the server password can call the same methods. The rules above run when you use the Setup view; a hand edit of the config file or a write from the settings page does not go through them (it gets only the busy, state and conflict checks at confirm). A provider's command steps run on the computer of the OpenCode server, as your user, so whoever can change a provider can make the server run a command. The panel was tested with a mock provider on localhost only, and no real door was seen in a window.- The machines door (experimental, off by default) is reachable by anyone who knows its address, and it speaks plain HTTP: put https in front of its address. Its token guards only the two script paths (`/ree/worker-id.sh`, `/ree/join`). The worker it serves and its manifest are public, and a custom `machines.worker` is downloadable by anyone who reaches the door. Its SHA-256 shows only that a download matches its manifest, not who sent it. A host gets the token only in the command that fetches a script, and that command carries it in the URL while `machines.door.tokenInQuery` is on (the header only is planned for 2.6). Through the door only the machine link reaches the server, and a join needs an invitation the server made or the key of a machine already joined. See [the door's threat model](docs/MACHINES.md#threat-model).
