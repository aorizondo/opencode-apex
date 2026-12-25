# Workbench (experimental)

The workbench shows what apex sees in your OpenCode data (usage, failures, stuck sessions, memory and proposed
changes), and lets you act on it. It is **on by default since 2.5.0-beta.1** (`workbench.enabled: false` turns it off); voice, embeddings and unattended proposals keep their own options. Settings: [CONFIG.md](CONFIG.md#workbench).
Design and decisions: [design/WORKBENCH.md](design/WORKBENCH.md).

## Turn it on

```jsonc
// <global dir>/opencode-apex.jsonc
{
  "workbench": { "enabled": true },
  "voice": { "enabled": true }      // optional: dictation and read-aloud
}
```

With `workbench.enabled` off, every workbench call answers `disabled`, the daemon's `/workbench/*` routes answer 404,
and no usage store or watcher starts. Nothing is read from OpenCode's database until the first usage
request.

Keys that let something act without you (`workbench.autonomy`, the stuck-agent gate and caps, the speech
models `voice.stt.model` and `voice.tts.model`, `usage.dbPath`) count only from your global config. A project file cannot raise them.

## Where to see it

| Surface | Opens with | Tabs |
| --- | --- | --- |
| Desktop and OpenCode Web (GUI plugin) | the "apex workbench" panel | Models, Tools, Failures, Stuck, Memory, Proposals |
| TUI | `/apex-workbench` | the same six tabs |
| Android (MCP App) | `workbench_view` tool | a summary of the last 14 days, with a Refresh button |

The GUI needs a reload and approval of the plugin after an update (see [gui/README.md](../gui/README.md)).

## Models, Tools, Failures

- **Models**: per model and variant (grouped by task class or agent): first-try rate as `k of n` with its 95 % interval,
  step time, tokens and cost. Read these as evidence, not as a ranking: a few steps give a wide interval.
- **Tools**: calls, errors and error rate per tool. Policy refusals (apex guard rejections) are counted separately from
  failures.
- **Failures** (`usage.failures`): failures grouped by **instruction** (the hash of the instruction text, with the failure
  rate before and after its last change), by **agent** or by **tool**. A cluster whose rate fell after a change points at
  that change; a rise points at the change to check first.

## Stuck sessions

The watcher looks at busy sessions with no step or tool event, pending permissions or forms, job children that have gone
silent, repeated drain failures and MCP retry loops. Its ladder, in order:

1. nudge the session with a short note (synthetic: the person sees nothing);
2. interrupt it and resume;
3. cancel a silent child job;
4. reconnect an MCP server: always the person's decision;
5. fork or compact a malformed history: always the person's decision;
6. report to the person (`maint.alert`).

`maintenance.stuck.mode` sets how far it goes:

- `shadow` (default): records what it would do, does nothing else.
- `supervised`: reports rung 6 and records rungs 1 to 3 as pending for you. The Stuck tab's buttons run them; interrupt
  and cancel take two presses.
- `unattended`: runs rungs 1 to 3 alone, but only while the **false-positive gate** is open. The gate counts only
  detections that you reviewed (the Stuck tab's verdict calls `maint.review`), needs
  `unattendedMinDetections` reviewed detections (default 50), and allows `unattendedMaxFalsePositives` false positives
  (default 1) per that many. With no review it stays closed. Rungs 4 and 5 never run unattended.

Shadow mode first, then review, is the intended order: keep it in shadow until its log shows few false positives.

The gate counts only detections of rungs 1 to 3 that apex would have acted on (`wouldAct`). A review names the detection
it judges (signal, rung and target), and a later review of the same detection replaces the earlier one. A child job
running inside a tool call is never cancelled while the tool is within its timeout, or when no timeout is known.

## Memory

The Memory tab lists the wiki entries (`memory.list`), with their deliveries, 100 at a time (`limit`, max 1000; "Load more" / `m` in the TUI; `total` counts every match), and lets you:

- **edit** an entry (`memory.update`): the old text is kept as a snapshot;
- **supersede** an entry (`memory.supersede`): recall never delivers it again;
- **restore** an earlier version (`memory.restore`).

Each change emits `memory.updated`. `scope: "project"` limits the list to entries delivered in the current project; the
result carries `scopeApplied`, which says what was actually applied (it is `global` when no project is known).

**Effect** (`memory.effect`) compares the sessions that received an entry with the holdout sessions that did not, over
the same window: steps to idle, tokens per step, tool error rate and corrections, with intervals. It has a fair
comparison only when `advisor.learn.recall.holdoutPct` is above 0 (its default is 0, so no holdout arm exists yet).
**Labels** (`memory.label`) record whether a delivered entry was relevant. Your label beats a judge's label. The labels
also feed the recall eval (see [Recall embeddings](#recall-embeddings)).

**Revert.** The first change to an entry stores its original text. Later hand edits made outside apex (since the last
snapshot) are kept when you restore an earlier version, and the restore also accepts the id the entry had before an
edit. Limit: a hand edit to an entity bullet changes the entry's id with no link to its history.

## Proposals

Changes that apex suggests (memory supersede or merge, route order, prompt or agent-append text, your own files such as
AGENTS.md and skills, maintenance thresholds) are kept as proposals with their evidence and a diff.

`workbench.autonomy` caps every row:

| Autonomy | What happens |
| --- | --- |
| `manual` | viewer only: nothing is applied |
| `supervised` (default) | you approve each proposal (`proposals.decide`) |
| `unattended` | a proposal applies alone, within its kind's ceiling and the daily cap |

Ceilings per kind, the highest mode a kind may reach before the autonomy cap:

| Kind | Ceiling | Notes |
| --- | --- | --- |
| memory | unattended | within `workbench.unattendedDailyCap` (default 3 a day) |
| route, prompt | unattended only with canary data and n ≥ 15; otherwise supervised | |
| user files (AGENTS.md, skills) | supervised | apex drafts; you apply |
| maintenance | supervised | |

Every apply stores a snapshot, so `proposals.revert` restores the previous state. Each applied change opens a **watch
window** of `workbench.watchDays` (default 7). The engine that decides and applies runs every 10 minutes.

**Producers.** Only route proposals are produced so far: from the swarm metrics, for the tiers the swarm uses,
deduplicated, and none for a tier that was rejected or reverted inside its watch window. Without canary data they stay
supervised. No producer exists yet for memory, learn or prompt proposals, so those kinds only appear when created by hand.

**Watch.** Inside the window, a route change is compared with live attempts from the swarm metrics ledger: the promoted
model's first-try interval against the displaced model over the same period. Only once the promoted model has 15 closed
attempts is it judged. When the displaced model has fewer than 15 attempts, the bar is frozen at proposal time instead.
A regression reverts an unattended apply automatically. A supervised apply is only marked "revert proposed" for you.
`manual` proposals are produced and watched, and a regression only marks them "revert proposed". Under `manual`, apex
never applies or reverts anything by itself. Memory, prompt, user-file and maintenance changes have no live check:
revert them from the Proposals tab when needed.

A memory change is not reverted over a later edit: if the entry was edited after the apply (from the Memory tab, by the librarian, a sync or by hand), `proposals.revert` is refused with the reason, the proposal stays applied, and an automatic revert becomes "revert proposed" for you. Restore the version you want from the entry's history instead.

**Notice.** An unattended apply or automatic revert leaves one quiet note in the newest root session of this project. The
text is also kept in the proposal's `reason`, so the Proposals tab shows what the person was told. Every change emits
`proposals.updated`.

## Voice (dictation and read-aloud)

Needs `workbench.enabled` and `voice.enabled`. The voice strip sits in the Desktop composer.

- **Dictation**: push to talk; the text goes into the composer. `voice.stt.model` names a transcription model OpenCode
  lists (`providerID/modelID`, e.g. `groq/whisper-large-v3-turbo`); unset, there is no dictation button. apex wraps the
  clip as WAV and posts it to OpenCode's transcription route; OpenCode holds the provider key, apex never sees it.
  **Consent is once per session and model**: the first clip asks (**Allow this session**); later clips do not. The reply
  waits up to 60 s. Clips are capped at 24 s (the plugin RPC's size); a longer `voice.maxSeconds` is clamped.
- **Reader controls**: while a reply is read, the icon next to the mic pauses and resumes it, and a small drawer above it
  shows the text, the progress, pause/resume and stop. On Linux, with text of the
  conversation selected, the icon reads only that text (without a selection, the last reply), and so does **Read selection
  aloud** in a message's right-click menu; **Read whole message aloud** reads all of it. apex asks the desktop for the
  selection (`wl-paste`, `xclip` or `xsel`) and ignores text from anywhere else. The desktop remembers a selection after it
  is gone from the screen: one the icon already read counts again for 2 minutes. These controls are in Spanish or English.
- **Read-aloud**: the **Read whole message aloud** item in an assistant message's menu, or the icon next to the mic in the composer. Code blocks are
  skipped. `voice.tts.model` names a speech model OpenCode lists (`providerID/modelID`, e.g. `openai/gpt-4o-mini-tts`);
  unset, there is no read-aloud button or menu item. OpenCode holds the key, apex never sees it. A model you run
  yourself works the same way once declared as an OpenCode provider (verified example:
  [CONFIG.md](CONFIG.md#self-hosted-speech-as-an-opencode-provider)).
  The text is redacted, sent as the plain cleaned text (pronunciation is the speech server's job) and cut into **parts**
  on sentence ends: 250 to 400 characters, one request each (see [CONFIG.md](CONFIG.md#dictation-and-read-aloud-with-a-model)).
  With `voice.tts.stream` (default `auto`, Linux) the window plays the whole read as one live stream (`voice.stream` gives a one-time
  loopback URL, `voice.streamState` tells where the sound is) and the sound starts while the first part is still being made;
  anything that cannot stream falls back to part by part by itself ([CONFIG.md](CONFIG.md#streaming-read-aloud)).
  Part by part, the GUI asks for part 0, plays it, and asks for the next part while the current one plays, so speech starts in seconds
  and does not wait for the whole reply. **Consent is once per session and model**: the first read asks (the form names
  the model and says the text is redacted); later reads in that session do not. The consent is kept until the plugin
  reloads. apex sends no language to the speech model (OpenCode's OpenAI-compatible route refuses it); pick a voice per
  language with `voice.tts.voices`. **No system voice, no fallback**: if the model does not read (none set, not
  connected, redaction off, refused, HTTP error, no answer within 60 s for a part), the strip shows the reason and
  nothing is spoken. A quota or rate limit that names a retry time rests the model until then. Stop ends the read: it
  stops the playing clip and calls `voice.stop`, which aborts the requests still in flight. A read expires after 10
  minutes; at most 8 reads are kept. The settings page takes the model as free text; the RPC `voice.models` lists the
  speech and transcription models OpenCode offers.
- **Retired in 2.4.27**: the dictation engines (Deepgram, OpenAI, local Whisper), the system voice, Piper, the
  OpenAI-compatible URL engine, the fallback list and the English respelling. See
  [CONFIG.md](CONFIG.md#retired-voice-keys-2427) for what to write instead.

## Voice call

A live voice conversation with a voice model, for the session on screen (Desktop only; the TUI is not wired yet). Off by default:
`voice.enabled` and `voice.call.enabled` (global config), and `workbench.enabled`.

- **Controls.** A phone icon in the composer toolbar, after the read-aloud icon and next to the mic, shown only when the call is
  configured and its model resolves. Press to call, press again to hang up. The drawer above the composer (same slot and frame as the
  read-aloud drawer) shows the state, the duration, the last line heard and said, mute / unmute and hang up; a failure reads there.
  Starting a call stops read-aloud; read-aloud does not start during one.
- **Where it connects.** `voice.call.model` is `providerID/modelID`, declared in the global `opencode.json` with a `realtime.protocol` of
  `openai-realtime` or `openai-live` (WebSocket). OpenCode's own voice broker (`/api/experimental/voice/session`) cannot serve this:
  for a keyless-protocol model it returns a bare URL without the model's headers, and GPT-Live is only brokered over WebRTC. So the daemon
  reads the entry itself (`settings.baseURL`, `headers.Authorization` with `{file:…}` / `{env:…}` substitution, or `settings.apiKey`) and
  connects with it. The key stays in the daemon: not in the window, replies, logs or apex's config. An `http` URL is accepted on loopback only.
- **Audio.** The window's capture API returns the clip only when it stops, so the daemon records (`parecord`) and plays (`pacat`) at
  24 kHz mono s16. Barge-in kills and restarts the player, dropping everything queued; the rest of the cut answer is ignored until the next
  one starts. Mute keeps sending silence. During the call the sound server's echo cancellation (WebRTC) sits between the default microphone and the default output, so speakers work; not with a Bluetooth output, nor when `voice.call.source` is set
  (`pactl load-module module-echo-cancel`, then `pactl list short sources`).
- **One call.** The voice server allows one session at a time; a second one is refused and shown as busy.
- **Delegation.** Realtime has one tool, `delegate(request)`; GPT-Live delegates with the user's words since the last delegation. The request
  is posted to the call's session as `[Voice call] …`, a user prompt (a busy session queues it). When the session settles (an `idle` entry,
  or an unchanged answer for 3 reads), its last answer, with code blocks removed and cut to about 150 words, is spoken. Anything the voice model
  says is only a prompt to that session: tools, approvals and permissions are the session's own.
- **The super-orchestrator** (`voice.call.brain`, default on; called the "brain" before 2.4.30). A second, fast model reads what you say and answers with JSON, `{say, do, then}`; apex carries the actions out and checks them. One model call per turn. It never has tools of its own.
  - *Session.* Hidden, archived (`metadata.apexCall`), deleted at the end. With OpenCode >= 2.6.0 and `experimental.no_project` on, it lives in a scratch folder (`POST /api/experimental/location/scratch`: 200 with the folder when the flag is on, 403 off, 404 on older servers), made once per OpenCode process and reused. Otherwise it lives in apex's helper folder.
  - *Opening.* It starts knowing the session you called from, your recent sessions, your ten most recent projects (`GET /api/project`, without archived ones and scratch folders) and a bounded text of memory (`<memory>`, about 2 000 characters: standing orders, preferences, what is known about the project; core/voice-call-memory.ts, same wiki, orders and filters as recall, redacted). Memory and projects are read together with the rest and the opening goes without them after 1.5 s. Memory module off: no `<memory>`. Lookups the brain can ask for: `models`, `sessions`, `projects`, `recall`, `look`.
  - *Risky orders.* `send`, `new_session` and an allowed `permission` are scanned by code (core/voice/risk.ts). A match goes to the session's advisor once (8 s). `OK`: carried out. An objection, no answer or no advisor: held, the brain gets `[held]` with the reason and asks you. apex keeps the exact order, and carries it out only when the brain confirms it by its id after your very next words, and they are a clear yes (`isYes`). In a plan step nobody spoke, so a held order waits. Ordinary orders never call the advisor. What the scan misses: paraphrases ("ship it", "get rid of it"), other languages, risk that lives in the context ("do the same as before"), text after the first 4 000 characters, refunds and invoices as such; and it over-flags nouns ("la compra").
  - *Learning.* At the end of a call with something said, the librarian gets the record through the same door as `memory.sources` ingest (`reviewText`): lines marked as machine-transcribed speech, treated as `[tool]` text (never as your own words), redacted and filtered like any other; `advisor.learn` off means nothing is sent.
  - *Permissions by voice.* A permission the session waits for is read to you and allowed only after your own clear yes; one a guard rule forces to ask is for the screen only.
- **Keyboard shortcut** (2.4.32). One key toggles: no call running → starts one; a call running (connecting too) → hangs it up.
  - *Session.* The last active one: the most recently updated root session (no parent, not archived, not apex's hidden ones: call brain, advisor, librarian, tour, forks; `GET /api/session?parentID=null&archived=false`). To work in another, say its name: the brain finds it. With no session at all the call still starts if the brain is on (it has no default session: work goes to a session you name or a new one in a folder from your projects); with no brain and no session the shortcut says so.
  - *No window.* A call started this way is not hung up when nobody polls `call.state` (the 15 s rule is for calls a window started). What bounds it: the silence hang-up (`voice.call.silenceSeconds`; 0 turns it off), the long-work hang-up (`voice.call.workMinutes`; 0 turns it off), the daemon's 55-minute limit (always armed, whatever those two say) and, if the daemon never does, a backstop in the plugin at 56 minutes. A window that opens, or is open, picks the call up and draws it on every session with mute and hang up: it hears the `call.changed` event (no polling while idle) and reads `call.state` on load and on each route change.
  - *Errors.* If the voice server is off or the model is not set up, the shortcut waits up to 8 s for the call to connect and shows the readable error as a desktop notification (Linux `notify-send`, macOS `osascript`, Windows PowerShell; plain stderr otherwise). Two quick presses never start two calls.
  - *`apex-call`.* The command the desktop runs (`bin/apex-call.mjs`, plain Node 18+ or Bun, no dependencies, about 0.14 s to run). It finds the running server in `<state>/opencode/service*.json` (the same record apex uses; the password stays in that file and is never printed), calls `call.toggle` and is silent on success. Exit codes: 0 done, 1 the call could not start or stop (reason shown), 2 no OpenCode running or no answer, 3 apex has no `call.toggle` (older than 2.4.32), 64 bad arguments. It never starts OpenCode. `apex-call --lang es` sets the language (default: `$LANG`). It needs apex loaded in the folder `$APEX_CALL_DIRECTORY` (default: your home).
  - *Installing the key.* OpenCode has no global shortcuts for plugins (checked in v2.6.6) and apex never listens to the keyboard: the desktop does. `/apex-call-shortcut install [keys]` (default `Meta+Shift+L`) shows what it will write and asks in a form; `remove` undoes it; `status` checks it. On Linux it writes `~/.local/bin/apex-call-launcher` (a small `sh` script with a stable path that finds the current apex each time: `$APEX_CALL_BIN`, a local folder, `apex-call` on PATH, then the newest `~/.cache/opencode/npm/opencode-apex@*`). On KDE Plasma 6 it also writes `<XDG data>/applications/apex-call.desktop` (`X-KDE-Shortcuts`, `X-KDE-GlobalAccel-CommandShortcut=true`), refreshes the cache with `kbuildsycoca6`, and registers the key with kglobalaccel's D-Bus methods `doRegister` and `setShortcut`; before that it asks `isGlobalShortcutAvailable` and refuses a key another shortcut already has. It never edits `kglobalshortcutsrc`. On GNOME, Plasma 5, macOS and Windows it writes nothing (GNOME and Plasma 5: only the launcher) and prints the exact manual steps.
- **RPC** (`apex-ui`): `call.status`, `call.start`, `call.state`, `call.mute`, `call.stop`, `call.toggle` `{ lang? }` → `{ ok, action: "started" | "stopped", sessionID?, title? }` or `{ error, code }` (codes: `off`, `no-session`, `starting`, a voice-config code, `connect`…). Event `call.changed`. Daemon: `/workbench/voice/call/*`.
- **Limits.** A window that stops asking for the state for 15 s hangs up a call that window started (not one from the shortcut), and so do a plugin reload and the daemon stopping. A call lasts at most 55 minutes.

## Recall embeddings

Wiki recall can rank entries by meaning as well as by words. It is experimental and off by default. The keys are in
[CONFIG.md](CONFIG.md#recall-embeddings): `advisor.learn.recall.embeddings.mode` (`off`, `shadow`, `hybrid`) and `.model`.

- **Install**: the local model (`multilingual-e5-small`, WASM, 384 dimensions) is installed into `<state>/apex/runtime/`
  and downloaded only once the mode is not `off`. The runtime is about 138 MiB, the model about 129 MiB. Every file is
  checked against its pinned size and sha256. The runtime is installed with
  `npm ci --ignore-scripts` from a pinned lockfile, so `npm` must be on the daemon's PATH. It was tested with npm 11;
  Debian's packaged npm 9.2 fails on the lockfile's local stubs (`Invalid comparator: file:./stubs/…`).
- **Budget**: the semantic query has 300 ms, for the whole call. The query never starts the daemon, so a cold daemon gives
  the lexical order for that turn. The lexical order is always the fallback. During a reindex a query waits for the batch
  in flight (at most 8 entries), so it can miss the 300 ms budget; the gate counts that as a timeout.
- **Shadow**: the semantic ranking is written to the recall ledger next to the lexical one. Nothing changes for the person.
- **Hybrid**: the two rankings are merged (reciprocal rank fusion) only while the gate passes.
- **The gate** (`memory.embeddings.eval`) reads the shadow rows and your labels, and it needs all of:
  - hybrid nDCG@3 at least 10 % above lexical;
  - p95 of the semantic queries at most 300 ms, timeouts and failures included;
  - at most 5 % of semantic queries failed or timed out;
  - at least 50 labelled deliveries;
  - no rise in stale deliveries (labelled irrelevant entries in the top three).
  A passed gate is kept for the same model and dimension, for 30 days, and only while the indexed entry count moved by 20 %
  or less. Any of those changes makes the hybrid order fall back to lexical.
- **Status and removal**: `memory.embeddings.status` reports the mode, the model and the index state. `memory.embeddings.remove`
  deletes the local runtime and the downloaded models. The index and the gate file stay. Set `mode` to `"off"` as well,
  or the next start installs the runtime again.
- **Labels**: `memory.label` (the Memory tab) is the person's label, and it beats a judge's. `scripts/recall-label.ts`
  builds a judge pack and is dry-run by default; no judge transport is wired, so it cannot send anything yet.
  `scripts/recall-eval.ts <cases.jsonl>` runs the same comparison offline on JSONL cases.
- **Known limits**: the eval measures only deliveries that were shown and labelled; an entry that was never delivered
  cannot be labelled. A wiki whose index payload is over about 900 KB is not indexed at all: this is logged once, and
  recall stays lexical.

## Several projects

Each open project reads its own `workbench.enabled` and settings.

- Its stuck-agent watcher sees only its own sessions, and `maint.*` answers for the caller's project.
- Memory and proposal updates reach every project's UI. Maintenance alerts reach only their own project.
- The proposals engine runs once per server, from its global store. It runs in the most recently opened project with the
  switch on, and moves to another such project when that one closes or turns the switch off.
- The usage rollup runs only while a project with the switch on keeps asking. It stops 30 minutes after the last request.

## Not in this build

- Proposal producers for memory, learn and prompt changes (see [Proposals](#proposals)).
- A judge transport for `scripts/recall-label.ts`.
- Remote embeddings: the recall model is local WASM only.
