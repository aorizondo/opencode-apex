# Workbench

The workbench shows what apex sees in your OpenCode data (usage, failures, stuck sessions, memory and proposed changes) and lets you act on it. It also holds dictation, read-aloud and the voice call.

## Turn it on or off

Off by default (experimental). Turn it on with `"workbench": { "enabled": true }` in the apex options of `opencode.json` (or on the settings page). The Desktop panels also need `"modules": { "ui": true }`.

With it off, every workbench call answers `disabled`, the daemon's `/workbench/*` routes answer 404, and no usage store starts. Nothing is read from OpenCode's database until the first usage request.

Parts that act or send data keep their own switches, and most of them are off or only record:

| Part | Key | Default |
| --- | --- | --- |
| Stuck-agent watcher | `maintenance.stuck.mode` | `shadow` (only records; needs the workbench on) |
| Proposals apply alone | `workbench.autonomy` | `supervised` |
| Dictation and read-aloud | `voice.enabled`, `voice.stt.model`, `voice.tts.model` | off, nothing chosen |
| Voice call | `voice.call.enabled`, `voice.call.model` | off (the model key defaults to `openai/gpt-realtime-2.1`) |
| Recall embeddings | `advisor.learn.recall.embeddings.mode` | `off` |

These keys count only from your global config, never from a repository file: `workbench.autonomy`, `workbench.unattendedDailyCap`, `workbench.watchDays`, `maintenance.stuck.*`, `voice.stt.model`, `voice.tts.model`, `voice.call.*` (the model, source, prompt, tools), `usage.dbPath`, `advisor.learn.recall.embeddings.mode`.

## Example

Open it. Desktop and OpenCode Web: the "apex workbench" panel. TUI: `/apex-workbench`.

Turn the workbench on, let the stuck-agent watcher report and prepare fixes for you, and turn on dictation:

```jsonc
{
  "workbench": { "enabled": true },
  "modules": { "ui": true },
  "maintenance": { "stuck": { "mode": "supervised" } },
  "voice": { "enabled": true, "stt": { "model": "groq/whisper-large-v3-turbo" } }
}
```

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `workbench.enabled` | `false` | The whole workbench. |
| `workbench.autonomy` | `supervised` | `manual` (viewer only), `supervised` (you approve each proposal), `unattended` (a proposal applies alone within its ceiling). |
| `workbench.unattendedDailyCap` | `3` | Proposals applied alone per day. |
| `workbench.watchDays` | `7` | Days an applied proposal stays under watch. |
| `usage.dbPath` | `auto` | OpenCode database the usage store opens (read-only). |
| `usage.rollupMinutes` | `10` | Minutes between usage rollups in the daemon. |
| `maintenance.stuck.*` | see below | The stuck-agent watcher. |
| `voice.*` | off | Dictation, read-aloud, call. |

All keys: [CONFIG.md](CONFIG.md#all-settings). Workbench section: [CONFIG.md](CONFIG.md#workbench).

## Limits

- The Models and Failures views are evidence, not a ranking: a few steps give a wide interval.
- Proposals: apex produces only route proposals (from swarm metrics) and Hex vocabulary proposals today. Memory, prompt, user-file and maintenance proposals can exist, but nothing creates them yet except by hand.
- Nothing is applied alone unless `workbench.autonomy` is `unattended`.
- Dictation, read-aloud and the voice call send audio or text to the provider you choose. Dictation and read-aloud ask first, once per session and model.
- Recall embeddings download a model and ask first.
- Recall embeddings are local only. There is no remote embedding option.

## Where to see it

| Surface | Opens with | Tabs |
| --- | --- | --- |
| Desktop and OpenCode Web (GUI plugin) | the "apex workbench" panel | Models, Tools, Failures, Stuck, Memory, Proposals |
| TUI | `/apex-workbench` | the same six tabs |
| Android (MCP App) | the `workbench_view` tool | a summary of the last 14 days, with a Refresh button |

The GUI needs a reload and approval of the plugin after an update (see [gui/README.md](../gui/README.md)).

## Models, Tools, Failures

- **Models**: per model and variant (grouped by task class or agent): first-try rate as `k of n` with its 95 % interval, step time, tokens and cost.
- **Tools**: calls, errors and error rate per tool. Policy refusals (apex guard rejections) are counted apart from failures.
- **Failures**: grouped by **instruction** (a hash of the instruction text, with the failure rate before and after its last change), by **agent** or by **tool**. A cluster whose rate fell after a change points at that change; a rise points at the change to check first.

## Stuck sessions

The watcher looks at busy sessions with no step or tool event, pending permissions or forms, job children that went silent, repeated drain failures and MCP retry loops. Its ladder, in order:

1. nudge the session with a short note (the person sees nothing);
2. interrupt it and resume;
3. cancel a silent child job;
4. reconnect an MCP server: always the person's decision;
5. fork or compact a malformed history: always the person's decision;
6. report to the person.

`maintenance.stuck.mode`:

- `shadow` (default): records what it would do, does nothing else.
- `unattended`: runs rungs 1 to 3 alone, reports rung 6. `maintenance.stuck.gate` is `earned` by default: it acts only after `unattendedMinDetections` (50) reviewed detections with at most `unattendedMaxFalsePositives` (1) wrong. A false positive is a detection you marked wrong in the Stuck tab. With `gate: "open"` it acts from the first day and closes itself after 2 false positives in 24 hours, then waits for you like `supervised`.
- `supervised`: reports rung 6 and records rungs 1 to 3 as pending for you. The Stuck tab's buttons run them; interrupt and cancel take two presses.
- `off`: nothing.

`maintenance.stuck.standalone` (default `false`): the watcher also needs `workbench.enabled`. With `true` the mode alone decides. A pending permission or form, a running job or shell, a held report, and a session you wrote in during the last 5 minutes (`personQuietMin`) are never touched. A child job running inside a tool call is never cancelled while the tool is within its timeout. At most 2 actions per hour per session (`maxActionsPerHour`).

## Memory

The Memory tab lists the wiki entries with their deliveries, 100 at a time (`limit`, max 1000), and lets you:

- **edit** an entry (`memory.update`): the old text is kept as a snapshot;
- **supersede** an entry (`memory.supersede`): recall never delivers it again;
- **restore** an earlier version (`memory.restore`).

`scope: "project"` limits the list to entries delivered in the current project.

**Effect** (`memory.effect`) compares sessions that received an entry with holdout sessions that did not: steps to idle, tokens per step, tool error rate and corrections, with intervals. It has a fair comparison only when `advisor.learn.recall.holdoutPct` is above 0 (default `0`, so no holdout exists). **Labels** (`memory.label`) record whether a delivered entry was relevant. Your label beats a judge's, and labels feed the recall eval ([Recall embeddings](#recall-embeddings)).

The first change to an entry stores its original text. Hand edits made outside apex since the last snapshot are kept when you restore an earlier version. Limit: a hand edit to an entity bullet changes the entry's id with no link to its history.

## Proposals

Changes that apex suggests are kept as proposals with their evidence and a diff. Kinds: memory, route order, prompt or agent-append text, your own files (AGENTS.md, skills), maintenance thresholds, and Hex vocabulary.

`workbench.autonomy` caps every row:

| Autonomy | What happens |
| --- | --- |
| `manual` | viewer only: nothing is applied |
| `supervised` (default) | you approve each proposal |
| `unattended` | a proposal applies alone, within its kind's ceiling and the daily cap |

Ceilings per kind:

| Kind | Ceiling |
| --- | --- |
| memory | unattended, within `workbench.unattendedDailyCap` |
| route, prompt | unattended only with canary data and n ≥ 15; otherwise supervised |
| user files, maintenance, Hex vocabulary | supervised (apex drafts, you apply) |

Every apply stores a snapshot, so you can revert. Each applied change is watched for `workbench.watchDays`. A route change is compared with live attempts: once the promoted model has 15 closed attempts, a regression reverts an unattended apply automatically and marks a supervised one "revert proposed". Memory, prompt, user-file and maintenance changes have no live check: revert them from the Proposals tab. A memory change is not reverted over a later edit: the revert is refused with the reason, and you restore the version you want from the entry's history. An unattended apply or automatic revert leaves one quiet note in the newest root session of the project. The engine that decides and applies runs every 10 minutes.

## Voice (dictation and read-aloud)

Needs `workbench.enabled` and `voice.enabled` (default `false`). The voice strip sits in the Desktop composer. apex has no voice engine of its own: OpenCode holds the provider key, apex never sees it.

- **Dictation**: push to talk; the text goes into the composer. `voice.stt.model` is a transcription model OpenCode lists (`providerID/modelID`, e.g. `groq/whisper-large-v3-turbo`). Unset: no dictation button. Clips are capped at 24 s even if `voice.maxSeconds` is larger. The reply waits up to 60 s.
- **Read-aloud**: the icon next to the mic, or **Read whole message aloud** in a message's menu. `voice.tts.model` is a speech model (`providerID/modelID`, e.g. `openai/gpt-4o-mini-tts`). Unset: no read-aloud. A model you run yourself works once declared as an OpenCode provider ([CONFIG.md](CONFIG.md#self-hosted-speech-as-an-opencode-provider)). Code blocks are skipped; the text is redacted first. With text selected (Linux: `wl-paste`, `xclip` or `xsel`), the icon and **Read selection aloud** read only that. A pause/resume icon and a small drawer show progress; Stop aborts the requests in flight.
- **Streaming**: `voice.tts.stream` (default `auto`, Linux) plays the read while it is being made; where that is not possible it falls back to part by part. See [CONFIG.md](CONFIG.md#streaming-read-aloud).
- **Consent** is asked once per session and model: the first clip or read asks, later ones do not. It is kept until the plugin reloads.
- **No fallback voice**: if the model does not read (none set, not connected, redaction off, refused, HTTP error, no answer in 60 s) the strip shows the reason and nothing is spoken. A quota or rate limit that names a retry time rests the model until then. Pick a voice per language with `voice.tts.voices`; apex sends no language to the speech model.
- Old dictation and speech engines (Deepgram, local Whisper, system voice, Piper) are gone: see [CONFIG.md](CONFIG.md#retired-voice-keys).

## Voice call

A live voice conversation with a voice model, for the session on screen. Desktop only; the TUI is not wired. Needs `workbench.enabled`, `voice.enabled`, `voice.call.enabled` and `voice.call.model` (the last three global config). Off by default. `voice.call.model` is preset to `openai/gpt-realtime-2.1`, but the call button appears only once that model is declared in your global `opencode.json` (see below).

```jsonc
{
  "voice": {
    "enabled": true,
    "call": { "enabled": true, "model": "openai/gpt-realtime-2.1" }
  }
}
```

- **Controls.** A phone icon in the composer toolbar appears when the call is configured and its model resolves. Press to call, again to hang up. A drawer shows state, duration, the last line heard and said, mute and hang up. Starting a call stops read-aloud.
- **The model.** `providerID/modelID`, declared in the global `opencode.json` with a `realtime.protocol` of `openai-realtime` or `openai-live` (WebSocket). The daemon reads that entry (`settings.baseURL`, `headers.Authorization` or `settings.apiKey`, with `{file:…}` / `{env:…}` substitution) and connects. The key stays in the daemon: not in the window, replies, logs or apex's config. An `http` URL is accepted on loopback only.
- **Audio.** The daemon records with `parecord` and plays with `pacat` (24 kHz mono), so it needs PulseAudio or PipeWire. Speaking over the voice cuts it off. Echo cancellation helps speakers: `pactl load-module module-echo-cancel`, then set `voice.call.source` to the echo-cancel source (`pactl list short sources`). It does not work with a Bluetooth output.
- **One call at a time.** A second one is refused and shown as busy.
- **Delegation.** The voice model has one tool, `delegate(request)`. The request is posted to the call's session as `[Voice call] …`, a user prompt. When the session settles, its last answer, without code blocks and cut to about 150 words, is spoken. Tools, approvals and permissions are the session's own. A permission the session waits for is read to you and allowed only after your own clear yes; one a guard rule forces to ask is for the screen only.
- **The super-orchestrator** (`voice.call.brain.enabled`, default `true`; model `voice.call.brain.model`, default `tier:fast`). A second, fast model reads what you say and answers with a short plan that apex carries out and checks. It has no tools of its own. It starts knowing your session, recent sessions, recent projects and a short piece of your memory (needs the memory module). Orders that send, create a session or allow a permission are scanned for risk and shown to the session's advisor first; if there is an objection, no answer or no advisor, the order is held until your next words are a clear yes. The scan can miss paraphrases and other languages. When a call ends, the librarian learns from the record (needs `advisor.learn`).
- **Hang-ups.** `voice.call.silenceSeconds` (default 30; 0 = never) asks, warns, then hangs up after silence. `voice.call.workMinutes` (default 5; 0 = never) hangs up while work continues. A call lasts at most 55 minutes. A window that stops asking for the state for 15 s hangs up a call that window started, and so do a plugin reload and the daemon stopping.

### Keyboard shortcut

One key starts a call, or hangs up a running one. OpenCode has no global shortcuts for plugins, so the desktop owns the key.

```text
/apex-call-shortcut install        # default Meta+Shift+L; shows what it writes and asks first
/apex-call-shortcut status
/apex-call-shortcut remove
```

- On Linux it writes `~/.local/bin/apex-call-launcher`. On KDE Plasma 6 it also writes an `apex-call.desktop` file and registers the key with kglobalaccel, and refuses a key another shortcut already has. On GNOME, Plasma 5, macOS and Windows it writes nothing (GNOME and Plasma 5: only the launcher) and prints the manual steps.
- The key runs `apex-call` (`bin/apex-call.mjs`, Node 18+ or Bun). It finds the running server in `<state>/opencode/service*.json`, never prints the password and never starts OpenCode. Exit codes: 0 done, 1 could not start or stop, 2 no OpenCode running or no answer, 3 apex has no `call.toggle`, 64 bad arguments. `apex-call --lang es` sets the language. It needs apex loaded in `$APEX_CALL_DIRECTORY` (default: your home).
- The session is the most recently updated root session that is not archived and not one of apex's helpers. With none, the call still starts if the super-orchestrator is on; work then goes to a session you name.
- A call started this way has no window to hang it up on a 15 s rule. It ends on silence, the long-work hang-up or the 55-minute limit. A window that opens picks the call up.
- Errors (voice server off, model not set up) show as a desktop notification.

### RPC

`apex-ui`: `call.status`, `call.start`, `call.state`, `call.mute`, `call.stop`, `call.toggle` `{ lang? }` → `{ ok, action: "started" | "stopped", sessionID?, title? }` or `{ error, code }`. Event `call.changed`. Daemon routes: `/workbench/voice/call/*`.

## Recall embeddings

Wiki recall can rank entries by meaning as well as by words. Experimental, off by default. Keys: `advisor.learn.recall.embeddings.mode` (`off`, `shadow`, `hybrid`; global config only) and `.model` ([CONFIG.md](CONFIG.md#recall-embeddings)).

- **Install**: the local model (`multilingual-e5-small`, WASM, 384 dimensions) is installed into `<state>/apex/runtime/` and downloaded only once the mode is not `off`. About 138 MiB of runtime and 129 MiB of model, each file checked against a pinned size and sha256. The runtime is installed with `npm ci --ignore-scripts`, so `npm` must be on the daemon's PATH (tested with npm 11; Debian's npm 9.2 fails on the lockfile).
- **Budget**: a semantic query has 300 ms in total and never starts the daemon. When it is late or the daemon is cold, that turn uses the lexical order, which is always the fallback.
- **Shadow**: the semantic ranking is written to the recall ledger next to the lexical one. Nothing changes for you.
- **Hybrid**: the two rankings are merged (reciprocal rank fusion) only while the gate passes.
- **The gate** (`memory.embeddings.eval`) reads the shadow rows and your labels. It needs all of: hybrid nDCG@3 at least 10 % above lexical; p95 of semantic queries at most 300 ms; at most 5 % failed or timed out; at least 50 labelled deliveries; no rise in stale deliveries. A pass is kept for the same model and dimension for 30 days, while the indexed entry count moved by 20 % or less. Otherwise hybrid falls back to lexical.
- **Status and removal**: `memory.embeddings.status` reports mode, model and index. `memory.embeddings.remove` deletes the local runtime and models (the index and gate file stay). Set `mode` to `"off"` as well, or the next start installs the runtime again.
- **Offline**: `scripts/recall-eval.ts <cases.jsonl>` runs the same comparison on JSONL cases. `scripts/recall-label.ts` builds a judge pack and is dry-run only: no judge transport is wired.
- **Limits**: the eval measures only deliveries that were shown and labelled. A wiki whose index payload is over about 900 KB is not indexed (logged once; recall stays lexical).

## Several projects

Each open project reads its own `workbench.enabled` and settings.

- Its stuck-agent watcher sees only its own sessions.
- Memory and proposal updates reach every project's UI. Maintenance alerts reach only their own project.
- The proposals engine runs once per server, in the most recently opened project with the workbench on, and moves when that one closes or turns it off.
- The usage rollup runs only while a project with the workbench on keeps asking. It stops 30 minutes after the last request.
