# Changelog

All notable changes to `opencode-apex`. Format based on
[Keep a Changelog](https://keepachangelog.com/); versioning follows [SemVer](https://semver.org/).

## [2.5.14] — 2027-01-01

### Security

- **More ways to print OpenCode's server password now ask first.** When the password is in the environment, apex already asked before `env`, `printenv`, `set`, `export -p`, `declare -p` or a `cat` of `/proc/self/environ`. It now also asks before a bare `export`, `declare` or `typeset`, `ps e`, more readers and copiers (`sed`, `awk`, `xargs -a`, `cp` and others) on the `/proc/<pid>/environ` of any process, also when the process is a variable (`$PPID`), and inline code that takes the whole environment (`node -p process.env`, `print(os.environ)`). One variable, a copy written for a child (`env: process.env`, `{ ...process.env }`) or a plain search for that path (`rg /proc/self/environ src`) does not ask. As before, these checks catch mistakes; they are not a sandbox.

## [2.5.13] — 2027-01-01

### Fixed

- **Recall by meaning now works on a new machine.** With `advisor.learn.recall.embeddings.mode` on, apex asked you and downloaded the model, but never installed the runtime that runs it, so recall used keywords for ever. Now the first index update after your yes installs the runtime, downloads the model and builds the index, in the background: expect a few minutes; a slow connection may need an hour or more, and the model download goes on while bytes keep coming. It needs `npm` on the PATH. The same happens after `memory.embeddings.remove`, with the next new or changed wiki entry. A recall query still never installs or downloads anything. (#67)
- **If that first run fails, the log says why**: npm was not found, failed (with its exit code) or timed out, or the model download got no answer, was refused (with the HTTP status) or did not match the pinned build. An install that was cut half-way no longer counts as done, the daemon no longer exits for idleness in the middle of one, and two updates at once do not embed the same entries twice. (#67)
- **A daemon that cannot start is no longer launched on every prompt.** After a failed index update, or a failed check of whether the model is installed, apex waits 5 minutes before it tries again, as the warm-up already did, also if the wiki changes meanwhile. (#69)
- **A damaged model file no longer costs up to 178 MiB of reading on every prompt.** Once found damaged, it is not read again until it changes, or once more when the daemon restarts. Recall uses keywords, and the next index update that has entries to embed downloads the file again. (#68)

## [2.5.12] — 2027-01-01

### Fixed

- **Recall by meaning comes back after the daemon goes idle.** With `advisor.learn.recall.embeddings.mode` on, once the apex daemon had exited for idleness and the wiki had not changed, nothing started it again, so every prompt used keyword recall only. Now a recall query that finds no daemon starts it in the background and loads the model. That turn is not delayed and still uses keywords; a prompt a few seconds later ranks by meaning. If the daemon cannot start, it is not tried again for 5 minutes, and the daemon still exits when idle.
- **A recall query never downloads a model.** With an index on disk, a query with a missing or damaged model file (removed by hand, or right size and wrong sha256) fetched it again without asking. Recall queries now send `noFetch`, and the daemon answers `not-installed`: nothing is deleted or downloaded, and recall uses keywords. Index updates fetch the model as before. An older daemon still running (apex waits for a call to end before it replaces one) keeps the old behaviour until then.
- **The one log line of a failed semantic query is kept for a real failure.** A daemon that was not running, or still loading the model, used it up, so a later failure was never logged.

## [2.5.11] — 2027-01-01

### Security

- **An order of yours no longer stands when your "wait, no" was hidden behind another plugin's text.** Some plugins put their own text in front of what you type. If that made the message too long to show the advisor in full, apex counted it as read. Now the call is left to you, unless the whole message is one marked block with no room for words of yours. Long notices of that kind still do not get in the way of your orders.
- **More ways to print OpenCode's password ask first.** When the server's password is in its environment, a bare `set`, `declare -p`, `cat /proc/$$/environ` and `tr … < /proc/self/environ` now ask, as a bare `env` already did. `set -e`, `set -euo pipefail` and the like do not.

### Fixed

- **One very long paste no longer makes every later risky call ask you.** A message of more than 16,384 characters has no words the advisor can quote, but your orders in other messages count again.
- Checking a quote against a long message full of "no." takes far less time.

### Documentation

- [Who can authorise](docs/ADVISOR.md#who-can-authorise) now says it outright: a "wait, no" typed into a subagent from the terminal or a phone app does not end an approval you gave by answering a prompt. Typed in the main session, it does.

## [2.5.10] — 2027-01-01

### Security

- **The permission advisor counts as your authorisation only what you typed.** Until now every user message reached it as your words, in every release: a prompt sent by another plugin, an automation or the API, the voice agent's turns in a call, and what you quoted or pasted could all read as a yes to a permission. Now each message is split by author, as learning does since 2.5.6: `[user]` (you typed it), `[unmarked]` (may be yours), and `[event]` for the rest, which authorises nothing. See [who can authorise](docs/ADVISOR.md#who-can-authorise).
- **apex now knows what you typed from the window you typed it in.** Its part in OpenCode Desktop and Web tells apex on the server when you send the box (a fingerprint, never the text), and a message counts as yours only when both agree. This corrects 2.5.6, which said that Desktop and Web mark what you type: they write `agent`, `model` and `displayText` only on some messages, so most of yours went unrecognised, and any program can write the same keys, so a forged message could read as yours. Those keys now prove nothing. Learning uses the same result. What apex keeps is the message's ID and a keyed digest of the text as OpenCode stored it, never anything made from a text before a credential was taken out. **After updating, reload the window and press Enable when it asks about apex**; until then nothing you type is recognised and risky calls ask you, which apex tells you once. Messages from before this version stay `[unmarked]`, and so does what you type in the terminal client or on the phone.
- **A risky call needs your own words, and apex checks them.** To allow a call that destroys, publishes, deploys, uploads, touches credentials, writes to other people, changes something in another service or runs a download, the advisor must quote one or more whole sentences you typed, and apex looks them up in the session. A piece of a sentence does not count ("push to main" out of "don't push to main yet"), and a short answer ("yes", "sí, publícalo") counts only as the whole of your latest message: any later one not known to come from apex or an automation ends it. Text between quotation marks never counts. Without that the allow becomes a `defer`: the call is left to you, never denied, nothing is cached and no grant is made. What is risky is what the [risk classes](docs/SWARM.md#risk-classes) of 2.5.8 recognise, also those that only report or are `off`; `outside-project` and `mcp-unknown` need no quote. A risky allow cached by an older version is judged again. For these calls the advisor makes no grant, and one it made before no longer answers; yours do.
- **A comment attached to a message is no longer taken for your words.** Since 2.5.6 learning counted the comment on a quote, a file or a note as typed by you, but a window plugin can attach one with any text, such as that of an issue. Now it is `[unmarked]`.
- **You can take an order back.** Any later message, such as "wait, no", ends the reuse of an allow that rests on your words, unless apex or an automation is known to have sent it, and the advisor sees it after the order. If it could not be shown in full, the call is left to you.
- **New risk class `opencode-api`, which asks by default.** An agent that writes to OpenCode's own API, or reads its password, could send itself a message that looks typed by you, or answer a permission for you. Now such a call asks for every agent, also under a plain `shell: allow`, and the advisor needs your words to allow it: with `opencode_api`, `webfetch`, `curl`, `wget`, `httpie`, `opencode api` or inline code. It also covers driving OpenCode's own page in a browser, keys and clicks for the whole desktop (`xdotool type`, `ydotool`, `wtype`…), raw sockets that carry a request to it, the whole environment when the server's password is in it, and writes to OpenCode's database or to apex's record of what you typed. `swarm.safeDefaults: false` turns it off with the others, and then that record can be forged with no prompt. Reading the API or the database stays free, and so does any other page. What a script file does is not seen, and an agent with an unrestricted shell under your own user can be slowed down, not stopped: see [what can still be forged](docs/ADVISOR.md#who-can-authorise). This also asks for events an agent sends to apex's `events.ingest` and for every `opencode://` request from Code Mode that is not a GET; allow the ones you want by name in your global `opencode.json`, or set `risk.classes.opencode-api`. See [risk classes](docs/SWARM.md#risk-classes).
- **The butler of a voice call no longer takes another program's message for yours** in the recent conversation of a session.
- **No text can write a label.** `[user]` inside a message, a command, a tool's arguments, a plan, a session title, a card summary or a work agent's question reaches the advisor as `(user)`. A placeholder such as `{{processes}}` inside a command is no longer filled in.

### Changed

- **A `dd` that only reads no longer asks.** Without `of=`, without a redirect, and with nothing beside it in the call but commands that print, it only shows bytes. Every other `dd` still asks.
- **You answer every risky call that asks wherever apex cannot recognise what you type** (`rm -rf`, a `kill`, an MCP tool that writes, and a push, a publish or reading `.env` where your rules or a class ask): in the terminal client, on the phone, in a window where apex's part is not enabled, with `opencode run`, for what you say in a live voice call and, until the agent's next step, for a message sent while it works. Spoken approvals of a call keep working as before. Everyday work is still decided by the advisor. To stop being asked about one command, add an allow rule to your OpenCode permissions.
- **Your own answer to a prompt now counts for the next one of the same kind.** After you allow `rm -rf dist`, the advisor may allow another `rm` inside the project in the same session without asking you, until the next message to it or to one of its subagents, a "Deny", two hours or a restart. It still judges each call. Never for publishing, deploys, uploads, secrets, messages to other people or OpenCode itself, and only for answers given with the session open in Desktop or Web. See [who can authorise](docs/ADVISOR.md#who-can-authorise).
- When in doubt, the advisor is told to `defer` instead of denying. `/advisor-stats` counts a risky allow without your words as "left to you" too.
- **Automations and `opencode run` now get a deny for risky calls that the advisor used to allow.** Nothing there is recognised as typed by you, and with nobody to ask OpenCode turns the prompt into a deny. To let such a session run one command, add an allow rule of yours for that command to your global `opencode.json`.
- The advisor's session rotates once, since its instructions changed. If you replaced them with `advisor.system`, tell it about `quote` and `defer`: until then, every risky allow becomes a defer.

### Fixed

- **The permission advisor's authorisation rules hold up at the edges.** A follow-up sent by an agent to an existing subagent no longer ends your own answer to a prompt unless a window shows that subagent or vouches for the message. When an order follows a sentence ending in a negation, the advisor is told to quote both sentences together. A long notice from another plugin no longer blocks your order just because it was cut short in what the advisor read. The class `opencode-api` now also treats `export -p`, `declare -x` and reads of `/proc/<pid>/environ` like a bare `env` when the server's password is in its environment, and matching your quote no longer slows down quadratically on long messages.

## [2.5.9] — 2027-01-01

### Added

- **OpenCode Web with the voice call in a bar**, at `/room` under `voice.call.web.url` (for example `https://code.example.com/apex-call/room`), when that address and `voice.call.web.port` are set. The call button makes the call in the bar: no tab, no small window, and the call goes on while you change session or OpenCode reloads inside the page. Mute, hang up and "Keep the call" are then only in the bar, and the drawer keeps what is said. If the bar cannot make the call, it opens its tab as before. An optional rule for Caddy or Traefik makes the usual address open it, with plain OpenCode as the fallback when the daemon is down; the rule was not run in a real Caddy or Traefik. Not checked in Safari, Firefox or on a real phone. See [the docs](docs/WORKBENCH.md#opencode-web-with-the-call-in-a-bar).

### Changed

- **With `voice.call.web.url` and `.port` set, the daemon starts with apex and its port is open from then on**, not from the first call. Until there is a call it serves only the page with the bar, which has no secret.
- When the small window of a call closes before the call is in it, the page offers **Start call** again. Before, the call ended.

### Fixed

- **The call button was missing on phones and tablets.** OpenCode Web has no composer toolbar on a touch screen, so the button now has a row above the composer there.
- A call that had been connecting for long said "The call was cut" in its page even when it connected afterwards. The page now follows it.
- **A call in the browser no longer waits for ever on "Connecting…" because one message was lost.** The page repeats what the call needs to begin until it has begun, and what the daemon refused or did not answer is sent again. A call that still does not begin in 20 seconds says what was missing: the connection to the voice server, or its word that the call started.
- **Updating apex no longer cuts a voice call.** A newer apex used to replace the running daemon at once, also in the middle of a call of another OpenCode window; now it waits for the call to end.
- While one page holds a call, a request that does not say which page it comes from can no longer take the line.

## [2.5.8] — 2027-01-01

### Security

- **Approving a `webfetch` GET once no longer covers a POST.** Your "once" on a `webfetch` was remembered for every method to that origin. Now a GET or HEAD covers GET and HEAD, and any other method covers only itself. A grant of yours from before, with no method in it, counts as GET and HEAD. Entries you wrote in `grants.allow` still cover every method.
- **What the advisor allows is remembered for 24 hours, not 14 days.** The time counts from the first allow and using the grant does not extend it. Advisor grants already stored follow the same limit. When you approve the same thing yourself, the grant becomes yours and lasts `grants.ttlDays`.
- **A check that fails now asks.** An error while checking a shell command, a path outside the project or an MCP tool left the call allowed. Now it asks. The same holds for file reads and edits, `webfetch` and `artifact_publish` when the class that covers them asks.
- **Only your own `allow` switches a check off.** An `ask` or `deny` you wrote for a command used to make `swarm.safeDefaults` stand aside, so a repository's `opencode.json` that allowed it let it run unasked. Now it asks.
- **Destructive commands and piped downloads are seen in more spellings:** quoted or escaped (`"rm" -rf x`, `r\m -rf x`), with git's own options (`git -c k=v push --force`), behind `nice -19`, `env -u A`, `time -p`, `doas`, `pkexec`, `su -c`, `runuser` or `busybox`, with the program in any folder (`/opt/homebrew/bin/rm`), and `curl x | sh -e` or `bash -c "curl x | sh"`. Everything that asked in 2.5.5 still asks. A command longer than 64 KB, or nested beyond reason, asks.
- **With `advisor.evaluate: "all"`, an advisor allow no longer lifts a deny** of a guard rule or of an agent's lane, and the model is no longer asked about a call that is already denied.

### Added

- **Risk classes.** The calls that `swarm.safeDefaults` made ask are now named classes: `destructive-shell`, `remote-code`, `outside-project`, `mcp-write`, `mcp-unknown`. `risk.classes.<class>` in your global config says who answers each one: `advisor`, `person` or `off`. With `person`, neither the advisor, nor what it allowed before, nor the safe profile of `grants` answers for you: only your own approval of exactly the same request, also when OpenCode or a rule of yours already asked. What the advisor allows in `publish-push`, `deploy`, `upload-exfil`, `credentials` or `external-messaging` is for that one call. A repository cannot change it. The permission prompt and `/apex-guard` name the class. See [risk classes](docs/SWARM.md#risk-classes).
- **Six more classes in report mode:** `publish-push`, `deploy`, `upload-exfil`, `credentials`, `external-messaging` and `opaque-shell`. They change nothing; `/apex-risk` shows what they would have asked. They start asking only when you set them to `advisor` or `person`. The report keeps no command, path, address or input.
- **The advisor can leave a decision to you** (`defer`). The prompt appears with the advisor's reason, nothing is cached and no grant is made. It is told to defer messages, publishing and deploys that you did not ask for in the conversation. `/advisor-stats` counts these as "left to you".

### Changed

- **The advisor judges every ask of a risk class**, also for tools missing from `advisor.actions`, so an MCP tool no longer has to be listed by hand. `advisor.actions` still decides about the other asks.
- **The classes apply to every agent**, not only to the swarm's: also to agents a repository defines, and with `modules.swarm` off. The advisor and the librarian are left out, since apex already denies them everything outside their job; `apex-runner` and `apex-call`, left out before, are now judged too. In sessions with nobody to ask (automations), OpenCode turns an ask into a deny, so an agent outside the swarm can now be denied there. The same goes for programs that call `tools.run` with an agent whose permissions are a blanket allow: an MCP tool that writes, or whose verb is unknown, is now denied unless the advisor allows it. To let one command or tool through, allow it by name in your global `opencode.json`.
- `/apex-guard` labels these asks `risk <class>: …` instead of `swarm: …`, and the advisor's session rotates once because its instructions changed.

## [2.5.7] — 2027-01-01

### Changed

- **A call in the browser no longer hangs up without a warning.** At `voice.call.silenceSeconds` it plays a soft tone and asks "Are you there?"; the same time later another tone starts a countdown of up to 15 seconds; then it hangs up. The question is in the call's window, in the floating window and in the drawer of OpenCode, each with **Keep the call**; talking answers it too. The microphone is closed while a tone sounds. Long work (`voice.call.workMinutes`) gets the same two warnings before its limit. See [voice call in the browser](docs/WORKBENCH.md#voice-call-in-the-browser).
- **A call in the browser takes you back to OpenCode when it connects.** **Start call** opens the call in a small window, and the page it was pressed in closes once the call is on, so the browser shows the OpenCode tab again (checked in Chromium with OpenCode Web; in Firefox only with minimal pages that use the same headers and opening flags). If that window closes or fails before the call is in it, the line is free at once or the call is offered in the page again. The floating window that stays on top is now one press away, in **Keep on top**. Where the small window is blocked, and on phones, the call stays in the page, which says how to go back.

### Fixed

- **The OpenCode window says why a call in the browser ended**, also when its tab was hidden or another window read it first. It could say "The call was lost".
- The floating window stays open with the reason when a call ends by itself.

## [2.5.6] — 2026-12-31

### Changed

- **Unattended learning (`advisor.learn.autoApply: "wiki"`) writes much less, and only to the log.** Alone, apex now writes only what rests on your own words, a lesson, a correction or a preference, and each write also needs the judge's yes (at most 10 a day). **What only an agent vouches for is no longer written alone, at any level**: in a replay of 463 real proposals, you had already rejected 6 of the 7 such facts it would have written. Entity pages, your profile, `skill.suggest`, items from documents and what only a `[tool]` line shows used to be written and now wait for you.
- **A keyword check now makes lessons about permissions, credentials, publishing, deletion or autonomy wait for you at every level of `advisor.learn.autoApply`**, the default `quoted` included, in English or Spanish, even in your own words (names such as `GITHUB_TOKEN`, `DB_PASSWORD` or `clientSecret` included). Before, `quoted` saved such a lesson when it quoted you. The check is wide on purpose, so expect more in `/learn-pending`, but it is a list of words and phrases: it can miss a phrasing it does not know.
- **A quote of yours no longer vouches for text you did not say.** When most of the words of a lesson's title and body are not in your own messages, it waits for you, at every level. Words are compared as written and the librarian writes in English, so lessons from messages in another language almost always wait. **Expect very few notes saved alone**: in a replay of 477 real proposals of a Spanish-speaking user, all of them would now wait. Approve them with `/learn-pending`.
- **`autonomy: "unattended"` no longer switches unattended learning on.** It gives `advisor.learn.autoApply: "quoted"` (before: `"wiki"`); `"wiki"` is reached only by writing that key.
- **The librarian keeps less**: no status, product requests, unconfirmed guesses or what the code already shows, and no rule or wish of yours taken from an agent's line. Its session rotates once, since its prompt changed.

### Added

- **A judge for unattended writes.** One short generation on the fast tier, with the item, its place in the conversation (without `[event]` or `[unmarked]` lines), the closest memory entries and your standing orders, all redacted. It holds a request about the work at hand worded as a lasting preference, and any claim beyond the evidence. It fails closed: an error, a timeout, a malformed answer, text that tries to talk to it or any doubt leaves the item waiting. Its calls are counted when made, under a file lock, at most 10 a day; when the count cannot be read or locked, the item waits. Its decision and reason, or the rule that made an item wait, show in `/learn-show`, the approval form and the Proposals tab.
- `scripts/learn-replay.ts`: replays past proposals through the same code and reports what would have been written alone. It reads the proposals, the memory and the sessions, and changes none of them.

### Fixed

- **Learning took other people's words for yours**, at the default level too. The voice agent's turns in a call transcript (`[Voice delta]`), messages other plugins, automations or API calls send, the passages you quote with `>`, fenced blocks and pasted logs reached the librarian as `[user]` lines, so they could be saved as if you had said them. OpenCode does not mark a prompt you typed, so a message now counts as yours only when it carries the keys OpenCode Desktop writes on a typed prompt, and no other. What you type in the terminal client or with `opencode run`, and your turns in a voice call, carry no such key: learning still reads them, as `[unmarked]` lines, and proposes from them, but what rests on them is never saved alone. A metadata key apex does not know is named once in the plugin log. The quote itself, not the rest of its line, must now be about the item.
- The daily learning pass could cut a conversation in the middle of a line, and the rest of that line could then read as your own words. It now starts at a whole line. A line break in a tool's name could do the same; the name is now one short piece of text.
- At `wiki`, a `correction` with the same title as a log entry was discarded as a duplicate of the entry it corrects. It now waits for you.

## [2.5.5] — 2026-12-31

### Added

- **Voice calls in the browser** (`voice.call.web.enabled`, off by default). The call button of OpenCode Web opens a call page that is the microphone and the speaker of the call, with a floating window in Chrome and Edge (state, what was heard and said, level, mute, hang up) that stays on top while you work. OpenCode brokers the call over WebRTC, so no key reaches the browser. The Desktop app keeps its own call and gets **In the browser** in the call menu. `voice.call.web.url` and `voice.call.web.port` serve the page behind a reverse proxy when the browser is on another computer. All three are read from the global config only. See [voice call in the browser](docs/WORKBENCH.md#voice-call-in-the-browser).

### Changed

- **GPT-Live calls, every kind:** when the voice server sends its own reading of a request (`delegation.x_task`) and your transcribed words are missing, that reading is used, marked as not your own words. When it says that you interrupted its voice, the call goes back to listening at once.

## [2.5.4] — 2026-12-31

### Changed

- **apex counts repeats itself, and folds them.** A learned item whose title shares at least 60% of its words with a proposal still waiting is no longer a new row: apex adds the session and the date to the waiting one (the reply says `seen again`). Only items of the same type fold, a skill that already waits is folded before the skill threshold (so it does not use up the pass or the waiting skills), an `update` of a skill folds only into the same update (same skill, same text), and a `correction` is never folded. Negation and order words (not, no, never, without, before, after, sin, nunca, antes, después) are kept, and titles that differ in them never match, so "Do not use X" does not fold into "Use X". Each learning pass carries up to 8 lines such as `Seen before: "<title>" ×4 · 3 sessions · 12-02..12-28 · skill rejected 12-20` (about 800 characters at most): occurrences, distinct sessions, first and last date and your rejection, which marks the line but is not counted. `/learn-show` shows the count, and archived proposals still count toward it and toward the skill threshold. The librarian skips duplicates again.
- **A skill now has a threshold in code.** A skill `create` needs 3 occurrences in at least 2 sessions (this one included) and no rejected skill on the same title; at most 1 skill per pass and 3 skill proposals waiting. Below that it is kept as a lesson, with the reason in its note and one plugin-log line. Discards no longer count toward the 5 items of a pass (10 in all).
- **The librarian's type rules were rewritten** (4,812 characters, from 4,779): a lesson stays a lesson however often seen; a skill is a multi-step procedure that worked, proposed only when the run without it wasted work (a wrong turn, a correction, or two or more failed tries; one retry is not proof); its title is its trigger; a rule its success or safety depends on goes into its body and stays a lesson too; an update carries the full corrected body; changes to curated skills and advice about model, effort, machine, environment or time of day are `skill.suggest`, never a skill body. The librarian's session rotates once, since its prompt changed.
- **Learning passes list the related skills.** Learned ones with uses, last use and path, curated ones marked `curated`. The librarian may now read the learned skills folder and each project's learned skills (`<config>/project/<id>/skills/learned-…` only; also in the guard's built-in rules), and an `update` of a skill that does not exist is rejected, at the pass and at approval: it no longer creates one. Where the updated skill lives is settled once, when the update is recorded, so the approval writes to the same folder.
- **`/learn-pending` is ranked**: skills first, then the items seen in the most sessions, then the most recently seen, and it says how many it shows of how many wait.
- **The nightly pass catches up.** Its last run is kept in `<state>/apex/learn/nightly.json` instead of in memory: a cron time missed while the computer was off runs once at the next start, never once per missed night and never twice across OpenCode windows, and the log line says `catch-up`. The daily pass already caught up; its log line now says so too.

### Added

- **Learn proposals in the workbench.** The Proposals tab now lists the learn proposals waiting for you (`learn.list`), all of them, ranked as `/learn-pending` ranks them, with type, title, sightings (times, sessions, first and last date) and the body on **Show**. **Approve** and **Reject** go through the learn controller (`learn.decide`), as `/learn-approve <id>` and `/learn-reject <id>` do. Before, the tab read only the workbench's own store, so learn proposals never showed. Its loading, error and empty states are lines of their own. The terminal tab has the same list (`l` switches it with the workbench changes).
- **A notification when learning leaves proposals.** A learning pass that adds pending proposals sends `learn.pending` with counts only (new, skills, waiting in all; never a title or a body). The Desktop and Web window shows one system notification, "N new learn proposals (K skills)", in English or Spanish; clicking it opens the Proposals tab. At most one every 30 minutes; what arrives meanwhile is added up.
- **Expiry of the approval queue.** A waiting proposal not seen again for 30 days moves to `<state>/apex/learn/proposals-archive.json` (never deleted), with one plugin-log line; `/learn-pending` shows how many expired and how many are archived, and `/learn-pending restore <id|all>` brings them back, each id once. It runs at every learning pass, at the nightly pass and at `/learn-pending`. A damaged archive file is kept aside as `proposals-archive.json.corrupt` and never written over; expiry and restore wait until it is repaired.
- **Rejected learn items are logged.** Each item `apex_librarian_learn` rejects writes one plugin-log line, `[apex.learn] item rejected:` with the requestID, type, title (up to 80 characters) and reason; a secret rejection also names the fields that held it, and a secret in the title shows as its kind only (`[secret:github-pat]`), never as a marker that can be reversed. The body and evidence are never logged.

## [2.5.3] — 2026-12-31

### Security

- **An advisor verdict no longer covers other arguments of the same tool.** The advisor's cache key had only the agent, the action and the resources, but some requests carry what decides the verdict in their metadata. So for 10 minutes one allow was reused for any arguments: for an MCP tool such as `beeper_send_message` or `browse_eval` (OpenCode asks with `resources: ["*"]` and the arguments in `metadata.input`), any recipient, text or code; for a Code Mode `fetch`, a POST after a GET allow to the same URL; for `opencode_session_prompt`, any text to the same session. Now a digest of the request's metadata joins the key (stable JSON with sorted keys, full SHA-256) for:
  - any request whose resources are empty or only `*` (every MCP tool, `handoff`);
  - `webfetch`, `opencode_api`, `opencode_session_prompt`, `opencode_session_create` and `artifact_publish`.

  A verdict then covers only calls with the same metadata. OpenCode does not put everything in it: a `fetch` body and headers are never there, so a POST allow to a URL still covers any POST body to it for 10 minutes; an `opencode_api` body appears only as a 500-character preview; `artifact_publish` carries the title and target, not the content. Neither the cache nor the audit log keeps the metadata (the audit keeps the action, the resources, the verdict and the reason); the arguments still reach the advisor's session in the activity it reads. Other requests (shell, files) keep their key, so their cached verdicts stay valid. Expired entries are now dropped from the stored cache when it is read or written; before, it was never pruned. The same fault in grants is closed too: a grant made from an advisor `webfetch` allow (`grants.fromAdvisor`, on by default) covered the whole origin for any method, for 14 days. Now it carries the method: a GET or HEAD allow covers only GET and HEAD to that origin, and a POST, PUT, PATCH or DELETE allow creates no grant, so each such call goes to the advisor or to you. An advisor grant stored by 2.5.2 has no method and counts as GET/HEAD. A grant you approve yourself covers any method, as before. MCP tools and the other actions above never get a grant.

## [2.5.2] — 2026-12-30

The swarm's statistics now measure what their design says, and the swarm's prompts close the gaps the corrected numbers point at. It needs OpenCode 2.7.0 or later, as 2.5.0 does. After the update, OpenCode Desktop and Web ask once to enable the apex GUI plugin again, because its version changed.

### Fixed

- **Swarm statistics: a subagent could be recorded on the wrong delegation.** OpenCode puts a line of its own before the brief, so apex never found the `[step N]` mark on the first line and paired each new subagent with the oldest waiting delegation; one delegation that never got a subagent shifted every later one in that process, in the ledger and in the plan list. Now:
  - the mark is found within the first lines of the brief;
  - when apex maps an unmarked delegation to a step, it writes the mark into the brief, for a native `subagent` call as for a fan-out one;
  - an unmarked subagent is paired only when a single fresh delegation waits;
  - a `subagent` or `apex_agent` call that fails closes its attempt at once, and a delegation that never gets a subagent leaves the queue after 10 minutes, closed `interrupted`.

  Attempts whose record shows that fault (linked late, a role other than the one asked for, or a class that does not fit the role) are left out of every first-try figure and counted apart. A swap between two delegations of the same role linked close together leaves no trace and stays in.
- **First-try no longer counts "nobody judged it" as a failure.** An attempt with no `verified` note is unjudged: left out of the figure everywhere, and shown as its own count in the advice and in `/apex-swarm stats`, and marked on case cards. The workbench's window and panel print the rate over judged attempts only; the count is in its API. An attempt that failed and was then delivered, or was marked `verified: false` and later `true`, is no longer first-try in the figures. A case card does not read that history yet and can still say first try.
- **A failure is charged to the member that started the attempt**, not to the model it was escalated to. When exploration picked the model, that is the explored model.
- **A review's verdict counts on the reviewed step**, and every verdict is kept: a later go no longer overwrites a no-go. A reviewer has no first-try of its own. Its line shows its reviews with their time and cost, and how many of its verdicts were go and how many were no-go.
- **A report that quotes another session's id** no longer changes that session's plan step, and the last `VERDICT:` line of a report is the one read.
- **Plans that reuse step numbers** no longer mix their attempts with an earlier plan's.
- **A message sent while a subagent is still working** no longer counts against its first-try.
- **Minutes:** the median in `/apex-swarm stats` and the p50 in the advice are the subagent's own minutes, from its start to its first report (a NEEDS included). Calibration, case cards and the workbench keep the step's clock.
- **The sweep of attempts left open** no longer closes those of another OpenCode process that is still running.
- **`apex_stats`:** the swarm sentence says what it counts, and the first-try figure is computed from the ledger, with its unjudged and flagged counts. `repicks` and `tierSwitches` are gone from the output: they counted plugin loads, not decisions.
- **Workbench:** the usage view and the proposals' watch count judged attempts only, as the advice does. The usage rollup is rebuilt once after the update.

### Changed

- **`apex_swarm_advice`:**
  - reads the last 30 days and says so;
  - leans towards a member only when the data separates it from the next one;
  - lists members with few attempts after the others;
  - shows each member's unjudged attempts and NEEDS;
  - for reviews, shows how many reviewed steps were accepted at first review and the median round of a go;
  - counts on a line of their own the attempts left out for the pairing fault.
- **Swarm prompts:**
  - The brief tags each fact as checked or unchecked, says where its check runs, and lists every cause or finding a fix must close.
  - The fixer re-reads the brief before reporting and looks for a second site of the same fault. It never leaves a failing test in a tree where a full run may be under way.
  - A review brief holds the exact change, the requirement, the checks run and what was not tested. It never gives an opinion of the work. The reviewer first checks that what it received is the change, and asks instead of approving what it could not see.
  - Advice that is not a review (design, diagnosis) ends without a `VERDICT` line.
  - Explore cites a line number only for a line it read in that session, with a few of its words.
  - A step is closed with `verified: true` only after the orchestrator's own run of its check. One step is one deliverable by one specialist.
  - The project's checks run on a tree nobody is writing to, in CI's conditions.

### Added

- **Swarm ledger fields:**
  - open row: `planGen`, `role`, `requestedModel`;
  - close row: `memberMin`;
  - correction row: `phase`;
  - note row: `review` (verdict, blockers, reviewer, round);
  - a `baseline` row when the tiers are saved, so the advice can count each member's attempts since then.

  A case card's id now includes the plan generation, and a card can say `unjudged`. Rows written by earlier versions still load.
- **`/apex-swarm stats`:** an unjudged column, and a line counting the attempts left out.
- **Workbench API:** `usage.models` rows may carry `unjudged`: the attempts left out of the first-try rate (nobody judged them, their record is flagged, or they are reviews).
- **Recall ledger:** a row says when it is the first after a new state (`reset: "start"`) or after a compaction (`reset: "compaction"`), so repeats caused by a restart can be told from the intended ones.

See [docs/SWARM.md](docs/SWARM.md) and [docs/design/METRICS.md](docs/design/METRICS.md).

## [2.5.1] — 2026-12-30

Remote machines are on by default and their panel edits their setup; the settings page gains a search field and a Machines group; the advisor's action list takes patterns. It needs OpenCode 2.7.0 or later, as 2.5.0 does.

### Changed

- **Remote machines are on by default** (`modules.machines`; still experimental). apex writes `experimental.machines: true` to the global `opencode.json` once, at idle, and only when no source sets the flag, the host is OpenCode 2.7.0 or newer, the run is not in CI, and the file exists and can be written. `/apex-flags undo` takes it back; `modules.machines: false` turns the module off. The door stays off by default and Destroy still asks.
- **`advisor.actions` takes patterns.** `*` stands for any run of characters (`browse_*`); exact names work as before and an empty list still means every tool. An entry written before 2.5.1 that holds a literal `*` is a pattern now.
- **Plan panel:** visual polish of the header, the steps and their texts; the header also fits a narrow panel.

### Added

- **Machines panel: the Setup view** (Desktop and Web; global config only). Providers with their steps in order, machines with their provider and variables, and which credentials each machine may receive (`cred.env.machines`). Every change is shown in a review card and written only after you confirm it; the card expires after 2 minutes. A value under a key that looks like a secret is refused unless it is a reference (`{{cred.NAME}}` or `{{env.NAME}}`); the panel never shows a secret or the door's token. A refusal names the field and the reason, and a removal that something still uses says what uses it and what to do first.
- **Machines panel: a detail per machine and the door.** Press a machine's name for its options: the provider of its first start, Rejoin, the worker version and Force for an update, and the names of the variables it receives. While `machines.door.enabled` is on, the panel shows the door's state and starts or stops it (Start asks first); rotating stays with `apex_machine_door`.
- **Settings page: a search field** over names, keys and help. It draws at most 40 rows and then says how many more match.
- **Settings page: a Machines group**, and every group folds.
- **A record of permission requests** (`permission-record.jsonl`, next to `apex-stats.json`, at most about 2,000 lines). For each request OpenCode shows you: the action, the kind of session, apex's reason for leaving it to you, how it ended (`once`, `always`, `reject`, or `gone` when apex infers that it was dropped) and in how many milliseconds. Names and numbers only: no command, path or prompt text. `apex_stats` summarises it. See "Who answered a request" in docs/ADVISOR.md.

### Fixed

- **Settings page: a field could start with another setting's text.** OpenCode hands a plugin's text fields back in the order they were created, with the text they had. After a plugin reload (saving the config is one) a field could come back with another setting's text and count as a change you never made, and Discard did not clear it. Each field now starts from its own value; the same holds for the fields of the machines panel and the workbench. And after an Apply that does not reload the plugin (the personal scope, for example), the applied field could keep its old text and offer to revert what was just saved; a field nobody typed in now follows the saved value.
- **Settings page:** the search index is built when the settings load, not on the first key; a script error while the page draws now shows its text with a Retry button instead of OpenCode's general error card.
- **Workbench and machines panel:** text fields take focus and text.
- **Machines Setup view:** saving a provider after adding a variable was refused as invalid. The edit rules now accept every step key the runtime reads (`capture`, `detach`, `log`, `expect`, and the optional mark `{{x?}}`).

See [docs/MACHINES.md](docs/MACHINES.md#the-panel), [docs/SETTINGS.md](docs/SETTINGS.md) and [docs/ADVISOR.md](docs/ADVISOR.md).
## [2.5.0] — 2026-12-29

The first stable release of the 2.5 line. It needs OpenCode 2.7.0 or later; on OpenCode 2.6, pin `opencode-apex@2.4.45`, the last release for it. The defaults that changed since 2.4 are listed under the 2.5.0-beta headings below and in docs/MIGRATION-2.5.md.

- With everything of 2.4.45: the microphone of a voice call ends with the call, also when apex is killed during it.

### Changed

- **OpenCode 2.7.0 is the floor.** `engines.opencode` and apex's own minimum are 2.7.0. An older OpenCode gets one warning at load and is not supported. A feature that the host lacks still turns itself off with one log line; the rest keeps working.
- **Project ids follow OpenCode 2.7.** OpenCode 2.7 gives a git project a new id, a hash of its normalized remote. apex moves the per-project files to the new id once: the personal layer folder (`apex.jsonc`, skills) and the grants file. This runs at startup and when OpenCode reports the change (`worktree.resolved`). A file moves only when the old one exists and the new one does not; nothing is deleted or overwritten, and a second run finds nothing left to move. An archived project pairs with the live git project at the same folder; a folder with two live candidates, or one that is not in git, is left alone.
- **CI checks against OpenCode 2.7.0 and latest.** The host-matrix job typechecks the server code and the TUI client against `@opencode/plugin` 2.7.0 and against the latest release; `latest` may fail without blocking.
- **Plan panel: Detail button and file path.** The Desktop plan panel shows the plan's detail file path under the header. The Detail button reads that file (`plan.detail`) and shows it as Markdown; Reload reads it again, and an open detail follows the file when it is written again.

### Removed

- **`cred.env.mirror` is retired.** OpenCode 2.7.0 removed its env secret table, so the option does nothing and nothing is copied into OpenCode's database any more. A config that still has the key gets one warning at load and the key is ignored; you can remove it.
- **Compatibility code for OpenCode older than 2.7.0** is gone: the cancel-quiet check for 2.6.4 (`jobCancelIsQuiet`), and the reads of `experimental.subagent_join`, `compaction_jobs`, `idle_compaction` and `env_secrets`, which OpenCode 2.7.0 does not read. apex no longer reads or writes them. The voice butler's scratch folder route is gone too.

### Added (experimental, machines)
- **Worker from ree, with its update protocol.** The machines' worker is apex's (version 0.2.2, `machines/worker`). `apex_machine_update` updates one machine's worker to a version, or every online machine with `all: true`. A host that runs ree's worker with `--auto-update` moves to apex's worker when its update source offers a newer version, as apex's door does.
- **The door** (`machines.door`, off by default; `door.enabled` needed to start it). It gives the worker and a join string to machines that cannot reach this computer. `apex_machine_door` shows its status and, for the build agent, starts, stops and rotates it. The token is kept in the credentials store as `apex-machines-door` and is never returned by a tool. It guards only `/ree/worker-id.sh` and `/ree/join`: the worker and its manifest are public, and the scripts carry no token. The door ends with its daemon and comes back on the same port after a crash. `fixed` and `open` choose which names may be fixed, and whether any host may join without a token. Through the door only the machine link reaches the server, as one checked WebSocket opening, with limits on connections and links. It speaks plain HTTP: put https in front of it (`publicUrl`).
- **`apex-machines`**, a command line over the same manager: `list`, `up`, `suspend`, `destroy`, `update`, `door status|stop`, `worker version|path`. It never opens the credentials store. The configured login (password and username) goes only to a `--server` of the same origin as `machines.server.url`, or, with no `machines.server.url`, to a loopback `--server`. Other `--server` URLs get only `OPENCODE_SERVER_PASSWORD`.
- **Configuration in the `machines` block** of the global apex config: `server`, `providers`, `environments`, `worker`, `door`, `confirmDestroy`. `machines.configFile` and `apex-machines.json` are retired: the file is ignored, with one warning.
- **A configurable worker** (`machines.worker`): the bundled one, a file on this computer, or a download that must match its SHA-256.
- **`apex_machine_up` takes `provider`** for one start; the machine keeps the provider it was created with.
- **A runtime check:** the worker and the door's script need Node 22 or newer, or Bun. Without one the worker refuses with exit code 2, and the script stops before it installs anything.
- **The `apex-machines` skill** lists all six tools, the rules that protect the person, the runtime requirement, and two references: how to write a provider and how to operate the door.
- **A tour step** for machines, named only (`/apex-tour machines`; not in the whole tour): it explains the module and how to turn it on. With the module on, it only lists the machines.
- **A Machines panel** in OpenCode Desktop and Web, and a page in the TUI (`/apex-machines`): each machine with its phase, whether it is online and its worker version, and Up, Suspend, Update worker and Destroy. Destroy asks once, and the server holds it for 2 minutes. The panel is there only while the module is on, and it never carries binding values, join strings or tokens.

See [docs/MACHINES.md](docs/MACHINES.md) and [docs/MIGRATION-2.5.md](docs/MIGRATION-2.5.md#remote-machines-from-24-or-ree).

## [2.5.0-beta.6] — 2026-12-28

Brings everything of 2.4.42, 2.4.43 and 2.4.44 into the 2.5 line. The 2.5 defaults stay as they are (docs/design/DEFAULTS-2.5.md; the migration is in docs/MIGRATION-2.5.md). Changes to the 2.5 line itself:

- Hex tuning and apex's own dictation are gone (2.4.42): `hexTuning.*`, `voice.stt.*` and `voice.maxSeconds` are retired and do nothing; `docs/HEX.md` is removed.
- `modules.ui` and `modules.agentRequest` stay on by default, as in 2.5.0-beta.5.
- `memory.import.claude.enabled` is off by default again. It was on in 2.5.0-beta.1 to beta.5; a value you wrote (`true` or `false`) keeps its meaning, and an install that never wrote it turns off on upgrade.
- The stuck-job watcher no longer cancels a shell, Code Mode script or media job for silence alone: without a child session it only reports it to you, and not at all while its session runs a tool; a child with its own running shell or script is not treated as silent. Fixes a false cancel of a long-running script.
- The stuck-session watcher leaves a root session alone when the person wrote in it during the last 5 minutes, as it already did for children. A child with its own running shell, script or media job that goes busy-silent is only reported: an interrupt would cancel its subagent job.
- A written `advisor.learn.wiki.dir`, or memory sync configured (`memorySync.repo`, or `modules.memorySync: true`), keeps the memory in apex's folder when that folder is empty (new, or not pulled yet), so a second machine does not replace the wiki. A true new install with nothing written still gets OpenCode's folder.
- `projectConfig.trust: "ask"` with no way to ask (a headless run, CI): a repository's apex settings do not count, with one log line. `"always"` in your global config restores 2.4.

### Added (experimental)
- **Remote machines** (`modules.machines`, off by default; needs OpenCode's `machines` flag too): four tools, `apex_machine_list`, `apex_machine_up`, `apex_machine_suspend` and `apex_machine_destroy`, that start, suspend and destroy the environments of a machines file, plus a prompt line for the agents that search and a skill, `apex-machines`. Destroying asks the person first (`machines.confirmDestroy`). Unofficial, tested with a simulated host only. See [docs/MACHINES.md](docs/MACHINES.md).
  - Only the main agent may start, suspend or destroy a machine by default (`build`, and agents that are not swarm roles); every agent may list them. A permission rule of yours still decides.
  - The state lives in apex's state folder, never in the config folder. A machine is written down before it is created and after every step, so a failed or interrupted start never leaves a billed machine out of the list, as long as the step captures its id. An operation begun on another computer holds its machine until its time limit.
  - No tool answer, error or log quotes a value a provider returned.

### Defaults of the 2.5 line
- **A new install keeps its memory in OpenCode's folder.** With no `memory.store` written and no apex memory yet, the store is `opencode` (`NEW_INSTALL_STORE`, `core/memory-home.ts`). A value you wrote, or apex memory that already exists, keeps apex's folder; nothing moves on upgrade.
- **The automations bridge (`modules.automations`) is off by default.** Without it no `apex` MCP server is added: automations whose trigger is an `apex` event do not fire, and the plan and workbench views inside the chat are not served. Webhooks and callbacks work as before. Existing automations on `apex` get the notice once each time OpenCode starts. A written `true` or `false` wins. Turn it on in the settings page or with `{ "modules": { "automations": true } }`.
- **Recall embeddings default to `hs-embed-1`** (`advisor.learn.recall.embeddings.model`; the mode stays `off`, so nothing is downloaded). A 2.4 config that set a `mode` and no `model` keeps `multilingual-e5-small`, the model its index was built with.
- **`autonomy` no longer touches `maintenance.stuck.gate`.** The table forced `earned` at every level; with the 2.5 default `open`, `autonomy: "unattended"` would have made the watcher do less than leaving it unset. The gate keeps its own default or written value.

### Security
- With everything of the 2.4.43 security fix. The betas needed it more: `cred.env.inject` is on by default since 2.5.0-beta.1, so with `cred.kdbx.enabled` on, 2.5.0-beta.1 to beta.5 also sent your stored secrets to commands on another machine.

## [2.4.45] — 2026-12-29

The microphone of a voice call can no longer outlive the call.

### Fixed

- A call's microphone and voice programs (`parecord`, `pacat`) end with the process that started them, also when it is killed: the daemon, or the call helper the Desktop app runs. Before, a killed parent left a recorder running. They now run under a small `sh` that kills them when the parent goes, and stopping a call kills their whole process group at once. Windows has neither program and starts them as before.
- The echo cancellation a killed call left in the sound server is removed at the next call, also when that call uses a microphone set by hand.
- The tests end the fake recorders they start, fail when one is left, and `scripts/test-isolated.sh` ends what a suite left with its folder in the command line.

## [2.4.44] — 2026-12-29

**If you installed 2.4.43, update:** its Live output panel stops drawing in Desktop and OpenCode Web.

### Fixed
- **Live output drew an error instead of the output (2.4.43).** The "Follow newest" button read its saved choice, and OpenCode gives `null`, not `undefined`, for a choice never made. The panel failed as soon as there was a command to show.
- **In OpenCode Web, and in Desktop with a remote server, five parts of apex did not load:** credential dialogs, plan panel, voice call, workbench and Live output. A plugin that comes from a server may only listen to the events of that server, and apex asked for those of every server. It now takes its own when the others are refused. Before, a credential request made from the browser found no window to answer it.
- **The voice call button no longer shows in a browser** when the call would have to be made there: the helper that holds the microphone is a program of your computer, which a browser cannot run. It still shows for a server that makes the call itself (`voice.call.desktop.enabled: false`).
- **One notice for all the parts that did not load, with the reason.** There was one notice for each, without a reason, and only the last three could be seen.
- The "Follow newest" button tells screen readers whether it is on, off or paused.

### Added
- `scripts/web-serve.ts`: an isolated OpenCode with this checkout, a fake model that runs the tool you ask for and a throwaway credential store, to look at the window half in a browser before a release.

## [2.4.43] — 2026-12-28

Two fixes only: stored secrets no longer reach other machines, and the Live output panel stops taking your place.

### Security
- **Stored secrets no longer reach other machines by default.** Since 2.4.14, `cred.env.inject` (opt-in, off by default) put every entry with an `apex:env` field into the environment of each agent shell command. OpenCode runs a command on another machine with that machine's own environment, and apex's variables went with it: a command whose `workdir` named another machine (`gpu:~/x`), or a command after the session was moved there with `cd`, received your stored secrets. This applies to 2.4.14 through 2.4.42, wherever `cred.env.inject` was on. From this version a command receives a stored variable only when it runs on this computer, or on a machine that `cred.env.machines` lists for it (global config only). A session moved with `cd` gets nothing, because apex cannot read the machine's name from it. A command that mentions a variable it did not get is told so, by name, in its result. If you turned `cred.env.inject` on, list only machines you control, and rotate any secret that reached a machine you do not control.
- `cred.env.machines` is a new key (`{}` by default). The settings page and `docs/CRED.md` describe it.

### Live output: it no longer covers another panel or switches the command you read
- **A new command no longer moves you.** The Desktop panel and the TUI page used to take the focus, select their own tab and show the command that just started, even when you were reading another panel or another command. Now with `shell.liveOutput.autoOpen` the panel comes up once per session: on screen when the side region is closed (in a narrow window, in the background), as a background tab when the region is open and our tab is not listed, never over another panel, and not again for that session after you close it in Desktop. The TUI adds it only when no other panel is open, without taking the focus.
- **Follow newest** (`shell.liveOutput.follow`, on by default): while the panel is on screen, a command that starts becomes the one it shows. Picking an older command pauses it; in Desktop, scrolling up pauses it too, until you are back at the bottom. The Desktop panel has a button for it (its choice is saved in the app for every window, not in `opencode.json`, until you change the setting), and the TUI has the key `t`.
- The shell list and the `shell.live` event carry `follow`. The decisions are pure functions in `gui/live-output-model.ts`, with tests in `test/wb-live-output-model.test.ts`.

## [2.5.0-beta.5] — 2026-12-26

With everything of 2.4.41: the interface review (languages, texts, narrow windows) and the fix of the settings page that could stop with "failed to render".

## [2.5.0-beta.4] — 2026-12-26

With everything of 2.4.39 and 2.4.40.

### Docs
- README rewritten (English and Spanish), with screenshots; new AGENTS.md, SECURITY.md, `docs/README.md` (index by task) and `docs/GRANTS.md`. Every page of `docs/` was checked against the code and cut to what is true now; `docs/CONFIG.md` lists every setting with its default, generated from the schema (`bun scripts/docs-config.ts --write`). New tests check that reference, the links and the JSON examples.
- `engines.opencode` is `>=2.6.0`, the oldest version CI typechecks against; `docs/COMPAT.md` says the same.
- Examples in tests and comments use invented names.

## [2.5.0-beta.3] — 2026-12-25

With everything of 2.4.37 (a smarter call) and 2.4.38 (Hex learns your vocabulary; off by default, as it sends dictations to the transcription model you choose).

## [2.5.0-beta.2] — 2026-12-25

With everything of 2.4.35 and 2.4.36.

### Changed (new defaults)
- **`modules.agentRequest` on**: the headers and body you set per agent (`agents.<id>.request`) reach the provider without turning anything on. It does nothing when no agent has a `request`, and no harm when OpenCode sends them itself. Back to 2.4: `modules.agentRequest: false`.
- **`voice.call.model` is empty** (it was `openai/gpt-realtime-2.1`): the call button appears once you choose a voice model, and the microphone
  never goes to a provider you did not pick. If you used the old default, set `"model": "openai/gpt-realtime-2.1"`.

### Fixed
- The Desktop settings page showed `modules.ui` and `modules.idleCompact` as off by default, as in 2.4. Its list of modules that are on is now checked against the code by a test.

## [2.5.0-beta.1] — 2026-12-25

First beta of 2.5: installing the plugin is enough. What was built opt-in during 2.4.x is on by default, with no extra settings. A key you wrote keeps your value. [docs/MIGRATION-2.5.md](docs/MIGRATION-2.5.md) has the table, how to go back to 2.4 for each item and one block that restores all of it; [docs/design/DEFAULTS-2.5.md](docs/design/DEFAULTS-2.5.md) has every key with its cost and why it is on or off. Published to npm as `next`.

### Changed (new defaults)
- **The stuck-agent watcher acts.** `maintenance.stuck.mode` `unattended` (was `shadow`), `gate` `open` (was `earned`), `standalone` `true` (was `false`): it runs without the workbench switch, acts on rungs 1 to 3 and closes itself after 2 false positives in 24 hours.
- **Workbench on** (`workbench.enabled`) and **`modules.ui` on**. Voice, embeddings and unattended proposals keep their own options.
- **Agent safe defaults** (`swarm.safeDefaults`), **compaction agent on the fast tier** (`swarm.compactionAgent`) and **fan-out** (`swarm.fanout.enabled`: `apex_agent`, `apex_worker`) on.
- **Idle compaction** on, in `hold` mode (`idleCompact.mode`, was `eager`; sessions of 100k tokens or more).
- **Memory**: `advisor.learn.nudge.enabled`, `advisor.learn.daily.enabled` and `memory.import.claude.enabled` on.
- **Plan**: `plan.checks`, `plan.progress`, `plan.todoAlias`, `plan.bar` on.
- **Shell**: `shell.unbuffer` and `shell.liveOutput.autoOpen` on. **Secrets**: `cred.env.inject` and `redact.source.enabled` on.
- **`projectConfig.trust` is `ask`** (was `always`): the first time a repository carries apex settings you are asked, and until you accept they do not count. With no way to ask, they do not count.
- A 2.4 config keeps its meaning where it set one key and left out its companion: `modules.idleCompact: true` without a mode stays `eager`; `swarm.fanout.enabled: true` keeps `apex_llm`; a `maintenance.stuck.mode` set by hand (or `workbench.enabled: false`) keeps `standalone: false`, and a mode set by hand keeps `gate: "earned"`.
- `swarm.fanout.llm.enabled` is `false` by default (`apex_llm` was never checked live).

### Stays off
Voice (`voice.*`: nothing chosen is off), model downloads (`advisor.learn.recall.embeddings.mode`), `cred.env.mirror` (plain text), `cred.kdbx.enabled`, `extras.astGrep.enabled`, `modules.memorySync`, `modules.agentRequest`, `workbench.autonomy: "unattended"`, `advisor.learn.autoApply: "wiki"`, `swarm.explore.enabled`, `memory.store: "opencode"`.

### Added
- One-time news for 2.5.0-beta.1 in the welcome notice and in `/apex-tour news`, three lines: what is on and where to turn it off.
- Tests for an empty config (a coherent setup), for a 2.4 config with everything off written out, and for one with many keys on (`test/defaults-2-5.test.ts`).

### Fixed
- **Pre-release versions.** The daemon handshake (`newerVersion`) and the notice (`compareVersions`) now sort `2.5.0-beta.2` after `2.5.0-beta.1` and any beta before `2.5.0`; before, a running beta daemon was never replaced by the next beta or the final release. The publish workflow sends any version with a hyphen to the `next` tag even if the GitHub Release is not marked as a pre-release.
- With no loaded config the workbench view is off (the schema default is on now), so a caller that registers without a config still starts nothing.

### Notes for the later betas
Not started: apex managing OpenCode's experimental flags, sharing the memory folder with `home_memory`, removing deprecated keys (`unattendedMinDetections` and `unattendedMaxFalsePositives` only matter with `gate: "earned"` now), AGENTS.md and SECURITY.md, one autonomy setting.
## [2.4.42] — 2026-12-27

### Voice calls: the butler for one session or for all, the voice as an agent, a vocabulary, a spoken yes that reads many languages
- **The butler always answers, and you pick what it looks after.** The old *super-orchestrator* of the call (called the *brain* in the code and in the settings keys) is now the **butler** (*mayordomo* in Spanish). `voice.call.mode: "butler"` (the default, as before; *Global* in the window) is all your sessions; `"session"` is only the session on screen when you call: give it work, see how it goes, stop it, change its model or agent, answer its permissions and questions. The window has a selector *Session | Global*, before and during the call.
- **What each mode may do is enforced in code.** Two lists of actions, each with its reason (`core/voice/call-scopes.ts`): in Session, what is not in the list or names another session is refused, the butler says it is outside and offers to go global. The scope changes only when you say so (*"go global"*, *"stay in this session"*, a yes to that question) or with the selector, without hanging up; no title or text of a session can do it. If you look at another session, the call asks once whether to go on there. `voice.call.butler.actions.session` and `.global` change the lists (empty by default; global or personal config only).
- **No butler: `voice.call.mode: "direct"`**, an advanced setting that is not in the window: the voice talks straight to the open session and no other agent, session or model call exists in the call. Equivalence of the old keys: `voice.call.brain.enabled: false` is `voice.call.mode: "direct"` (true or unset: `"butler"`), and `voice.call.brain.model` is `voice.call.butler.model`. The old keys still work and are documented as old; the new ones win when both are set. A 2.4.41 config behaves as before.
- **The voice is an agent.** `voice.call.agent` names an OpenCode agent: its prompt is the voice's personality, tone and instructions, and apex adds nothing but, when `delegate` is on, one line that describes that function. `voice.call.tools.opencode` lists OpenCode tools the voice may run itself; a tool is offered only if it is in the list AND the agent allows it outright, it runs with that agent's permissions through the `tools.run` path, whatever would *ask* goes the normal way and is never approved by voice, the output is redacted and cut, a run has a time limit, and the audio never waits. `voice.call.tools.delegate: false` takes `delegate` away. GPT-Live takes no functions of its own: they are ignored with a clear note in the log, and its own delegation goes on.
- **The butler is an agent too.** `voice.call.butler.agent` (and `.model`) gives it a model, prompt and tools of your choice; by default the same `apex-call` as before. Apex always adds a short technical note (the `{ say, do }` JSON and the actions, in [WORKBENCH.md](docs/WORKBENCH.md#the-butlers-technical-note)) and keeps the safeguards in code: a permission is allowed only after your clear yes, and the advisor reviews risky orders. A prompt of your own cannot switch them off.
- **Free session parameters.** `voice.call.session` is merged into `session.update` as it is (speed, reasoning, noise reduction, `max_output_tokens`…) without being able to override what apex needs (`type`, its tools, the instructions, the audio formats). A server that refuses it gets the session again without it, with a note in the log.
- **Both versions of what you said.** The butler (or the session, in mode direct) gets your transcribed words and what the voice model understood, and decides with its context which one you meant; if the difference changes the action, it asks.
- **A vocabulary, by code.** `voice.call.vocabulary.terms` is your own list; `.auto` adds terms of the project and the sessions (names, remotes, dependencies, branches, file names, identifiers), found with no extra model, never a secret, path, email or phone. The terms go to the transcription as `keywords` (gpt-transcribe family) or `prompt` (older models) and to the voice model's instructions. In a running call each transcript is compared by sound and a close match reaches the one who decides as *heard X, probably Y* or, when less sure, *heard X, maybe Y?*; the original is kept, an everyday word ("llama", "nivel") is never corrected, and the list is sent again with `session.update` without cutting an answer, at most every 20 seconds. A pair the butler (field `heard`) or the session (tool `apex_call_heard`, there only during a call) corrects is remembered for the call and applied at once. Thresholds: `voice.call.vocabulary.sure` and `.maybe` (0.87 and 0.6, measured). **Measured, and off by default:** on the reserved half of a set of 120 real transcriptions the automatic part rescued 1 of 19 wrong terms as a correction (13 more arrived as useful doubts, 3 as useless ones) with no wrong correction and no spoiled sentence, so the bar of a clear gain was not met and `voice.call.vocabulary.auto` is `false`. The evaluation is `bun scripts/voice-vocab-eval.ts`; counters of a call (no content) go to `voice-vocabulary.jsonl` in the daemon's folder.
- **A spoken yes that reads more.** Decided by code from your own transcribed words, in Spanish and English and a few other languages (Portuguese, French, German, Italian, Russian): the whole sentence must be a yes, plus courtesies ("sí, adelante, hazlo", "te doy permiso para eso"); with anything else in it ("vale, déjalo", "hazlo mañana"), a doubt or a condition ("creo que sí", "sí, pero…") the call asks again, and "claro que no" is a no. It counts only when said after that very question was heard. The permission question now says what would happen and how to answer (`¿Lo autorizo? Di «sí, procede» o «no lo hagas»`) in the call's language. For a language the code cannot tell, the butler may judge your words, only for an ordinary permission asked just before and never for what `risk.ts` marks. In mode direct the same rules apply by code, with no model: the call asks aloud and asks again if it is not clear; other words go on to the session as a request. The voice model's reading never counts.
- **Any permission, by voice or on the screen.** The permissions a guard rule forces to ask were screen only; now they are read and answered aloud like the others and the first answer wins (the card on the screen still shows; answering one way closes the other; one already answered is said to be settled, with no error). Before the yes apex itself says what it does and in which session, naming every step or file `risk.ts` marks as dangerous and how many more there are, with no secret (how much: `voice.call.permissionReading`); delicate ones (what `risk.ts` marks, forced ones, commands of several steps that do more than read, very long ones) need a yes the code understands, not the butler's judgement. They are asked one at a time, the dangerous ones first, and a yes counts only once, for that one and for a minute. `voice.call.forcedOnScreen: true` restores the old rule. No codes, no new levels.
- **The recent talk as context.** When the voice hands a request over, the butler, or the session in mode direct, also sees what was said on the call since the last request, as unchecked context in a separate block after the request: redacted, at most 1 000 characters (the most recent), nothing when there is nothing new, and never copied into what the butler sends to other sessions. In mode direct it is in the same message (no extra turn or model call; the system part is untouched). A yes inside it authorizes nothing. `voice.call.recentChat: false` turns it off.
- **The voice knows when it was cut off.** On Realtime, when the person speaks over it the call sends `conversation.item.truncate` with what was really heard (what was played, not received; never more than the audio received) and cancels the answer if it was still being made. The whole text is kept with an approximate point of the cut; the butler and the session see only the heard part, marked as cut off. The voice model gets one short note after the cut (what was heard, what was not, to go on or repeat only if asked, in any language, no phrase lists), removed after the next whole answer or when work is asked for. A noise, a cough or a short "uh-huh" with no useful words after it: the voice goes on by itself from the cut sentence (`voice.call.resumeAfterNoise`). GPT-Live has no such event documented: not applied.
- **Permissions: essentials first.** The voice says in a few words what a permission does, to what and in which session, never spelling a command out, and that the exact text is on the screen (`voice.call.permissionReading`: `brief`, `full`, `notice`; global config only). A clear yes or no that cuts the reading counts at once for the one being read when the request is in view or the essentials were said; a non-answer gets the essentials again only; a question cut before the essentials with nothing in view counts as not read. What is allowed is always the exact request OpenCode holds.
- **Settings.** Visible: enable, server (`voice.call.model`), mode, voice agent and butler agent; the rest in Advanced. Texts in English and Spanish.

- **The voice no longer hears itself with Bluetooth earbuds.** The echo canceller was skipped with a Bluetooth output, on the belief that nothing reaches the microphone; their microphone does hear them, and the call interrupted itself. It is now on there too.
- **One butler per server.** The app may list the same server twice, by its own address and by its tunnel, and calls the local one "sidecar": the menu showed two butlers and the voice said that name. They are now one entry, with the name of the computer.
- **The call finds the server on screen however the app names it** (key, address or not at all), and when there is none the message says which one it looked for and which ones the app has.
- **The voice no longer says "delegate" aloud.** The built-in instructions of the voice taught by examples ("How are the tests going?" → delegate), and a small voice model repeated the word instead of using the function, so the request never arrived. They now describe what to do and say that the name is never spoken.
- **Apex's own short lines follow the language you speak.** "One moment", the wait lines and the closing ones were in the window's language even when the call was in the other one. Between Spanish and English they now follow your last words; any other language stays as it was.
- **The drawer of the call shows the whole text**, larger and wrapped, with a scroll when it is long. It used to keep the last 240 characters on one line.
- **English terms keep their normal spelling** in what the butler and the sessions write to be heard: respelling them by sound is the voice's job, and it dirtied the screen and the memory.

### Calls made by the Desktop app
- **The app makes the call, on your computer.** A small helper the window starts (`Process.Spawn`, Node 22+ or Bun, dies with the window) opens the microphone and the speakers and holds the socket to the voice server; the server only gives the address, the settings and a credential, and its butler (or session) decides what the voice asks. It works with **any server of the app**, remote ones included, because the audio no longer lives in the daemon of the server. `voice.call.desktop.enabled: false` brings back the daemon's call. The helper carries the same engine as the daemon (`daemon/call.ts`), bundled into the window half by `scripts/build-call-helper.mjs` (the window reads only `gui/`).
- **The credential never leaves the server in the clear.** The app gets a temporary key the voice server mints (`client_secrets`), written to the helper's standard input and nowhere else (not an argument, a log or the window). A server that cannot mint one is refused from another machine unless `voice.call.desktop.credential` is `"any"` (global config only); on the server's own machine the key may be given. A voice server on the server's `localhost` is reported as unreachable from another computer.
- **It calls where you look.** The session on screen decides: the butler of that session's server; the start page calls the window's server. A server without apex: the local butler answers and says so, and reaches that session through the app (permissions are answered on the screen). A server that is down is named and never replaced by another. The arrow next to the button picks another butler or "this session" for one call, and *"pásame con el mayordomo de X"* hands the call over. The decision is a pure, tested model (`gui/call-target-model.ts`).
- **Reviewed against hostile servers, lost replies and two windows.** A request or a yes sent twice counts once, and nothing the server says is lost with a reply. A yes over the first words of a permission counts only when the window shows the session that asks. The butler really reaches the sessions of other servers (its prompts went to its own server) and sees their permissions in their own folder. Another server gets the names of your servers and not their addresses, never the keyring, and may only ask the app for requests the app writes itself (no session with its own permissions, no files, no agent you did not say). What it writes is one plain line for the butler. One call per computer; no helper stays open after a hang-up while connecting, a server that restarts or a hang-up from another window. An automation always goes through the review, and agents are changed only when you name them as such. `voice.call.crossServer` in the local apex decides for every server. Tests: `call-review-server`, `call-review-app`, `call-yes-helper`.
- **At the start.** No question by default (`voice.call.confirm` asks first), a line in the drawer saying who is called, and, 0.7 s after the tone, a spoken greeting with exact words in the language of the interface (*Aló, mayordomo de workshop, dime.*), skipped if you speak first (`voice.call.greeting`).
- **The butler across servers** (`voice.call.crossServer`, global config only). By default only the butler of your own local server reaches the sessions of the app's other servers; when the butler of another server answers, it neither sees nor directs them unless you write `true` in your local apex. `false` is nobody. The window enforces it. The butler lists and directs the sessions of the app's other servers through the app, naming the server each time; the app only makes requests of a short allowed list (`gui/call-relay-policy.ts`), the other server applies its own permissions, and a spoken yes never answers a permission there.
- **The butler can also** change the agent of a session, list, create and delete OpenCode automations (only ones that send a prompt to a session; never code, shell or event actions; a creation or deletion goes through the same risk review as any risky order) and pass the call to another server's butler.
- **It tells you when a session it made ends**, on the call if one is running and as a toast in the windows, also after hanging up and after OpenCode restarted (`call-created.json` in apex's state folder).
- **The keyboard shortcut asks the app first.** The window notes where it looks (`call.route`); with a fresh note `call.toggle` asks the app and, if it answers within 1.5 s, the press is the app's; with the app closed it is the old call on localhost. New settings: `voice.call.desktop.enabled`, `voice.call.desktop.credential`, `voice.call.confirm`, `voice.call.greeting`, `voice.call.crossServer`; the two that weaken protection are sensitive. The window plugin now asks for the capabilities `server-write` and `secrets` (approve it again after the update). Tests: `call-helper`, `call-helper-bundle`, `call-remote`, `call-target`, `call-relay-policy`, `call-desktop`, `call-federation`, `call-route-created`, `call-window`, and `scripts/desktop-call-e2e.ts` (two real isolated OpenCode servers, the real helper, fake audio). Only the real window, microphone and speakers are left to a manual check ([steps](docs/WORKBENCH.md#manual-check-of-the-desktop-call)).

### Added
- **What apex writes for you follows the language of your OpenCode.** Command descriptions, the answers of `/apex-*`, `/learn-*`, `/advisor-stats` and `/memory-sync`, notices, forms (the setup form of `/apex-tour` too), credential approvals and the one-use page for the phone are now in Spanish when the interface is in Spanish, and in English in any other language; until now only the screens were. The server cannot know the language, so each window and terminal tells it, and it is remembered. With windows in different languages, an answer goes in the language of the window that shows that session, and the command list in that of the window used last. `language` (`en` or `es`, not set by default; global or personal config) fixes it by hand. Command names are not translated, and models and logs still get English only. See [docs/LANGUAGE.md](docs/LANGUAGE.md).
- **One setting for how much apex does on its own (`autonomy`, not set by default).** `manual` only shows, `supervised` prepares and waits for your yes, `unattended` does it and can be undone. It sets `workbench.autonomy`, `maintenance.stuck.mode` and `advisor.learn.autoApply` where you did not write them; a function's own key always wins. It turns no module on and gives agents no permission; the OpenCode flags still need their own key to act alone. Not set, everything works as before. Global or personal config only: a repository cannot set it. The settings page shows it first, with the value of each function and where it comes from; `apex_stats` and `/apex-tour config` show the same. See [docs/AUTONOMY.md](docs/AUTONOMY.md).
- **OpenCode flags (`hostFlags.mode`, off by default).** Apex can propose or set OpenCode's `experimental.*` flags: on the ones that add something apex does not do, off the ones apex already does (task list, idle compaction, memory, credential injection, agent scripts), each off flag only while the apex module that does the work is really on. `suggest` tells you once and writes on `/apex-flags apply`; `manage` writes by itself when no session works. It never changes a flag you wrote, obeys `OPENCODE_FLAGS`, writes only flags your OpenCode version knows, and only in the global user file, in one write with the settings page's care (comments kept, backup, lock, hash check, read-back). `/apex-flags` shows the table (now, recommended, who set it, why) and has `apply` and `undo` (gives back exactly what apex wrote, keeps your later edits, and stays undone, in `manage` too, until your own `apply`). Two OpenCode processes at once take turns, so neither forgets what the other wrote; with a block in both global files only the one OpenCode reads counts; a session at work counts as busy however long its turn is. It lists obsolete keys you have, without deleting them. With `off` nothing is read or written. See [docs/HOST-FLAGS.md](docs/HOST-FLAGS.md).
- On OpenCode 2.6.7 the flags `idle_compaction`, `env_secrets`, `codemode_wait` and `identity_status` are gone from the flag list, and the published schema no longer lists `subagent_join`, `compaction_jobs` and `codemode_shell_timeout`: apex writes none of them there.
- Automations on `opencode.event` get events from other plugins (`rpc.<plugin>.<name>`) with the same redaction and limits as any event; tested with a fictional plugin, with examples in [docs/AUTOMATIONS.md](docs/AUTOMATIONS.md).
- **`project` and `match` on `opencode.event`.** Automations can name which project an event may come from (`project`: a folder, or `"*"` for every project; without it, only the own project, as before) and filter by equality on fields of the event data (`match`, dotted paths). Plugin events (`rpc.<plugin>.<name>`) need no list of known types; delivered data carries the origin `project` when the argument is set. Waiting for the end of one session of another project is `{ type: "session.execution.succeeded", sessionID, project }`; an unknown session ends the stream with an error. Redaction, the 16 KB cap, the per-stream rate limit (`dropped`) and the loop guard stay. See [docs/AUTOMATIONS.md](docs/AUTOMATIONS.md).
- **Move the memory between apex and OpenCode and back (`/apex-memory-store status | move | back | undo`).** Copy, check every file (count and sha256), and only then switch; the old folder stays as a backup and takes no more writes. What you did last is what counts: going back brings what you wrote and leaves out what you deleted, revoked or corrected, because apex keeps a record of what the old folder held; without that record, or with symbolic links in the memory, it does not switch and says why. A move cut at any point goes on from the memory as it is now, without duplicates; files a first move finds at the destination are merged (entities, log, orders) or kept with the other version in `.conflicts/`; if the writers' lock is lost during the switch, everything is checked again. The learned skills that leave OpenCode's folder are removed from it once they are in the other one, so none is active twice; `--dry-run` shows the plan. Moves entities, log, standing orders, source and superseded marks, `.history/`, import ledgers and learned skills. Running sessions follow the memory by themselves (also for learned skills, the librarian, `home_memory` and the synced `docs/`), memory sync pauses during the move and syncs the new folder after it, and OpenCode's `home_memory` on at the same time makes apex step back (one writer, one injection). The value of a new install is decided in one function (`resolveMemoryStore`); 2.4.42 keeps `apex` for everybody. See [docs/MEMORY-IMPORT.md](docs/MEMORY-IMPORT.md#move-the-memory-between-apex-and-opencode) and [docs/MEMORY-SYNC.md](docs/MEMORY-SYNC.md#moving-the-memory-and-two-machines).

- **One `apex` MCP bridge for every project, in the daemon.** Until now OpenCode started one stdio process per project (8 projects: 8 processes of 23 to 49 MB, 240 MB measured with 9 locations) even when nobody used it. The plugin now registers a remote MCP entry on the daemon's loopback listener, with one secret per project: the daemon makes a key (`bridge.json`, 0600) and checks an HMAC of each project's address (folder, OpenCode server, sources) on every request, so a project cannot read another's by changing the path; the secret travels in a header and is not in logs, the MCP listing or the chat. The daemon serves the same events (`opencode.event` with `project` and `match`, `apex.event`, `callback.received`, `credentials.changed`) and the `plan_view`, `plan_refresh`, `workbench_view` and `workbench_refresh` tools with their MCP App resources. It opens the event feed (`GET /api/event`) of an OpenCode server only while an automation is subscribed, one connection per server shared by all its projects, and closes it 60 s after the last one; two OpenCode servers are never mixed. Redaction, the 16 KB cap, the per-stream rate limit and the loop guard stay per project and stream. Each `callback.received` automation resumes from the last callback it was sent, whatever restarted and whichever automation reconnects first: an unread callback may arrive twice (same event id), never zero times, and a burst is paced instead of cut. After a restart in the middle of a turn the loop guard asks OpenCode who started it; a session that does not answer delays only its own events. A loaded project holds one idle HTTP stream, which also keeps the daemon from exiting for idleness. The plugin builds the entry from the daemon's files without waiting for it (only the first load ever on a machine waits once), starts the daemon in the background, checks every 10 s that it is alive and on the same port (and starts it again or reloads the MCP config if not), and falls back to the old stdio process, saying so once, when the daemon cannot run the bridge twice in a row; it tries the daemon again from time to time and goes back to it. With an `apex` server of your own, nothing is started. Measured on 8 projects: 0 child processes instead of 9 (240 MB), and the daemon grows 3 MB. What survives each failure and what can be lost: [docs/AUTOMATIONS.md](docs/AUTOMATIONS.md). Tests: `bridge`, `bridge-link`, `bridge-replay`, `bridge-daemon` and `scripts/bridge-e2e.ts` (a real isolated `opencode serve` with a mock model; events, webhooks, callbacks, daemon and server restarts, a daemon that is down at start, location unloading).
- **`events.sources`** (global setting, on the settings page, EN/ES): which events the bridge passes to automations: `opencode`, `external` (webhooks, scripts, callbacks) and `plugins` (events other plugins emit). Default `["opencode", "external"]`. See "Changed". **`events.bridge`** (internal, `"daemon"` or `"process"`) forces the old process per project.
- **Automations module off: one notice.** With `modules.automations: false`, if automations on the `apex` server exist, apex tells the person once that they never fire and how to turn the module on (the `apex-automation` skill says it too). Preparation for 2.5, where the module will be off by default; nothing changes yet.

### Fixed
- **One suspicious line no longer stops a whole month of memory sync.** A secret hit in `log/YYYY-MM.md` held the entire file back (396 skipped cycles in one real case) with only a log warning. Now only the entry (log) or line (entity page) with the hit stays out of what is pushed; the rest syncs, the local file is untouched, the merge with another machine neither loses nor duplicates it, and the person gets one notice with the file and line (never the value).
- **No part of a private key leaves with memory sync.** The outgoing scan read files in pieces of 5 000 characters, so a key across two pieces was pushed whole (also in earlier versions), and leaving out only the line with `BEGIN` would have let the rest go. The scan now reads the whole text; a page with a key, or with anything that looks like part of one, is held back whole with a notice; a log month too, unless the key is whole inside one entry. **If your synced memory may have held a key, look at the repository and change it.**
- **Something already synced that starts to look like a secret is not deleted from the other machines.** It stays in the repository and the person is told once. Several notices of one cycle are now all shown (the last one replaced the others), and the summary counts only what was really pushed.
- **`callback.received` filtered by the callback's name never fired.** The event did not carry the name; only the id matched.
- **`truncated: true` could get lost.** After a gap the mark went to the first event of the project, even one no automation wanted. Now every automation that may have missed something gets it on its next event.
- **`apex_stats` and the tour did not list everything that is on.** `modules` was a hand-written list that lacked `ui` and `memorySync`. It now comes from one source with every `modules.*` key of the schema (but the retired ones) and its effective value (default included, off when it depends on another module that is off, off when it failed to load); a test fails when the schema gets a module that is missing there. A new `features` field (`on`, `off`, `modes`) lists what is switched on by its own key: voice (call, read aloud, dictation), workbench, the stuck-session watcher, learning and memory options, swarm and plan options, shell options, secrets options and the OpenCode flags mode, each already off when its module is off. A new `failed` field names features that turned themselves off while loading. Names and states only, never values, paths or secrets. The shape of `modules` did not change. The tour steps (stats, news, config) read both, and the setup form offers only modules whose switch does what it says (not a failed one, nor one that depends on a module that is off).

### Removed
- **Hex tuning (`modules.hexTuning`, `hexTuning.*`, `/apex-hex`, the hidden agent `apex-hex`).** apex no longer adjusts the Hex dictation app: that belongs in Hex. The keys are retired: a config that has them loads as before, they do nothing, and one warning says so. **Nothing of yours is lost:** the words Hex learned stay in Hex, and what apex kept stays in `apex/hex-tuning` in OpenCode's state folder (the warning gives the path); nothing reads it and you can delete it. The proposal kind `hex` is gone, so old Hex proposals no longer show; to undo a word, remove it in Hex. `voice.models` lists speech models only. The vocabulary of voice calls is untouched. See [docs/CONFIG.md](docs/CONFIG.md#retired-and-old-keys).
- **Apex's own dictation.** Dictating is Hex's job now. `voice.stt.model`, `voice.stt.lang`, `voice.stt.prompt` and `voice.maxSeconds` (the dictation clip length) are retired: a config that still has them loads, they are ignored, and one warning says to use Hex. The dictation button and language strip in the Desktop composer, the `voice.transcribe` RPC with its consent form and notices, the dictation helpers (clip check, WAV wrapping), their settings, texts and tests are gone, and `apex_stats` and the tour no longer mention it. `voice.status` keeps its shape (`stt` is always `"none"`, `ready` `false`), so a window that is already open shows no dictation strip. Read-aloud (`voice.tts.*`) and voice calls are untouched. Read-aloud no longer takes its language hint from the old dictation setting: it sends `auto`.

- **Event subscriptions.** `apex_subscribe`, `apex_unsubscribe`, `apex_list_subscriptions`, `events.subscriptions` and `events.routing` are gone, with the delivery to sessions (`deliverAs`, `promptTemplate`, the payload files), the main session apex bound on its own and the watcher that kept it. OpenCode automations on the `apex` events do the same job. A config that still has the two keys loads, ignores them and warns once; a subscription saved in plugin storage is no longer read. Staying: `events.ingest` (it publishes `apex.event`; its answer still carries `delivered`, now always `[]`), `tools.run`, `server.info`, `status`, `ping`, callbacks, tunnels, the plan panel and the `apex` MCP server. `apex_webhook`, `apex_callback_endpoint` and `apex_set_callback_url` are still deprecated, not removed: they work, and `apex_webhook` now points to an automation on `apex.event`. Before and after example: [docs/MIGRATION-2.1.md](docs/MIGRATION-2.1.md).

### Changed
- **Three more voice call settings count only from your global or personal config:** `voice.call.instructions`, `voice.call.silenceSeconds` and `voice.call.workMinutes`. A repository could tell the voice what to do or keep a forgotten paid call open. A value in a repository's file is now ignored, and `/apex-config` says so; one in your own config works as before.
- Some English answers say the same with other words (`3 plans` for `3 plan(s)`, `files copied: 3` for `3 file(s) copied`), and `/apex-swarm stats` writes decimals the English way.
- **Settings clean-up.** Keys that did nothing are now retired in one place, with one line in the log (once per process) that names the ones you still have: `plan.minSteps`, `advisor.learn.nudge.hidden`, `advisor.learn.recall.embeddings.dim`, `tour.model`, `tour.demos.cred` and `extras.credentialUse.*`. An old config loads as before. The notice about `extras.credentialUse` no longer appears to people who never wrote it. `voice.call.brain.*` and `extras.credentialUse.environment` repeat other keys: they still work, and the settings page marks them as old names (it called them retired). The list is in [docs/CONFIG.md](docs/CONFIG.md#retired-and-old-keys). Unused code was removed.
- **Events of other plugins are blocked by default.** `rpc.<plugin>.*` events (not apex's own) no longer reach `opencode.event` unless the global setting `events.sources` lists `"plugins"`. A trigger that asks for one gets an error that names the setting. They are not read, redacted or delivered. This reverses the 2.4.42 addition above, which let them through; add `"plugins"` to get it back.
- **The tour presents cautious options as options.** `cred.env.mirror`, `memory.store` and `memory.import.claude` are off on purpose; `apex_stats` lists them in `features.optional` with their catch in a few words, and the tour says so instead of listing them as missing.
- **`memory.store` after a move.** A move writes where the memory is (`<state>/apex/memory-store.json`); from then on that place wins over `memory.store` and apex says so when they differ (`/apex-memory-store status`). Without a move nothing changes: a 2.4.41 config behaves as before. `/apex-memory-store migrate` (copy only) still works until the first move. Learned-skill rollback and the ledger follow the moved folder.

## [2.4.41] — 2026-12-26

Interface review: everything a person sees now follows OpenCode's language and theme, and reads the same way everywhere. The review and its rules are in `docs/design/UI-REVIEW.md`.

### Fixed
- **The settings page could stop with "failed to render".** With many groups open (the full schema is about 300 keys) the page grouped the keys once per group and compared every value as text; in the plugin's interpreter that passed the host's 250 ms script limit. It groups in one pass now.
- **Live output, the plan panel and bar, the credential dialog, the workbench tabs and every terminal screen** were English only. They now follow the app language (Spanish for `es*`, English otherwise), change live when the language changes, and write numbers, dates, durations and sizes the way OpenCode does (Desktop reads them from the host's `I18n` service; the plugin window has no `Intl`). The terminal reads `LC_ALL`, `LC_MESSAGES` or `LANG`.
- **The settings page was half Spanish on a Spanish page:** validation messages, secret summaries, "saved · applies by itself" and the terminal list marks were English.
- **`/apex-guard` always answered in Spanish.** Server text cannot know the person's language, so it is English like every other command reply.
- **Live output header:** the status, "this session · size" and Copy now line up; the status is shown once.
- **Narrow windows:** the settings module cards no longer run off the page; the workbench tab bar becomes a menu and its segmented controls become dropdowns when they do not fit; Memory and Stuck rows stack.
- **Hidden workbench tabs did work.** All six tabs loaded when the panel opened and every event refreshed all of them. Only the tab on screen loads now.
- **Wording:** no module ids (`apex-ui`), RPC names, config keys or debug words ("no answer", "rung", "shadow") in what people read; errors say what to do; one name for each thing (workbench, permission advisor, live output, command).
- **Slash commands:** one description style, with argument hints in brackets (`[allow|deny|ask] [agent] [count]`).
- **The idle-compact warning** (learning must run before compaction) ignored the module default and fired in `hold` mode, where `afterMinutes` does not apply.
- **Hex:** the supervised path watched an applied change for 7 days while the unattended pass uses 14; both use `WATCH_DAYS` now. Stale "opt-in" comments on modules that are on by default were corrected.
- `plugin.toml` describes the whole Desktop plugin (it still said "credential dialogs") and lists authors, homepage and licence.

### Added
- `gui/i18n.ts`: one module for the words and formats of Desktop and terminal screens; one catalogue per screen (`gui/*-text.ts`, `client/tui-*text.ts`).
- Tests that fail when a catalogue key lacks a language or a placeholder (`ui-text-*.test.ts`) and when a visible string is hardcoded in `gui/` or `client/` (`ui-text-scan.test.ts`).

## [2.4.40] — 2026-12-26

### Docs
- README rewritten (English and Spanish), with screenshots and a short block of what to turn on first. New AGENTS.md, SECURITY.md, `docs/README.md` (index by task) and `docs/GRANTS.md`. Every page of `docs/` was checked against the code and cut to what is true now; `docs/CONFIG.md` lists every setting with its default, generated from the schema (`bun scripts/docs-config.ts --write`). New tests check that reference, the links and the JSON examples.
- `engines.opencode` is `>=2.6.0`, the oldest version CI typechecks against; `docs/COMPAT.md` says the same.
- Examples in tests and comments use invented names.

### Fixed
- Voice calls over the GPT-Live protocol went silent after the first time you spoke over the answer. The next answers are heard again, and the call shows them as speaking.

## [2.4.39] — 2026-12-25

### Fixed
- **Weak passwords of the credential store no longer mask ordinary text.** An entry whose password was `postgres` turned "010_postgres" into "010_[SECRET:…]" everywhere. A default password (`postgres`, `changeme`, `admin123`…) or one equal to its own user name is now masked only where a password goes: after `password=`, `PGPASSWORD=`, `--password`, `-p`, `IDENTIFIED BY`, or between `user:` and `@host` in a URL. Any other plain word or short name is masked as a whole word, not in the middle of another one. Strong passwords are masked anywhere, as before.
- apex says once in the log which entry holds such a password (never the value), so it can be changed.

## [2.4.38] — 2026-12-25

### Added
- **Hex tuning** (optional module, `modules.hexTuning`, off by default): helps the [Hex](https://github.com/anomalyco/hex) dictation app understand you better over time. It takes the recordings Hex keeps, transcribes them again with the model you choose in `hexTuning.transcriber` (through OpenCode: no key in apex), finds the known names Hex keeps getting wrong and teaches Hex the fix as a vocabulary entry. A hidden agent, `apex-hex`, reads the figures and word pairs and proposes; code checks, tries the change on your own recordings and applies it. Two modes: `supervised` (default, every proposal waits for you in the Proposals tab or `/apex-hex approve`) and `unsupervised` (applies what passes every check and undoes it if the figures drop). `/apex-hex` shows words dictated, the estimated error rate by week, the most repeated failures, what was learned and how much it helped, and can run now, undo and stop. Does nothing, and says nothing, if Hex is not installed or no transcription model is chosen.
- A new proposal kind, `hex` ("Hex vocabulary"), in the workbench Proposals tab (list, approve, roll back). Its unattended applies do not count toward the workbench daily cap.
- The agent `apex-hex` is always quiet (no unread mark, no phone push), like the advisor and the librarian.

## [2.4.37] — 2026-12-25

The call's super-orchestrator, smarter and smoother (from the first real call: it worked, but needed three yeses to read the person's own messages, four turns to hang up, and said "I have no access" about what a session could do).

### Fixed
- **One yes settles it.** Three things made confirming take three tries: "lo confirmo" was not in the list of yeses; a held order lived only for the very next turn, so a misheard yes ("sei") let it expire and the brain re-sent it, which the advisor reviewed again from scratch; and the advisor never saw what the person had asked, so it called a read of their own messages "not what was asked". Now apex itself, not the model, releases a held order on any natural yes in Spanish or English (sí, lo confirmo, dale, procede, ok, adelante…), with no model call and no second review. An order that only reads (its words touch credentials) waits three turns and also takes a single word that merely sounds like a yes right after the question; orders that delete, overwrite, publish, push, spend, send or change the system still need the word itself, in the next turn. A "si" inside a sentence is "if", not yes, and a question is never a yes.
- **The advisor gets the context**: what the person said, in their words, their yes, and the question the call had just asked them. Reading their own data, which they asked for, is no reason to object. "No cambies ni borres nada" no longer counts as an order to delete.
- **Hanging up is understood at once.** "Cuelga", "colga", "welga la llamada", "hasta luego", "hang up" end the call with no model call, tolerant of near-homophones; when only "la llamada" comes through in a few words, the call asks one "¿Cuelgo la llamada?" and any yes ends it.
- **It never says something cannot be done when a session could try.** The prompt says sessions have the person's own tools (shell, web, mail, messaging, MCP) and that "search it on Google" or "my unread messages" go to a session; and a refusal ("no tengo acceso", "I can't") with nothing sent is retried once as an order to a session.
- **A model change is read back** from the session before the brain says it happened; unreadable means it says it asked.
- **Shorter to listen to**: one or two short sentences, lists of more than three summarised with an offer of the rest, a hard cap on the brain's words, sessions asked for one or two sentences, results capped at 420 characters instead of 600.
- **The voice model's context stays short and speaks once.** With a brain the voice model's conversation (it grew past 80 messages of repeated "un momento") is trimmed to its last items, and its "one moment" filler only speaks when the brain has not answered in 1.5 seconds. The brain's prompt also tells it the transcript is machine-made and to guess from the sound before asking; a [board] shows when one session works, and pending held orders are repeated to it as [waiting for a yes].

## [2.4.36] — 2026-12-25

### Fixed
- **The settings page follows the files.** It read them once, so a change made by hand, by an agent or from another window did not show until the app reopened. While the page is open it now compares its rows with the files every 4 seconds; what you have staged stays, and a field you did not touch takes the new value.
- "Retired and rarely used" looked empty: its settings were inside a second fold. A group with only Advanced settings now shows them when you open it.
- `notifications.quietAgents` listed two of apex's agents, as if the others sent notices. apex's own background agents (advisor, librarian, runner and the calls' super-orchestrator) are always quiet, and the list is now empty and only for your agents.

### Docs
- The README no longer presents the deprecated Browser module. The module still works for those who have it on: [docs/BROWSER.md](docs/BROWSER.md).

## [2.4.35] — 2026-12-25

### Fixed
Every title and help text of the settings page was checked against the code that reads the key ([docs/design/SETTINGS-AUDIT.md](docs/design/SETTINGS-AUDIT.md)); 58 were false or misleading, 114 were true but unclear, 13 describe keys nothing reads. These said something that is not true:
- `swarm.resumeOnQuota` said it waits for the quota to come back; it restarts the build or plan session at once on a model of another provider. `swarm.reviewDays` said empty means no limit; empty means 7 days. `swarm.house` said every swarm agent gets it; only `build` and `plan` do. `swarm.fallbackProviders`, `swarm.safeDefaults`, `swarm.agents` and `agents` (it sets no model, only extra prompt text) were described wrongly.
- `advisor.ask.timeoutMs` and `advisor.ask.maxPerSession` described the advisor asking you; they are about a working agent asking the advisor. `advisor.failover.*` said one model is skipped; the whole advisor pauses. `advisor.feed.*`, `advisor.processContext` and `advisor.silentSentinel` said things they do not do.
- `advisor.learn.minUserTurns` / `minToolCalls` said both are needed (either is enough), and `memoryTools`, `memoryPaths`, `beforeCompact.*`, `afterCompact.enabled`, `promote.dir`, `deliver` and `librarian.nightly` (an example that is not valid cron) were wrong.
- `cred.approval.uses` said 0 means no limit (it gives 20 requests); `cred.group`, `redact.key` ("vault"), `redact.allowlist` (regular expressions), `redact.prefix` and `redact.suffix` (part of the marker) were wrong.
- `events.tools.enabled` said it gives agents `tools.run`; it is a call for programs outside OpenCode. `plan.closeCheck`, `plan.reminderEvery`, `grants.enabled`, `notes.ephemeral`, `voice.stt.lang`, `tour.notice`, `modules.redact`, `modules.advisor`, `modules.endpoints`, `ui.forms`, `usage.dbPath` and the `maintenance.stuck` thresholds `drainMax`, `mcpRetrySec`, `unattendedMinDetections`, `unattendedMaxFalsePositives` and `personQuietMin` were corrected.
- `extras.credentialUse.*` said it starts a credential-use server (nothing does, since 2.1), and `browser.*` / `modules.browser` said "retired" while the module still works when on. Keys no code reads (`extras.credentialUse.*`, `tour.model`, `tour.demos.cred`, `plan.minSteps`, `advisor.learn.nudge.hidden`, `advisor.learn.recall.embeddings.dim`, `cred.mobile.allowTyped`, `advisor.hints.manyCallsThreshold`) now say so and sit with the retired keys.
- `voice.call.brain.*` are now titled "Super-orchestrator of the call" and "Super-orchestrator model" (key names unchanged) and say what it does: it directs several sessions of any project, chains and watches jobs, remembers, asks or refuses, and the advisor reviews risky orders. `voice.call.model` says any server that speaks the OpenAI Realtime or GPT-Live protocol works, your own included.
- "Needs restart" under the keys of 10 blocks was wrong: closing the window does nothing because the OpenCode service keeps running. Saving `opencode.json` reloads apex by itself; the personal and repository `apex.jsonc` files need `opencode reload`; only `modules.redact` and `modules.endpoints` need `opencode service restart`. The page, the terminal list, `docs/SETTINGS.md`, `docs/CONFIG.md`, `docs/TROUBLESHOOTING.md` and the README say so, in English and Spanish. The `settings.set` reply has a new `applies: "command"`.
- `events.server.publicUrl` suggested typing a tunnel's address, which is random and set by itself. It now says to leave it empty unless you have a fixed address, and moved under Advanced.
- `extras.mcp` left the visible settings: OpenCode has its own place for MCP servers (`mcp.servers`). It still works for configs that use it.
- The daily memory review (`advisor.learn.daily`) never ran when its hour was late and the machine was off by then; it is now made up for the next time the machine is on.

## [2.4.34] — 2026-12-25

### Added
- **Read-aloud sounds while the audio is still being made.** OpenCode's speech route streams the audio as the provider makes it; apex now serves a read as one live stream at a one-time loopback URL (`127.0.0.1`, random port, unguessable token, one read, 15 s to be used, closed when the read ends or stops) and the window's player takes that URL (`Audio.PlayFileAsync`, which is `ffplay` on Linux). The parts are joined into one stream with no gap and asked for ahead of the sound; Stop cancels the request to the provider. Measured against a fake provider that makes 8 s of sound in 2.4 s: the first sound with ffplay comes at 0.5 s instead of 2.7 s. RPC `voice.stream` and `voice.streamState`; `voice.speak` offers it as `stream`.
- `voice.tts.stream` (`auto` default, `on`, `off`). `auto` streams where the player is known to take a URL (Linux with ffplay); `on` also tries macOS and Windows (unverified there). Anything that cannot stream (no ffplay, a window on another machine than the server, a provider that only sends MP3/Ogg, a format that cannot be joined, any error before the first sound) falls back by itself to the part-by-part path with no notice; text is never read twice nor left out.
- `voice.tts.format` accepts `pcm`. Unset, a streamed read asks for `pcm` (24 kHz mono 16-bit, the format that can be played while it is made) and the part-by-part path still asks for `wav`. Set to `mp3` or `opus`, the read is not streamed.

### Changed
- `voice.tts.format` has no default value any more (it was `wav`); the behaviour for people who set it is the same.

## [2.4.33] — 2026-12-25

### Changed
- **The apex settings page in Desktop is reorganised.** It opens on an Overview (version, the file changes go to, how many settings differ from the default with an "only changed" switch, warnings for ignored and retired keys, untrusted repository settings and old files, and the modules as a grid of switches). Below it are 14 collapsed groups by what you want to do (Agents and models, Swarm, Permissions and safety, Permission advisor, Secrets, Memory and learning, Compaction, Plan, Voice and calls, Automations and tools, Live output, Stuck sessions, Interface and workbench, Retired and rarely used). Each shows the keys people change and keeps the rest under a collapsed Advanced part. Before, 126 of 288 keys sat in one "Other" group.
- Every key has a short title and one plain sentence of help, in English and Spanish (the page follows the window language), with the technical key shown quietly under it. Descriptions that were jargon or carried release tags were rewritten.
- Fitting controls: numbers with their unit and limits, multi-line fields for prompts, a JSON field that checks the JSON, model pickers fed by OpenCode's model catalog (`voice.models` for speech and transcription) that always accept a typed value, and a comma-separated list as a model fallback list.
- Changes are staged and applied together in one write (saving `opencode.json` reloads OpenCode's plugins in every window). Sensitive changes still ask for confirmation; secrets are never shown; repository values stay read-only.
- The terminal list (`/apex-settings`) uses the same groups, titles and Spanish/English, and gains `d` to list only changed settings.
- `settings.get` also returns the plugin `version`.

## [2.4.32] — 2026-12-25

### Added
- **A keyboard shortcut for the voice call.** One key starts a call for your last active session (most recently updated root session, not apex's hidden ones) and the next press hangs it up, from anywhere on the desktop. With no session at all the call still starts when the brain is on (work goes to a session you name, or a new one); without a brain it says there is nothing to call from. A call started this way needs no window: it ends by the silence and long-work hang-ups, the daemon's 55-minute limit or a 56-minute backstop in the plugin, not by a window that stopped polling.
- **`apex-call`**, the command the desktop runs (`bin` of the package; plain Node or Bun, no dependencies, about 0.14 s). It finds the running OpenCode server like the rest of apex, calls the new RPC `call.toggle`, is silent on success and shows a desktop notification on error (a voice server that is off, a model that is not set up). It never starts OpenCode and never prints the password.
- **`/apex-call-shortcut install [keys] | remove | status`.** OpenCode has no global shortcuts for plugins, so the desktop does it: `install` shows what it will write, asks in a form, writes `~/.local/bin/apex-call-launcher` (finds the current apex at run time) and, on KDE Plasma 6, an `apex-call.desktop` with `X-KDE-Shortcuts` registered through kglobalaccel's D-Bus methods (default `Meta+Shift+L`; a key already in use is refused). GNOME, Plasma 5, macOS and Windows get the exact manual steps. `remove` undoes all of it. apex never listens to the keyboard.
- An open Desktop window picks up a call it did not start (event `call.changed`, no polling while idle) and draws it on every session with mute and hang up.

## [2.4.31] — 2026-12-25

### Added
- **The voice model's whole prompt can be replaced.** `voice.call.prompt` (text or `file:/path`) replaces apex's own; `voice.call.instructions` still appends and works as before. docs/CONFIG.md says what a prompt must still do (pass work on with `delegate`) and carries the built-in prompts to start from. A prompt that never mentions `delegate` is warned about once.
- **Tools of the voice model.** `delegate` is always there and cannot be replaced. `voice.call.tools.hangUp` and `.mute` give it functions that act on the call itself; `voice.call.tools.custom` defines your own (name, description, JSON Schema). A call to a custom tool is handed over like a delegation, naming the tool and its arguments, so the brain (or the session) decides what it means; apex never runs anything from a tool definition. Realtime only: GPT-Live's client delegation has no function calling.
- `voice.call.turnDetection` (`type`, `silenceMs`), passed through to Realtime's `audio.input.turn_detection`.
- All new keys that change what is sent or what the call may do are global-config only, like `voice.call.model`.

### Fixed
- **The person's words did not reach apex with OpenAI's Realtime API.** apex never asked for the transcript of the speech (`session.audio.input.transcription`), which Realtime only makes when asked: `heard` stayed empty and a request carried only the voice model's wording. It is asked for now (`voice.call.transcription`: model `gpt-transcribe`, the language of the window as hint). A server that refuses the field gets the session again once, without it.
- The transcript is made apart from the model's answer and can arrive after the function call: a request now waits for it, at most 1.5 seconds and only while it is not there yet.
- **A permission is never allowed on the voice model's reading alone.** Each request now carries whether it is the person's own transcribed words; with only the reading, the brain is told so and a permission or a question can only be answered on the screen.

## [2.4.30] — 2026-12-25

### Added
- **The brain of a voice call works from anywhere.** On OpenCode 2.6.0 or later with `experimental.no_project` on, its hidden session has no project of its own (a scratch folder, made once per OpenCode process and reused); with the flag off, or on an older server, it keeps using apex's helper folder as before. It stays archived and out of your session list, and it is deleted when the call ends.
- **Any project.** The brain starts the call knowing your ten most recent projects (name and folder) and can look for any project OpenCode knows (`projects`), not only the folders of recent sessions. `new_session` takes the folder of any of them.
- **Memory.** At the start the brain is given, in about 2 000 characters, your standing orders, your preferences and what is known about the project of the session you called from; during the call it can search again (`recall`). It is the same wiki, orders and filters that recall uses for normal sessions, redacted the same way; nothing is added when the memory module is off. It is data: it never widens a permission.
- **Learning from calls.** When a call ends, the librarian gets what you said (marked as machine-transcribed speech, so a misheard word is not stored as a fact), what was decided and what was done. It goes through the same door as other texts (`advisor.learn`): off, or nothing said, and nothing is sent; the same filters, redaction and approval levels apply. No audio is ever kept.
- **The advisor reviews risky orders only.** An order that sends work (`send`, `new_session`) or allows a permission is checked by code for risk (deletes, overwrites, publishes or deploys, pushes, spends money, credentials, messages to other people, system settings; Spanish and English). If it looks risky, the advisor reviews it once, up to 8 seconds. It says fine: the order goes out. It objects, does not answer or is off: the order is not carried out, the brain tells you why and asks, and that exact order, kept by apex, goes out only if your next words are a clear yes. In a plan step (nobody spoke) it waits for you. Ordinary orders never wait. The target session's own advisor and permissions still apply afterwards.

### Fixed
- The brain sometimes asked something back in plain words instead of its JSON, which counted as no answer, so your words went straight to the session. A question is now said as it is, and other plain words are asked for once more in the right form. If the brain really fails, an order that looks risky is not sent: the call asks you to repeat it.
- While a session waited for a permission, the call said it was "on the screen" even when you could answer it aloud. With a brain it now says you can tell it, unless the permission is for the screen only.

## [2.4.29] — 2026-12-25

The packaged skills, rewritten to be accurate and short. Six skills now: `apex-automation`, `apex-setup`, `opencode-config`, `apex-credentials`, `apex-swarm-models`, `apex-fanout`. A config that worked on 2.4.28 works the same.

### Added
- **Skill `apex-setup`**: the agent can diagnose apex (`apex_stats`, `/apex-config`, the log and its failure signs), explain where a setting comes from, tell which opt-in feature to turn on and when, update apex, roll a change back and clean up retired keys. It always shows the exact diff and waits for a yes before writing any config.
- **Skill `opencode-config`**: advanced `opencode.json`, as a complement to OpenCode's built-in skill `opencode`: custom providers with typed models, `providers` versus `provider`, permission rule order, agents that override plugin agents, experimental flags (a plugin cannot change them), MCP servers. Its main point: OpenCode's file watcher is on by default, so a save reloads the config and the plugins at once in every loaded project. It teaches one atomic write with the final content, a backup first, a syntax check before writing, and the diff and a yes first. Checked against OpenCode v2.6.6; it points to the live schema (`https://opencode.ai/config.json`) and to the built-in skill instead of shipping a copy that would go stale.
- Both are registered even with `modules.events` off.
- **A test that keeps the skills honest** (`test/skills-names.test.ts`, in `npm test`): no skill, skill reference or tour script may name a tool, command, config key, skill or file that does not exist, or one that is retired or deprecated outside a "retired" section. The names come from the code (registered tools, the settings schema, the RPC definition, `DEPRECATED_TOOLS`, `RETIRED_CONFIG_KEYS`), not from a list copied by hand. It also checks each `SKILL.md` stays under about 7 KB and that every reference is linked.

### Changed
- **`apex-callbacks` and `apex-endpoints` are one skill, `apex-automation`**: waking an agent from outside (callbacks, automations and their triggers, scripts and watchers, handshakes) and publishing a local port. The references moved with it (`relays`, `reachability`, `run-anywhere`, `examples`, and a new `tunnels`). They no longer tell you to call the deprecated `apex_callback_endpoint` and `apex_set_callback_url`: a script finds the server in the service record or with `opencode api`, and a public address goes in `events.server.publicUrl`.
- **`/apex-tour` is no longer a skill.** The command sends the script itself (`core/tour-script.ts`), and a named step sends only that step. The webhook demo now uses `apex_callback_create` (it used the deprecated `apex_webhook`), and the news step lists what changed from 2.0 to 2.4 with the opt-in features marked.

### Fixed
- The tour's webhook demo tool refused the secret file of a callback (only the old `hook_<id>.secret` name passed); it takes `cb_<id>.secret` now.
- `apex_stats` and the tour named a command `/advisor stats` that does not exist; it is `/advisor-stats`.

### Removed
- The skills `apex-callbacks`, `apex-endpoints` and `apex-tour` (see above for what replaces each).

## [2.4.28] — 2026-12-25

### Added
- **The brain of a voice call directs several sessions at once.** It gives work to up to 6 sessions at the same time and knows which ones are working. When more than one is involved, each result says which session it comes from. It gets your recent sessions when the call starts, so you can name them.
- **Work in steps**: "change the field in the API and, when it is done, have the web adapt". The result of a step goes back to the brain, which sends the next one or stops and tells you what failed. At most 6 steps in a row after one request. No permission or question is ever answered in a step, because nobody has spoken. If you hang up, the steps left go on in silence.
- **Follow a session that is already working**: "tell me when the docs one ends". Nothing is sent to it.

### Fixed
- A job of more than 40 messages lost sight of its request, and the call could wait up to 30 minutes without reading the result out.

## [2.4.27] — 2026-12-24

### Changed
- **Voice is simpler: apex ships no speech engine.** Dictation and read-aloud only call OpenCode's own routes (`/api/experimental/generate/transcription` and `/generate/speech`, OpenCode 2.6.0 and later), and you pick the provider in the config: `voice.stt.model` and `voice.tts.model`, both as `providerID/modelID` the way OpenCode lists it. OpenCode holds the provider keys; apex holds none. Voice calls are unchanged.
- No model set means the feature is off, not an error: no `voice.stt.model`, no dictation button; no `voice.tts.model`, no read-aloud button or menu item. Read-aloud used to default to the system voice, so it is now off until you set a model.
- Dictation consent: asked **once per session and model**, like read-aloud (it used to ask on every clip, when the key was apex's).
- New `voice.stt.prompt` (names and terms for the transcription) and `voice.tts.format` (`wav` by default, `mp3`, `opus`). New `voice.models` entries say whether a model is `speech` or `transcription`.
- apex no longer sends a `language` to speech models: OpenCode's OpenAI-compatible speech route refuses it (HTTP 400). Use `voice.tts.voices` for a voice per language.

### Removed — and what to write instead
- Dictation engines: Deepgram, OpenAI batch, local Whisper (`voice.stt.engine`, `voice.stt.credential`). Write `voice.stt.model`, e.g. `"groq/whisper-large-v3-turbo"`. The `whisper-base` model, its install and the `/workbench/voice/transcribe` and `/workbench/voice/local-status` daemon routes are gone; recall embeddings keep the same runtime.
- Read-aloud engines: the operating-system voice, Piper (`daemon/piper.ts`), the OpenAI-compatible URL engine and the fallback list (`voice.tts.engine`, `voice.tts.fallback`, `voice.tts.openai.*`, `voice.tts.piper.*`, `voice.tts.rate`, `voice.tts.credential`). Write `voice.tts.model`. To keep it local, run your own OpenAI-compatible server and declare it as an OpenCode provider: a verified example is in [docs/CONFIG.md](docs/CONFIG.md#self-hosted-speech-as-an-opencode-provider).
- English respelling: `voice.tts.spanglish` and `voice.tts.respell`, with the built-in list of about 735 spellings. Nothing to write: pronunciation is the speech server's job, and apex sends the plain cleaned text.
- Old configs keep working: these keys are ignored, with **one** warning at load that says what to write instead. `"engine": "model"` with `voice.tts.model` keeps working as it is. With any other old `engine`, a leftover `voice.tts.model` is **not** used (read-aloud stays off and the warning says so), so text never starts going to a provider you did not choose. `voice.stt.model`, `voice.stt.prompt` and `voice.tts.model` are global-config-only keys.

## [2.4.26] — 2026-12-24

### Added
- Voice call: **a brain behind the voice**. The voice model only listens and speaks now; a second, fast model in a hidden session with no project and no tools decides what to do with what you say. It knows the session you called from (its title, folder and last messages), corrects what was misheard, asks when it is unclear, refuses or warns when it should, and sends the work, well written, to the session. It can also open another session, find sessions and models, change a session's model, stop a session, answer a session's question and hang up.
- Voice call: **permissions by voice**. What a session wants to do is read out and it is allowed, once, only after your own words are a clear yes: apex checks them, not the model. What a guard rule wants you to look at stays on the screen.
- `voice.call.brain.enabled` and `voice.call.brain.model` (`tier:fast` by default). Without an answer from the brain, the request goes straight to the session, as before.

## [2.4.25] — 2026-12-24

### Added
- Voice call: **a forgotten call hangs up by itself**. After 30 seconds with nobody talking it asks whether you are still there, 30 seconds later it warns, and 15 seconds after that it says goodbye and ends, so a paid voice server does not go on charging. Any word keeps the call open; a noise does not. `voice.call.silenceSeconds` sets the time (0: never).
- Voice call: with work under way and nobody talking for 5 minutes (`voice.call.workMinutes`), the call ends and the work goes on in the session.

## [2.4.24] — 2026-12-24

### Fixed
- Voice call: **the first words were lost**. The window said "listening" while the microphone was still closed or, with Bluetooth, still waking up (a second or more of nothing). The microphone now opens when the button is pressed, what is said before the server is ready is kept and sent, and the call is "answered", with a tone and a short greeting, only when the microphone really sounds. Whoever is already talking gets an answer instead of the greeting. The loud pop of a Bluetooth microphone waking up is dropped: it was taken for a voice and cut the greeting.
- Voice call: **a silent microphone is shown**, in amber and with its icon, while it wakes up and at any time during the call.
- Voice call: a microphone that gives no sound at all for 4 seconds is replaced by the computer's own; when there is none, the call ends and says why, instead of listening to nothing.

## [2.4.23] — 2026-12-24

### Added
- Voice call: **it talks while the session works**. After 7 seconds without a result it says in a few words that it goes on and what it is doing (running commands, reading files, searching the web…), then less and less often. A permission waiting on the screen is announced at once; it is never approved by voice.
- Voice call: **echo cancellation**, so it works with speakers and not only with headphones. The sound server's own (WebRTC), only during the call; skipped with a Bluetooth output or when `voice.call.source` is set.

### Changed
- Voice call: **text written to be heard**. The voice model and the session are both told to write one to three spoken sentences, with no markup and with numbers and units as people say them. What still comes with markup is turned into sentences: list items and table rows no longer run together, and an answer that is only code says that the result is on the screen, in the language of the call.
- Voice call: the session gets **what the person said, word for word**; what the voice model understood goes along only as a hint. And the session's answer is said as the session wrote it: the voice model no longer retells it, because a small one changed the numbers.

### Fixed
- Voice call: a result that arrived while the voice was talking was **lost**, because a voice server refuses a second response. What it has to say now waits its turn.

## [2.4.22] — 2026-12-24

### Fixed
- Voice call: **hanging up did not close the call's drawer**. The call was cut, but the plugin kept answering its last live phase, so the window went on showing it. It now ends at once, and the window treats any call that is no longer active as ended.
- Desktop: the "apex: … is unavailable" message says why.

## [2.4.21] — 2026-12-24

### Fixed
- **The voice call button did not appear.** The five `call.*` methods were implemented but not declared in the `apex-ui` RPC, so OpenCode refused them. A test now checks that every handler, and every method the Desktop windows call, is declared.
- Voice call: OpenCode loads the plugin once per folder; the running call is now shared by all of them, so the window finds it (and there is only one) whichever folder answers.
- Voice call: the window asks again for the call's status when the first read fails while apex loads.

## [2.4.20] — 2026-12-24

### Added
- **Voice call** (Desktop, off by default: `voice.call.enabled`, with `voice.enabled`). A phone icon in the composer toolbar, next to read-aloud and the mic, starts a live call with a voice model for the session on screen; press it again to hang up. A small drawer above the composer, in the slot and look of the read-aloud drawer, shows the state (connecting, listening, hearing you, thinking, speaking), the duration, the last line heard and said, and the mute and hang-up buttons; errors read there, in Spanish or English. Starting a call stops read-aloud and read-aloud refuses to start during one. One call at a time; closing the window, reloading the plugin or the daemon stopping hangs up (a window silent for 15 s does too).
- The apex daemon owns the call's microphone and speakers (`parecord` / `pacat`, 24 kHz mono, a 50 ms playback buffer, so barge-in cuts the voice at once) and the WebSocket to the voice server (OpenAI Realtime or GPT-Live). OpenCode's voice broker cannot serve a WebSocket call to a plugin, so the daemon reads the model's entry (`voice.call.model`, default `openai/gpt-realtime-2.1`) in the global `opencode.json` itself: `settings.baseURL`, `headers.Authorization` (with `{file:}` / `{env:}`) and `realtime.protocol`. The key never reaches the window, a reply or a log; plain `ws://` is accepted on loopback only.
- Delegation as in the mobile app: when the voice model delegates, the request goes to the OpenCode session of the call as a user prompt (`[Voice call] …`; a busy session queues it, nothing is interrupted) and the session's final answer, shortened for speech (no code blocks), goes back to the call. It is only ever a prompt to that one session: no permission is bypassed.
- Config keys `voice.call.enabled`, `.model`, `.voice`, `.instructions`, `.source` (the first, the model and the source are global config only). `scripts/voice-call-e2e.ts` checks a call against the real voice server with a wav as the microphone.

## [2.4.19] — 2026-12-24

### Changed
- Desktop, Linux: the read-aloud icon next to the mic reads the **selected text** when there is a selection in the conversation, and the last reply otherwise. It used to ignore the selection.
- Desktop: the message menu names what each item reads: **Read selection aloud** comes first and **Read whole message aloud** replaces "Read aloud".
- Desktop: the read-aloud icon, menu items and drawer are in Spanish when OpenCode's interface is.

## [2.4.18] — 2026-12-24

### Added
- Desktop: read aloud has **pause and resume**. A small drawer over the composer's icons shows what is being read, how far it is, pause/resume and stop; the composer's icon pauses and resumes too. It goes on from where it was (half a second back), also after a long pause. The same drawer shows read-aloud messages, with a button to dismiss them.
- Desktop, Linux: **Read selection aloud** in a message's right-click menu reads only the selected text. OpenCode does not tell plugins what is selected, so apex asks the desktop (`wl-paste --primary`, or `xclip`/`xsel` on X11) and reads the text only when it is part of that very message. This needs the plugin's new `process` permission: Desktop asks to approve apex again.

### Fixed
- Desktop: the read-aloud icon did not change back after stopping, or when a reply ended. Desktop does not redraw the composer's toolbar for a plugin's changes, so apex adds its icon again when it has to change.
- Read aloud: a read expired on the server 10 minutes after it started, cutting long replies. It now expires 10 minutes after its last use.

## [2.4.17] — 2026-12-24

### Changed
- Desktop: **Read aloud** is now a single icon in the composer, next to the mic, instead of a labelled button on its own line above it. While it reads, the icon stops it. The line above the composer only appears for dictation or a read-aloud message.

### Fixed
- Tests: the quota expiry check no longer depends on a 30 ms window, which slow CI machines missed.

## [2.4.16] — 2026-12-23

Memory from other systems. Additive and opt-in, with two visible differences for a 2.4.15 setup: an embeddings model that is not installed yet is asked about before downloading, and with OpenCode's `sqlite_fts` on, related sessions are also found by content. New settings live in a `memory` block that is global/personal config only.

### Added
- **Import Claude Code memories** (`/apex-memory-import claude [--project <dir>] [--dry-run] [--undo]`, opt-in background sync `memory.import.claude.enabled`). Reads `~/.claude/projects/<slug>/memory/*.md` (respects `CLAUDE_CONFIG_DIR`), never writes there. user/feedback → entity `User`, project → the project's entity, reference → its own entity, `[[links]]` → relations; origin `⟨src:claude:<slug>/<file>⟩` (recall shows `src:import (unverified)`). The ambiguous project folder name is resolved against real directories; several or no match imports without a project and says so. Secrets, instruction-like text and invisible Unicode skip the file; URLs are masked; reports never print content. An edited source supersedes its earlier bullets (never deleted), a deleted source is only reported, a hand-edited bullet is kept beside the new one. Docs: `docs/MEMORY-IMPORT.md`. Limits: one undo level; feedback becomes a preference bullet, not a standing order.
- **`memory.sources`** (default `[]`; global/personal config only): `index` mode lets recall and `apex_memory_search` read text/Markdown files in place (caps on files, bytes, entries; binary and out-of-folder symlinks refused; parsed once per mtime+size, refreshed in the background, never on the turn's path; passages with secrets or instruction-like text left out; URLs masked; lines say which file they come from). `ingest` mode hands new or changed files to the librarian through the normal proposal path (`[tool]`-marked, bounded, long files in pieces, ledger by mtime+hash). Limits: `project` is a label only and `watch` has no effect yet; the first turn after a restart may not see indexed files. New `LearnController.reviewText` (used by ingest; the daily pass reuses it).
- Verified in a live isolated OpenCode 2.6.7 server (own XDG dirs, free model): `/apex-memory-import claude` dry run, real import, second run with no change, an edited source (old bullet superseded), an invented secret and a prompt-injection memory skipped, recall of an imported entry and of an indexed `memory.sources` file (the snippet names the file), `/apex-memory-store migrate opencode` dry run, copy and undo. Not exercised live: the daily pass, content search over `sqlite_fts`, `memory.store: "opencode"` with `home_memory` on, the model consent question and hs-embed-1 itself (nothing was downloaded).
- **Content search for antecedents** (`advisor.related.content`, default `true`, effective only when OpenCode's `sqlite_fts` is on). Related sessions also come from OpenCode's own `session.search` tool, called by code through the `tools.run` runner (its permission rules apply, 1.5 s timeout; one search per session and topic every 10 minutes, in the background on tool permissions, so a permission never waits for it). Only ids, titles and directories are used (never snippets); apex's helper sessions, subagent sessions and the session's own tree are filtered. Off, missing, slow or failing: today's title Jaccard, unchanged. Limit: unit-tested with a fake search tool only; not exercised against a live `sqlite_fts` server.
- **Daily pass** (`advisor.learn.daily.enabled`, default `false`; `hour` 3, `maxSessions` 8, `maxChars` 60000). Once a local day the librarian reviews sessions it has not processed, across projects, through the usual learn path (scanner, redaction, `autoApply`, approval, rollback); bounded; one run at a time across OpenCode processes (lock that expires after 30 min); one catch-up run after the machine was off; archived like other helper sessions; skipped when `home_memory` is on; a run that could send nothing because the librarian was busy or not available is tried again later the same day. Limit: it sends the unprocessed part of each session as it is (no extra dedupe against the wiki beyond what the librarian does).
- **`memory.store: "opencode"`** (default `apex`; global/personal config only): apex keeps its wiki inside OpenCode's `home_memory` layout (`<data>/opencode/files/memory/{entities,log,orders.json}`, skills in `<config>/skills`), so turning apex off and `home_memory` on (or back) finds the same files. `/apex-memory-store migrate opencode|apex [--dry-run]` and `undo`: a COPY, never a move; conflicts keep both; undo removes only untouched copies. Learned skills are written to OpenCode's skills folder with `apex: learned` in the frontmatter (no double loading). Memory sync now syncs `docs/` (text/Markdown, conflicts keep both) and never `scripts/`. A machine that turns this store on later gets the documents already in the repo and never deletes them. With this store and `home_memory` both on, apex runs none of its automatic writers. Layout notes: OpenCode defines no `memory/log/` or `memory/orders.md` (the brief's guess); apex's files sit in `memory/entities`, `memory/log`, `memory/orders.json`. Limit: whether a build has `home_memory` on by default cannot be detected (reads as off).
- **Explicit consent before any embeddings model download.** Until now choosing `advisor.learn.recall.embeddings.mode` was the consent and the first recall downloaded ~135 MB unasked. Now the first use asks (OpenCode question, size in MB: model plus an estimate of ~60 MB for the runtime); yes is remembered per model (`embed-consent.json` next to the recall ledger); a model already installed is never asked about; no UI (headless), refusal or timeout means no and recall stays on keywords. Limits: progress is a start line and a done line in the log plus `runtime.models[].bytes/totalBytes` in the daemon's embed status (no live progress bar); the question needs a session, so nothing is asked at startup.
- **`hindsight-ai/hs-embed-1`** (`advisor.learn.recall.embeddings.model: "hs-embed-1"`, default stays multilingual-e5-small): ModernBERT, 384 dim, 8192 tokens, mean pooling, no prefixes, fp32 ONNX (~186 MB download). Files pinned to commit 241c31f by sha256 (LFS sums from the Hugging Face API; small files hashed). Each model has its own index file and the in-memory state resets when the model changes, so vectors of two models are never mixed. **Not proven to run**: transformers.js 3.8.1 maps `modernbert` to `ModernBertModel`, but the model's `tokenizer_class` is `TokenizersBackend` (a v5 name unknown to 3.8.1) and the 34 MB tokenizer was not inspected or run (download cap), so whether tokenization matches is unverified. Opt-in; the eval gate must pass for hybrid mode as for any model.
- **Nudge detection**: a file-tool write into OpenCode's `home_memory` folder (`<data>/opencode/files/memory/**`, not docs/ or scripts/), Claude Code's `<claude config>/projects/*/memory/**`, or a configured `memory.sources` path now counts as "memory saved" for the nudge (as `MEMORY.md` and the wiki already did). `proposals.json` leftovers were NOT removed: the learn controller still reads that queue (it offers old proposals in passes), so it is not dead code.
- Source tags in the wiki accept a detail part (`⟨src:claude:…⟩`): `wiki.ts`, `memory-sync.ts`, `memory-admin.ts` and `wiki-recall.ts` read it (new recall source `import`, weight 0.6, unverified).
- `voice.tts.linked` (default `false`, engines `openai` and `piper`): read-aloud sends whole sentences, cut only when one is longer than 400 characters (240 for the sentence that opens the read, at a clause mark); a cut sentence keeps one voice; a part whose paragraph goes on ends with `,`, and a newline is sent as a paragraph break. The first two parts are about 160 and 240 characters. It suits a fast engine such as Piper; the speech server must read a newline as a paragraph break to get the full effect.

## [2.4.15] — 2026-12-23

Per-project configuration and repository trust. Additive: a 2.4.14 setup behaves the same, and a repository that configures apex today keeps working unless `projectConfig.trust` is set to `ask`. The layers, the ignored sensitive keys and the trust form were checked live on OpenCode 2.6.7; the personal scope of the settings page and the project-only skills are covered by tests only.

### Added
- **Personal per-project layer**: `<global dir>/project/<id>/apex.jsonc` (same `<id>` as OpenCode's `project_overlay`, read with the flag off, optional). It is your own file, so sensitive keys count there.
- **Layered merge, key by key**, read by apex itself: personal > repository (`.opencode/apex.jsonc`, then apex options inline in the repo's `opencode.json`) > global plugin options > defaults. Sensitive keys: personal > global > defaults; a repository never counts, with one warning naming the keys (never values). Lists are replaced. Works when global and repo both declare apex (one file wins in OpenCode; apex still sees the global options) and warns when the repo's entry changes apex's `package`.
- **Repository trust** (`projectConfig.trust: "ask" | "always"`, default `always`; global/personal only). With `ask`, a repository's apex settings do not count until you accept a native form listing its keys (values escaped and cut); the answer is saved with a hash in your personal file and a changed config asks again. Never blocks startup or a turn; headless means not accepted. Limit: accepting applies at the next apex load.
- **Project-only learned skills**: a skill the librarian marks `scope: "project"` goes to `<global dir>/project/<id>/skills/`; apex loads it itself with `project_overlay` off. Existing skills are not moved. Limit: not covered by archive, usage, pin or promote.
- **`opencode-apex.jsonc` migration**: `/apex-config-migrate global|project|project-file|personal` (RPC `settings.migrate`), with the old file renamed to `.migrated` and a `.apex.bak` of the target; only when you run it. One log line says a legacy file exists.
- **See where a value comes from**: `/apex-config` and RPC `settings.explain` list every non-default setting with its layer (sensitive values hidden), what was ignored and why, and whether files changed since apex loaded. The settings page and TUI can save to a new **personal** scope (comments and `.apex.bak` kept; applies after a restart: nothing reloads on that file).
- No project (`experimental.no_project`, scratch folders): no personal file, no repository layer, no project skills; no crash.

### Limits and notes
- Editing the personal file while OpenCode runs does not change the running apex; `/apex-config` says so. Restart, or `POST /api/location/reload`.
- Not marked sensitive (would change 2.4.14 repo setups): `events.subscriptions`, `agents.*.promptAppend`, `swarm.house/tiers/agents`, `modules.swarm`, `modules.idleCompact`/`idleCompact.*`, `modules.agentRequest`, `modules.ui`, `workbench.enabled`, `voice.enabled`, `tour.model`. Flagged in the trust form; for the maintainer to decide in 2.5.
- Clones with the same git remote share one project id, hence one personal folder (OpenCode's own design).
- Test change: `test/settings-flow.test.ts` pins 11 declared settings RPC methods (was 10).

## [2.4.14] — 2026-12-23

Secrets. Everything new is opt-in and global config only; a 2.4.13 config behaves the same. Injection and source redaction were checked live on OpenCode 2.6.7. OpenCode reading a mirrored row with `experimental.env_secrets` was not: 2.6.7 does not ship that feature yet.

### Added
- **Shell injection of .kdbx secrets** (`cred.env.inject`, opt-in, global config only, needs `cred.kdbx.enabled`). An entry with a custom field `apex:env` (the variable name) is put into the environment of the agent's shell commands, whatever its kind; the prompt lists only the names (`<env-secrets>`). Only the agent's own `shell` tool commands are injected (the `create.before` hook fires for every shell, so apex pairs it with the tool's `execute.before`); the person's `!command`, automations, other plugins and plan checks get nothing. Nothing is injected with a locked store, with redaction off or in `warn` mode, or when OpenCode's own `env_secrets` flag is on. A variable already in the environment is never replaced; dangerous names (`PATH`, `LD_*`, `NODE_OPTIONS`, `BASH_ENV`, `HOME`, …) are refused; values under 4 characters are not injected. Every injected value is registered with the redactor first. Limits: a plugin that rewrites the command between the two hooks defeats the pairing (no injection); OpenCode's raw shell output file keeps the value in plain text.
- **Redaction at the source** (`redact.source.enabled`, opt-in, global config only, `strict` mode). Tool results and errors (`execute.after`), the person's prompt (`session.hook("prompt")`) and the messages a step records (`experimental.step`) are cleaned before OpenCode stores them, so the saved history holds `[SECRET:…]` markers. Tool-input restoring is unchanged (2.4.3 path rules included). **Synthetic messages cannot be cleaned at the source:** OpenCode stores them with no plugin hook, so they stay on the context path (cleaned when sent, stored as they were); attachments are not touched either. Not covered: OpenCode's raw shell output file, anything stored before the option was turned on. Checked live (OpenCode 2.6.7, isolated server): with it off the stored tool result holds the invented value; with it on neither the database nor its WAL does.
- **Incremental redaction pass** (`redact.source.incremental`, default `true`, only with source redaction on). A per-session watermark in plugin storage (last settled message id, hash of the pattern set, keyed fingerprints of the exact secrets; no text): a session without a mark gets the existing full context redaction for the send and a background pass in 8 ms slices; afterwards only messages after the mark are scanned (exact values through one combined matcher, generic detectors on new text only). A revert moves the mark back, a new secret triggers a pass with only that secret, a pattern change resets it. Until the first pass ends, nothing is sent unscanned. Measured on a synthetic 8.7 MB session: step after the first pass ~10 ms (max ~14 ms) against ~78 ms for the 2.4.13 warm cache; background pass ~1.45 s with a longest event-loop block of ~12 ms. Limit: after a restart the stored mark is trusted.
- **Mirror with OpenCode's `env_secret` table** (`cred.env.mirror`, opt-in, off by default, global config only). **OpenCode's table is plain text:** turning this on copies the values of every entry with an `apex:env` field into OpenCode's database unencrypted. Two-way sync of global-scope rows only, written directly to the database (checks the table and columns first, never creates or migrates it, short `BEGIN IMMEDIATE` transactions with `busy_timeout`; the path is the one `usage.dbPath` resolves). Newest wins on a conflict and the other value is kept as a new entry; deletions never propagate; a row only OpenCode has is imported as an entry. Turning it off removes nothing; the RPC `apex-env` `mirror.remove` deletes the rows apex mirrored that are still safe to delete.

## [2.4.13] — 2026-12-23

The swarm can fan work out from a Code Mode script. Everything new is opt-in under `swarm.fanout` (global config only, default off); a 2.4.12 config behaves the same and no prompt or tool list changes while it is off. Checked live on OpenCode 2.6.7 (apex_agent, apex_worker, lanes, abort and the join order); `apex_llm` could only be checked up to the host's own answer, because the free gateway refuses direct generations.

### Added
- **`apex_agent`** `{ role, prompt, schema?, label?, retries?, model? }`, callable from Code Mode: one swarm subagent as a child session of the caller, awaited. Roles: explore, researcher, fixer, oracle, git-ops, observer (writers too); not build, not custom agents. The call asks for the `subagent` permission of the caller's own session, so the swarm's lanes and the person's rules decide, and `experimental.subagent_depth` is honoured. `schema` is answered through `apex_return` (visible only to children launched with a schema), an invalid answer goes back to the child up to `retries` (default 1, cap 3). Limits per root: 4 at once, 30 an hour, a deadline per child; extra calls queue or fail with a clear message. A call that is aborted, the caller's turn or session being stopped, the deadline and the plugin unloading stop the children. `model` may be any `provider/model#variant`; a quota-blocked provider runs the role's model and the result says so. `[step N]` links the child to the plan, and the stuck watcher skips fan-out children.
- **`apex_llm`** `{ prompt, schema?, model? }`: one tool-less generation through `ctx.experimental.generate.text` (guarded with `hostHas`), fast tier by default, redacted prompt, own hourly cap.
- **`apex_worker`** (`start`, `ask`, `stop`, `close`): a child that keeps its context. Closes after `workers.idleMinutes` idle (10), when its caller's turn ended and did not return, and on unload.
- `@speed` in swarm models: `provider/model#variant@speed` is the model `<id>-<speed>` when the catalogue has it (OpenCode `model_speeds`), else the base model with one log line.
- Promotions (`model_promotions`): the model card carries `promotion { factor, until }`, `apex_swarm_models status` shows it, and a tiered model whose promotion is about to end or has ended is flagged once. No model is changed by itself.
- Skill `apex-fanout`, loaded only with the fan-out on.
- Settings `swarm.fanout.enabled`, `maxConcurrent`, `maxPerHour`, `deadlineMinutes`, `overflow`, `llm.enabled`, `llm.maxPerHour`, `workers.enabled`, `workers.idleMinutes`.

### Fixed
- With OpenCode's `experimental.subagent_join` on, a plan step is delivered when the child's **report** reaches the parent (`session.inbox.enqueued`, `metadata.source: "subagent"`), not when the child's run first ends, which comes before the held report (10 s against 64 s on 2.6.7). A report with NEEDS blocks the step; a child that never reports closes it after 10 minutes. Flag off: unchanged.
- With that flag on, a report whose child ended while apex was reloading also delivers its step.

## [2.4.12] — 2026-12-23

The plan gets closer to replacing OpenCode's todo list. Everything new is opt-in; a 2.4.11 config behaves the same and the prompts do not change while the keys are off. The step checks and the `todowrite` alias were checked live on OpenCode 2.6.7.

### Added
- **Steps with a check** (`plan.checks`, global config only). A step may carry `files` and `check` (a shell command). At the end of the turn apex runs the checks of the steps whose files changed or that were marked done, with no model: pass → verified; fail → the step reopens with the redacted tail in the recitation. The check runs through the shell tool with the permission rules of the agent that wrote it (the same path as its own commands); a denied or `ask` check is not run and the step says so. One at a time per session, never while the session runs again, a timeout (`plan.checkTimeoutSec`, default 120) kills it with its children, no rerun until a step file changes, never taken from a project file.
- A failed check wakes the model only for a step it had called done, and at most 3 times in a row; after that it is told to ask the person. Work in progress may fail its check quietly.
- **Progress without the model** (`plan.progress`): an edit on a pending step's `files` moves it to in progress.
- **`todowrite` alias** (`plan.todoAlias`): `todowrite` with OpenCode's input shape, kept over the plan. A flat list merges into the tree without dropping steps, links, checks or verified states. A subagent's list never touches the plan of its root. Not registered when OpenCode's own is on.
- **Plan bar** (`plan.bar`, TUI): goal, steps with state, active child, ready steps and elapsed time in the sidebar. Desktop has no bar yet.
- `plan.view` steps carry `check`; its reply carries `bar`.

### Changed
- `plan.ts` split into `core/plan-*.ts` modules, no behaviour change.

## [2.4.11] — 2026-12-23

A Live output view for the shell commands of a session and its subagents, while they run. Server side checked live on OpenCode 2.6.7.

### Added
- **Live output view.** Desktop: a «Live output» panel («apex: open live output»). TUI: `/apex-live-output`, a panel beside the session. It lists the shell commands that run in the session tree (yours and your subagents') or ended in the last 15 minutes, with agent, state, exit code and size, and follows the one you pick: auto-scroll that stops when you scroll up, copy. The list refreshes on events (nothing polls it); the output is read once a second only while the command runs and the panel is open. OpenCode already streams a command in its own transcript row (Desktop and TUI) and has a shell dialog in the TUI subagent popup; what it lacks, and this adds, is one list of every command of the tree. It needs `modules.ui` (where the `apex-ui` RPC lives), not `workbench.enabled`. See [docs/LIVE-OUTPUT.md](docs/LIVE-OUTPUT.md).
- `shell.liveOutput.autoOpen` (default `false`): the view opens by itself when a command starts in the session you look at.
- RPC `apex-ui`: `shell.list` `{ sessionID }` and `shell.read` `{ sessionID, id, offset? }` → `{ text, partial, next, size, from, skipped, done, status, exit? }`, and event `shell.live` (ids only). Commands come from OpenCode's `shell.created`/`shell.exited` events (a push) seeded by `GET /api/shell`; the job list was tried and does not list foreground commands. Reads are at most 64 KB; a first read of a long log starts near its end (a 210 MB log: first read in about 6 ms).
- The output is shown clean: no terminal escapes, a progress bar keeps its last state (`\r`), complete lines only (the line being written is held), never cut inside a UTF-8 character or a PEM key block. It passes through apex's strict redactor before it leaves the server, so a secret split between two reads never shows; with no redactor at all nothing is returned (`no-redactor`).
- Paths: the client never sends one. The file comes from OpenCode's own event and is checked on every read (OpenCode's output name, inside this process's `<data>/opencode/shell/<project>/`, real path inside the real shell directory, not a link, `O_NOFOLLOW`, regular file), and the command's session must be in the asking session's tree and project.
- `shell.unbuffer` (opt-in, default `false`): through the `shell` hook `create.before`, adds `PYTHONUNBUFFERED=1` and `GIT_FLUSH=1` to every shell command, never over a variable already set. Live, a Python loop printing once a second showed nothing until it ended without it, and one line per second with it. Not in this release: `stdbuf`, `LD_PRELOAD`, anything about pipe internals.

### Not checked by eye (needs a person)
Open a session in Desktop and in the TUI, start `for i in $(seq 1 20); do echo tick $i; sleep 1; done` (also one run by a subagent), and look for: the list shows the command; the output grows each second; it follows the end and stops following when you scroll up (Desktop `stickBottom`, TUI `stickyScroll`); Copy puts the command and output on the clipboard; a hidden Desktop panel stops reading (it relies on the panel not being drawn while hidden); `shell.liveOutput.autoOpen: true` opens the panel on a new command.

## [2.4.10] — 2026-12-23

`idleCompact.mode: "hold"` (opt-in): the summary of an idle session is written while the prompt cache is still warm, and used only if you come back once it is cold. Back earlier, nothing changes. Checked live on OpenCode 2.6.7.

### Added
- `idleCompact.mode: "hold"` (default `"eager"`: exactly the 2.4.8 behaviour). Shortly before the prompt cache expires (90 % of its life) a copy of an idle root session with at least `idleCompact.minTokens` (100000) tokens writes the summary with OpenCode's own template and the session's own model, so it reads the warm cache. The summary is **held** in memory and the session does not change. You come back with a warm cache: it is discarded. You come back with a cold cache: it is applied before your message is processed (a `prompt` hook asks for a steered compaction, which OpenCode runs ahead of any prompt, and the `compaction` hook hands it the held text, so no model call is made). Any other compaction of that session (automatic, `/compact`) is served from it too. See [docs/CONFIG.md](docs/CONFIG.md#idle-compact) for the order, the boundary, what discards it and what was not verified live.
- The held summary is tied to the history it covers (last message id, count, hash of the ids, model, no revert) and discarded on any change: revert, edit, another compaction, model switch, archive, new messages before the boundary. Messages after the boundary are kept verbatim (`keepID`). An empty, much too short, errored or not-a-summary reply is discarded and counted. Held text goes through the redaction apex uses for anything it stores, lives only in memory, and does not survive a server restart.
- Cost guard: one summary per idle period, `idleCompact.maxSummariesPerDay` (6), one instance prepares, a log line with the tokens it cost and whether it was used; counters `prepared`, `used`, `discarded`, `fallback`, `summaryTokens` in the `idleCompact` tour stats.
- `idleCompact.cacheMinutes` (cache life when the model does not say; otherwise the model's `cache.ttl`, else 60) and `idleCompact.applyOn: "expiry"` (fallback: apply when the cache expires instead of when you return).
- Nothing is prepared while OpenCode's own experimental `idle_compaction` flag is on (read from the server's `OPENCODE_FLAGS` and `GET /api/config`); if it cannot be read, nothing is prepared.
- With learning on, its dump runs before the summary (bounded by `advisor.learn.beforeCompact.timeoutMinutes`), and the compaction that follows skips its own.
- After any compaction, one ephemeral note lists the session's own subagents and background jobs still running, in the same block as the plan recite (`core/open-work.ts`); nothing when none are open.
- `swarm.compactionAgent` (opt-in, own key): OpenCode's `compaction` agent runs on the `fast` tier when you gave it no model. See [docs/SWARM.md](docs/SWARM.md#the-compaction-agent-swarmcompactionagent-opt-in).

## [2.4.9] — 2026-12-23

The stuck watcher sees which sessions are really running. Since 2.4.7 it could miss most stalled subagents.

### Fixed
- The watcher took every session that ever ran as running: OpenCode keeps `time.busy` when a run ends. It now compares it with `time.idle`, so a child that stopped without a report is seen, and an idle session is not called busy.
- After a plugin reload the watcher started blind: it asked for a session log that OpenCode 2.6 no longer stores, and could not read its format. The past now comes from the session list (when the last run started, ended and how). An interrupted run counts as stopped by the person.
- A parent's history is read once per child run, not on every 30 s pass, while no report is found.


## [2.4.8] — 2026-12-23

`swarm.safeDefaults` (opt-in): the permissions worth having come with the plugin, instead of being copied into opencode.json. The advisor and the librarian stay locked even with the guard off.

### Added
- `swarm.safeDefaults` (default `false`, global config only: a repository can neither turn it on nor off). With it, every swarm agent asks before `external_directory` (OpenCode's temp dir stays free), before the destructive shell commands (`rm -rf`, `sudo`, `chmod -R`, `chown`, `dd`, `mkfs`, destructive git, `publish`, `docker system prune`, `kill`, `pkill`; the git ones extend `GIT_DESTRUCTIVE`) and before an MCP tool that writes (one rule for all servers: by the verb in the tool's name, since OpenCode does not hand the MCP annotations to plugins; unknown verbs ask; reads are free; apex's own servers are left alone). It only raises `allow` to `ask`. An explicit rule of the person in their global OpenCode config wins; a blanket `shell: allow` does not count. It also fills in, only for the keys the person did not set: `swarm.strictLanes` `true`, `advisor.timeoutMs` 45000, `advisor.conversationMessages` 5, `advisor.actions` `["shell", "execute", "write", "edit", "external_directory"]`. See [docs/SWARM.md](docs/SWARM.md#safe-defaults-swarmsafedefaults-opt-in-in-248).
- A download run by an interpreter (`curl x | sh`, `eval "$(curl …)"`) asks. OpenCode splits a pipeline into one resource per command, so a pattern like `curl * | *` can never match; the check looks at the call's resources together.
- `/apex-swarm permissions [agent]`: what each swarm agent may do on sample calls, and which layer decides (your rule, the role lane, an apex safe default, the temp dir).

### Fixed
- The advisor and the librarian could run with the person's whole permission set when the guard was off (`modules.guard: false`) or only reporting (`guard.mode: "report"`): OpenCode appends global rules after the plugin's own, so a global `shell: allow` beat their built-in `deny *` and nothing lowered it. A hook now applies their built-in rules (and the person's own `guard.agents`) whenever the guard is not enforcing. With the guard enforcing, as by default, nothing changes: it already lowered that allow.

### Changed
- `researcher` first checks how the project uses a library before recommending; `build` sends a question that mixes local code and external docs to `researcher` alone, and continues the `researcher` session already open on a topic (passing the paths `explore` found) when `explore` asks for outside research.

## [2.4.7] — 2026-12-23

The stuck watcher sees stalled subagents: a child that stopped without a report, a session that did not go on after a compaction, an orchestrator that did not react to its children. It runs in the modes it already had.

### Added
- Before a child is called unreported, the parent's own history and inbox are read, so a dropped event is not taken for a stalled child; when they cannot answer, nothing is flagged.
- Three rules for the sessions the swarm launches (`core/stuck-rules.ts`): `idle-no-report` (a child's run ended and no report reached its parent), `post-compaction-stall` (a child compacted and did not go on), `orphaned-children` (the orchestrator is idle with a child's report unread, or a stalled child its own note did not move). A child counts as finished when its report is in its parent's inbox (`session.inbox.enqueued` with `source: "subagent"`), not when it goes idle: with `subagent_join` OpenCode holds the report while background work runs. Never flagged: a pending permission or form, a running job or shell or busy descendant, a held report, a retry with a backoff ahead, a compaction in progress, a step still streaming, a session the person wrote in or stopped, a child that already reported, archived or reverted sessions, helpers, Code Mode workers and automation runs. How each is recognised: [WORKBENCH.md](docs/design/WORKBENCH.md#swarm-children).
- Children have their own thresholds, shorter than a root session's (`maintenance.stuck.childBusyWarnMin`, `childBusyActMin`, `childJobSilentMin`, `childIdleMin`, `postCompactionMin`, `orphanMin`, `childEscalateMin`, `personQuietMin`) and two caps besides `maxActionsPerHour`: `childMaxActionsPerHour` (per child) and `childMaxActionsPerHourAll`. Defaults and reasons in [docs/CONFIG.md](docs/CONFIG.md#swarm-children-the-stuck-watcher).
- Action order for a child: first one silent note in its own session (carry on, or hand in the report with a `NEEDS` block; it wakes an idle child). Only if that does not help within `childEscalateMin` do the existing steps follow, and the orchestrator gets one note, naming the child, its plan step, its state and since when, only when it must decide. Nothing reaches a session the person is writing in, and a session the person stopped is not woken: the person's interruption is told from apex's own by the ledger.
- `maintenance.stuck.gate: "open"` (opt-in; default `"earned"`, the 2.4.6 gate): `unattended` acts from the first day and closes itself when false positives reach `gateCloseAtFalsePositives` (2) inside `gateWindowHours` (24). A false positive is an action marked with `maint.review` (which now accepts the watcher's own actions), or one the person answered within 2 minutes by stopping, reverting or writing in the session. A closed gate falls back to supervised, says so once, survives a restart, and is reopened with the new `maint.gate` method.
- `maintenance.stuck.standalone` (default `false`): the watcher runs from its mode alone, without `workbench.enabled`. With the default it still needs the workbench, as in 2.4.6. The `maint.*` methods answer in standalone mode too.

## [2.4.6] — 2026-12-23

Piper and other Spanish-only voices say English terms the way a Spanish speaker does. Opt-in.

### Added
- `voice.tts.spanglish` `"respell"` (engines `openai` and `piper`): English terms in the Spanish parts of a read are respelled before synthesis (`commit` → `comít`, `docker` → `dóquer`), about 735 of them, worked out from the built-in pronunciation table (`core/voice/respell.ts`). `voice.tts.respell` adds or changes spellings. It uses the plain speech route, so the server needs no phoneme routes and `voice.tts.speeds` applies; it takes the place of `voice.tts.openai.mixed` when both are on.


## [2.4.5] — 2026-12-23

apex keeps working on OpenCode 2.6.0 and later: a feature this OpenCode cannot run is turned off with one log line instead of taking the plugin down. The advisor's and librarian's sessions share one folder and stay archived.

### Added
- Compatibility with OpenCode 2.6.0 and later (`core/compat.ts`, [docs/COMPAT.md](docs/COMPAT.md)). It looks at what the host has (`hostHas`), not at its version: a piece that is missing (phone-push hooks, `ctx.mcp.transform`) turns off only the feature that needs it, with one line in the log. Each module registers through `isolate`: if one cannot register on this OpenCode, it is turned off with one line and the others keep working. `redact`, `cred` and `guard` are not isolated: a failure there stays loud instead of failing open.
- The stuck watcher says once when this OpenCode (before 2.6.4) cannot cancel a job quietly: the cancel still goes out, but the session also gets OpenCode's own cancellation notice. The only decision made by version, because it is a parameter of an HTTP route and cannot be probed.
- `scripts/typecheck-host-matrix.mjs` (`npm run typecheck:host`): typechecks the server code and the TUI client against `@opencode/plugin` 2.6.0, 2.6.3 and latest, installed in a temp folder without touching this checkout. New workflow `.github/workflows/ci.yml` (pull requests and pushes to main, read-only token, no secrets): build, typecheck, typecheck:client, tests, check:install, and that matrix (`latest` may fail without blocking).
- `docs/COMPAT.md`: what apex uses of OpenCode (server context, hooks, TUI, HTTP routes, database tables, Desktop GUI contract) compared at 2.6.0, 2.6.3 and 2.6.6/2.6.7. The published `@opencode/plugin` types are identical in all of them; the Desktop GUI part needs 2.6.4 (contract 1.22).

### Changed
- Helper sessions are archived BEFORE each prompt, and the prompt waits for it, through one helper (`ensureArchived`, `core/quiet-sessions.ts`), as OpenCode's own `home_memory` does. Before, the advisor did not wait when it reused a stored session and did not check when it reused a cached one, and the `tools.run` runner session was never archived. OpenCode does not unarchive a session on a prompt (nor refuses one for being archived): only `session.update({ archived: false })` and `PATCH /api/session/:id` do. An archive failure never blocks the helper: it is logged once and the work goes on.
- The advisor and the librarian share one folder, `<tmp>/opencode/apex-<uid>/helpers`, instead of `<tmp>/opencode-apex-<uid>/advisor` and `/librarian`: OpenCode keeps one location per folder, with its own MCP connections, so there is one fewer. The folder is created private (0700) and only when every step is yours (a symlink, a folder of another user or one open to others is refused: the helpers do not run, and the log says why), because it sits in a folder other users can write to. A folder set in `advisor.location` or `advisor.librarian.location` still wins. Sessions that live in the old folders are still recognised as helpers (by their metadata); they are not reused, a new one is created in the new folder and the old one stays, archived. In the shared folder the advisor's turn is told from the librarian's by metadata, not by folder. The old folders are removed only when unused (see docs/ADVISOR.md). If you keep apex out of Hindsight with a `paths` entry, add `/tmp/opencode/apex-<uid>`.

## [2.4.4] — 2026-12-23

Local read-aloud with Piper, and a fallback between engines: when one cannot read a part, the read goes on from there with the next one you listed. Both are opt-in.

### Added
- `voice.tts.engine` `piper`: read-aloud with [Piper](https://github.com/OHF-Voice/piper1-gpl) on your machine. The apex daemon starts and owns one Piper HTTP server process (loopback only, no shell, reduced environment, started on first use, stopped after `voice.tts.piper.idleMinutes`, with the daemon, or when its config changes; restarted once if it dies mid-read). Kept loaded, a sentence takes about 0.1 s instead of the CLI's 0.4 s load. Config: `voice.tts.piper.command`, `voice.tts.piper.voices` (`es`, `en`; each sentence uses its language's voice when both are set), `voice.tts.piper.idleMinutes`; speed from `voice.tts.speeds` and `voice.tts.speed`. Piper is GPL-3: apex never bundles, downloads or installs it. Nothing leaves the machine, so no consent form and no redaction. Clear one-line notices for a missing command or module (with the install hint), a missing voice file, or a slow start. See [docs/CONFIG.md](docs/CONFIG.md#read-aloud-with-piper-local).
- `voice.tts.fallback`: an ordered list of engines (`system`, `model`, `openai`, `piper`) to continue with when the engine in use cannot read a part (unreachable, timeout, 5xx after the retry, quota or rate limit, missing or refused key, Piper missing). The read continues from the same part: nothing already heard is repeated and no text is skipped, and it stays on that engine for the rest of the read. A stopped read never falls back. A remote engine in the list keeps its own consent and redaction (denied or nobody to ask: skipped); one that is not listed is never reached. The strip says once per read that another voice is reading and why. After a quota with a known retry time the engine is not asked again before that time. Empty by default: behaviour unchanged. See [docs/CONFIG.md](docs/CONFIG.md#fallback-between-read-aloud-engines).
- A part the system voice takes in a fallback comes back as text for the window to speak (`voice.part` reply `{ audio: null, engine: "system", text, lang, rate }`); `voice.part` and `voice.speak` replies may carry `notice`. Older windows and servers keep working with each other (docs/WORKBENCH.md).

### Security
- `voice.tts.piper.command`, `voice.tts.piper.voices` and `voice.tts.fallback` are global config only (`SENSITIVE_CONFIG_PATHS`): a repository cannot make apex run a program, read a file, or send text to a remote engine.

### Fixed
- Memory sync still held a page back when it mentioned a marker with three dots ("[SECRET:...]"): only a marker with its ciphertext counts now.

## [2.4.3] — 2026-12-23

Reliability: redaction markers no longer break paths, memory recall and the plan recite work with redact off, and the swarm stops refusing read-only commands and tests its roles are allowed to run.

### Fixed
- Redaction markers no longer break paths. A `.kdbx` protected field equal to the OS username, the hostname or a segment of the home or project directory is not masked (it turned `/home/<user>/x` into `/home/[SECRET:…]/x`); apex logs one warning per entry and field, never the value, and the value still works as a credential. A literal that is exactly one whole segment of a filesystem path and reads like a name is left readable; a random-looking token in a path or a URL is still masked. See [docs/REDACT.md](docs/REDACT.md#markers-never-break-paths).
- With `modules.redact` off, markers in tool arguments are still restored (one cheap check for the marker prefix; `restore.toolInput` is respected, and no hook rewrites messages).
- Memory recall, the plan recite, the advisor and learn auto-apply no longer stop when `modules.redact` is off: their text goes through the lazily compiled redactor (always strict). With no redactor at all they still send nothing.
- The same secret gives the same marker for the same key (the IV comes from an HMAC of the secret, not from the random generator), across steps, sessions and restarts. Older markers still decrypt.
- Wiki log entries: body lines that start with `## ` or `Superseded:` are escaped whether or not the entry has a source, so user text cannot split an entry or mark it superseded.
- Reverting a memory proposal is refused, with the reason, when the entry was edited after the apply, instead of overwriting that edit.
- The daemon no longer walks the local model runtime's `node_modules` on every status call: the size is read once with async I/O and remembered until an install, prune or remove.
- The usage store opens the OpenCode database the daemon names (`APEX_USAGE_DB`, then the global `usage.dbPath`, then `auto`); a `dbPath` in a request body is ignored.
- Reads of OpenCode's database and of the usage rollup wait up to 5 s for a lock (`busy_timeout`) instead of failing with `SQLITE_BUSY`.
- A credential entry request whose `take` reply was lost (the daemon already handed the values over) is cancelled at the next step instead of waiting for its deadline.
- Swarm role policy: `sed -n 10,20p file` (numeric print forms only, never `sed *`) no longer breaks read-only chains for the oracle, researcher and explore; a leading `/usr/bin/`, `/bin/` or `/usr/local/bin/` is ignored when matching (`/usr/bin/bun test` now passes for the oracle, `/usr/bin/git push` still hits the git rules); git-ops may write its commit-message and PR-body files in OpenCode's temp directory, and nowhere else (`..` and symlinks are resolved first).
- `tempAccess` no longer treats `/tmp/opencode/../x` as inside the temp directory.
- Docs: `notifications.quietAgents` only skips pushes; the archiving applies to apex's own advisor and librarian sessions (`docs/design/WORKBENCH.md` said otherwise).
- Memory sync skipped a whole page when its text only mentioned a marker ("[SECRET:…]"). Only a real marker or a real secret holds a page back now, and the warning names the line.

## [2.4.2] — 2026-12-23

Read-aloud through any OpenAI-compatible speech server, your own or a paid one, with Spanish and English mixed in one reply. It is opt-in (`voice.tts.engine` `openai`): the default stays the system voice.

### Added
- Mixed Spanish and English read-aloud (`voice.tts.openai.mixed`, Kokoro-FastAPI phonemes): a Spanish part with English terms (or, for es-419, z, c before e or i, ll) is one interleaved Kokoro IPA string, sent to `/dev/generate_from_phonemes` with `voices.es`. Its Spanish IPA comes from one `/dev/phonemize` call, its English IPA from a built-in table (`core/voice/english-ipa.json`), a per-process cache, or one more phonemize call. The reply is the server's audio: WAV from Kokoro, or the `voice.tts.openai.format` of a gateway (`voice.tts.speed` does not apply to these parts). English parts and fallbacks use `/v1/audio/speech` with `voices.en` and `voice.tts.speed`. Latin American seseo by default. Each part has one language; parts still hold several sentences. The server reads the next part while the current one plays (`core/wb-voice-rpc.ts`, `core/voice/code-switch.ts`, `core/voice/speech.ts`). A "/" is read as "slash" (not between two single letters such as "y/o", nor in "and/or"), and "apex", "main" and "redeploy" in English.
- Read-aloud through any OpenAI-compatible speech server (`voice.tts.engine` `openai`, `voice.tts.openai`): Kokoro-FastAPI, Speaches, a Piper server or OpenAI; one voice per language with `voice.tts.voices`; audio format with `voice.tts.openai.format` (`mp3` default, `opus`, `wav`) (`core/voice/openai-speech.ts`, `core/wb-voice-rpc.ts`).
- Read-aloud starts sooner: the openai engine's parts are ramped (`core/voice/speech.ts` `splitSpeechParts`): a first part of about 60-110 characters, then each part up to 1.4 times the one before, up to 400. Only the openai engine ramps and prefetches; the model engine keeps 250-400 character parts.

### Changed
- Read-aloud says what a listener needs instead of spelling everything out, with every engine: a URL is its host, a long path is its last segment, a table row is its cells with commas, `km/h` and `MB/s` are words, and a redaction marker is "hidden secret" (`core/voice/speakable.ts` `tidyForSpeech`, after redaction).

### Fixed
- Read-aloud with the speech model: a provider's quota or rate limit shows its retry time in the strip and ends the read, instead of "did not read the text" for every remaining part (`core/wb-voice-rpc.ts`).
- Read-aloud with the openai engine: a part whose connection drops, or that gets a 502, 503 or 504, is tried once more before the read ends. A timeout, a refused key and a quota or rate limit are not retried.

## [2.4.1] — 2026-12-23

Redact stops blocking the server in large sessions. Also in this release: apex loads faster (the daemon is checked in the background, once per process) and the memory-design research notes (not in the package).

### Fixed
- Redact no longer rescans the whole history on every step. The engine of the `context` hook remembers the redacted form of each text (64 characters or more, up to 16 M characters, oldest first) and compiles the active patterns once per pattern set; a new `.kdbx` entry clears it. In a 1,500-message session a step took about 35 s on the server's main thread, long enough for the desktop app to call the background service unresponsive and replace it, which resumed the session and blocked again in a loop. Measured on that session: about 2.3 s before, 0.1 s from the second step. The same text keeps the same marker from one step to the next, so the prompt cache is no longer broken by new markers. The RPC engines (`redact.process`) still scan every call, so each call reports its findings.

### Changed
- Faster load: the daemon check no longer holds up plugin load. It runs in the background, once per process (`endpoints.ts`, single-flight); about 474 → 265 ms per location.

## [2.4.0] — 2026-12-22

Credential requests reach the interface you use: the apex dialog in Desktop and OpenCode Web (it opens by itself; a strip above the composer reopens it), the TUI dialog, or a native form with a one-time secure page in the OpenCode app. See [docs/CRED.md](docs/CRED.md).

Workbench phases 1 to 3 ship too. Everything new in them is experimental and off by default: set `workbench.enabled` to `true` to turn it on. With the switch off, the plan panel, the `/apex-settings` page and the workbench wait for the switch. The user guide is [docs/WORKBENCH.md](docs/WORKBENCH.md); the design is [docs/design/WORKBENCH.md](docs/design/WORKBENCH.md).

### Added
- Desktop credential dialog: opens by itself; Esc, the X or a click outside hides it, and a strip above the composer (`gui/init.ts`, slot `composer.before`) reopens it. Only Cancel cancels the request. The same GUI plugin loads in OpenCode Web, which runs third-party GUI plugins since OpenCode 2.6.6. Its trust is a hash of its files: after a `gui/` change, Reload and approve the plugin in Settings › Extensions › Plugins. See [gui/README.md](gui/README.md).
- Several UIs per credential request: up to 4 (Desktop, Web, TUI) claim the same request (`MAX_CLAIMS`); the first submit or cancel settles it, from any of them or from the phone, and the others close.
- A window that opens or reloads (or enters a session) gets the open credential requests from `cred.pending`, so a request is no longer orphaned by a reload. Claims carry the window's presence instance: a window that is gone no longer blocks the phone fallback or fills the 4-UI cap.
- Submit-time validation in every UI and on the phone page (`422`): allowed kinds, required fields and a secret of at least 6 characters. A failed check keeps the form open with a field message.
- Phone page: the code is typed on the page; 3 wrong codes in total kill the page and the request is cancelled. The first browser that opens the page holds it: another browser ends the page (`contested`) and the request is cancelled, with no rebinding. A generic push notice ("A credential request is waiting in OpenCode", no names) is cleared when the request settles.
- `plan_view` MCP App (`ui://apex/plan`) on the apex MCP server, with a Refresh button (`plan_refresh`): rendered on the Desktop app and on Android (with OpenCode's experimental `mcp_apps` flag); text elsewhere. The server speaks MCP protocol `2026-07-28` (`server/discover`). See [README.md](README.md#mcp-app-plan_view).
- `workbench.enabled` (default `false`, experimental): the one switch of the workbench. Every `usage.*`, `maint.*`, `voice.*` and `plan.gantt` call answers `{ code: "disabled" }` while it is off; `workbench.status` reports it. The daemon's `/workbench/*` routes answer 404 unless the plugin says the switch is on.
- Usage store (experimental, off by default): the daemon reads the OpenCode database read-only and keeps an incremental rollup (`usage.summary`, `usage.models`, `usage.tools`, `usage.timeseries`, `usage.audit`). It starts on the first usage request, not at daemon start. Config: `usage.dbPath`, `usage.rollupMinutes`.
- Plan views (experimental, off by default: set `workbench.enabled`): list, compact and Gantt in the Desktop plan panel and in the TUI (`g` cycles the view). The Gantt layout is computed on the server (`plan.gantt`).
- Recall and attempt recording (experimental, off by default): the attempt ledger records `promptHash`, `briefTpl` and `catalogFP`; wiki recall writes one line per decision to `apex/memory/recall-YYYY-MM.jsonl`. `advisor.learn.recall.holdoutPct` takes effect only with the switch on.
- Stuck-agent watcher (experimental, `maintenance.stuck.mode` default `shadow`, runs only with the switch on): logs what it would do for busy, silent, pending or failing sessions. `maint.stuck`, `maint.act` and `maint.history` read and act on it.
- Voice strip (experimental, off by default: `workbench.enabled` and `voice.enabled`): push-to-talk dictation in the Desktop composer, through a local Whisper or an opt-in remote engine. Read-aloud uses the system voice.
- `notifications.quietAgents` (default `apex-advisor` and `apex-librarian`): the sessions of these agents send no push and no unread note. This is the 2.3 behaviour, now a setting.
- Settings page in Desktop (`gui/settings.ts`, schema-driven, writes the JSONC file and keeps a `.apex.bak` backup) and `/apex-settings` in the TUI (experimental, opens only with the switch on).
- Phone credential requests (add, edit and show): the push carries a 2-digit code only (`apex: code 47 for the secure credential page`, with attention). Each code push, resends included, goes under its own archived child session, so it shows even while the request's session is open (the in-app browser included). The phone form has one link to a one-time secure page; the person types the code on the page before saving (entry) or showing (show), 3 tries, then the request cancels. Saving on the page takes the values at once, and a GUI or TUI can take over the request (`phoneOpen`). Typing the secret in the OpenCode app is gone. See [docs/CRED.md](docs/CRED.md#opencode-mobile-app).
- Phone page: the code push goes out when the page is opened (not at request start), a "Send the code again" button (3 resends, 15 s apart) resends it, and the page says to pull down the notification shade. See [docs/CRED.md](docs/CRED.md#opencode-mobile-app).
- Phone edit keeps the current secret when the secret field is empty. The phone page does not show the stored values, so an empty URL, username, header or notes keeps its current value; clearing one takes the Desktop dialog or the TUI.
- Workbench dashboards (experimental, off by default: `workbench.enabled`): the Desktop workbench panel with tabs Models, Tools, Failures and Stuck, with charts (`gui/workbench.ts`, `gui/charts.ts`), and the TUI page `/apex-workbench` with the same tabs (`client/tui-workbench.tsx`). Every tab answers `disabled` while the switch is off. See [docs/WORKBENCH.md](docs/WORKBENCH.md).
- Failure attribution (experimental): `usage.failures` groups failures by instruction hash (rate before and after a hash change), by agent or by tool. Policy refusals are counted apart from failures.
- Memory manager (experimental): a Memory tab in Desktop and in the TUI to browse, edit, supersede and restore wiki entries. Each change keeps a snapshot, so `memory.restore` can go back to an earlier version. Superseded entries are never recalled. `memory.effect` reports the recall effect with intervals, and `memory.label` records relevance labels. `memory.list` answers `scopeApplied` (`project` when the project filter applies, `global` otherwise). Every write emits `memory.updated`.
- Proposals (experimental): one envelope for memory, route, prompt, user-file and maintenance changes, with a Proposals tab in Desktop and in the TUI. `workbench.autonomy` (`manual`, `supervised` or `unattended`) limits what applies without asking; `workbench.unattendedDailyCap` (default 3) limits unattended applies per day. Every apply keeps a snapshot and opens a watch window (`workbench.watchDays`, default 7). The engine runs every 10 minutes. Every change emits `proposals.updated`. Inside the window, route changes are checked against live swarm attempts: after 15 closed attempts since the apply, a promoted model whose first-try interval tops out below the lower bound of the model it displaced is reverted (unattended) or marked "revert proposed" (supervised). Other kinds have no live check; revert them from the Proposals tab. The first change to a memory entry stores a copy of the original, so it can be restored.
- Unattended maintenance (experimental): with `maintenance.stuck.mode` set to `unattended`, rungs 1 to 3 (nudge, interrupt, quiet job cancel) run alone only while the false-positive gate is open. The gate counts only detections a person reviewed (`maint.review`), and it is closed by default. Rungs 4 and 5 never run unattended. Rung 6 is reported on the `maint.alert` event.
- Read aloud (experimental, off by default: `workbench.enabled` and `voice.enabled`): a **Read aloud** item in the assistant message menu and the speaker in the voice strip. Code blocks are skipped. The system voice is the default, read at `voice.tts.rate` (0.85 by default, slower than the platform's normal speed). Remote speech is opt-in and uses the speech models that OpenCode connects: `voice.tts.engine` `model` with `voice.tts.model` (e.g. `google/gemini-3.8-flash-lite-tts`); OpenCode holds the key. The reply is redacted and cut into parts of 250 to 400 characters, each one request to the provider; the first part plays while the next is generated, so speech starts in seconds. Read-aloud is allowed once per session (asked on the session's first reply; kept until the plugin reloads). A model that does not read shows its reason in the strip; the system voice never reads instead. Stop ends the read on the server. RPC `voice.models` lists the models; `voice.speak`, `voice.part` and `voice.stop` carry the read. See [docs/CONFIG.md](docs/CONFIG.md#read-aloud-with-a-speech-model).
- Dictation over a remote engine (experimental): `voice.stt.engine` `deepgram` or `openai-realtime` (batch transcription). The daemon takes clips of at most 24 s; a longer `voice.maxSeconds` is clamped to that.
- MCP App `workbench_view` (experimental) on the apex MCP server, with `workbench_refresh` for its button: the last 14 days of usage, models, tools, failures and stuck sessions. It renders on Android with `mcp_apps` on; other clients get the summary as text (`mcp/workbench-app.ts`).
- Recall embeddings (experimental, off by default; `advisor.learn.recall.embeddings.mode`: `off`, `shadow` or `hybrid`, global config only): a local WASM model (`multilingual-e5-small`, 384 dimensions) in the daemon, installed and downloaded only after consent. Recall waits at most 300 ms for the semantic order, never starts the daemon, and always has the lexical order to fall back to. `shadow` logs the semantic ranking only. `hybrid` merges the two only while `memory.embeddings.eval` passes for the same model: hybrid nDCG@3 at least 10 % above lexical, p95 at most 300 ms, failures at most 5 %, at least 50 labelled deliveries, no rise in stale deliveries. A passed gate expires after 30 days or when the index changes by more than 20 %. `memory.embeddings.status` and `memory.embeddings.remove` report and remove the local runtime. See [docs/WORKBENCH.md](docs/WORKBENCH.md#recall-embeddings).
- Local Whisper dictation (experimental, `voice.stt.engine: "local-whisper"`, `whisper-base` q4): a dictation never waits for the download. While one background install runs it answers `preparing`; with no consent it answers `runtime-missing`. The Desktop strip shows the progress (`/workbench/voice/local-status`). Clips are capped at 24 s. Accuracy is limited, above all in Spanish; use `deepgram` for accurate dictation.
- Read-aloud `lang: "auto"` picks Spanish or English from the text; a tie speaks English.
- Several open projects (experimental): each project reads its own `workbench.enabled` and settings, and its stuck watcher sees only its own sessions. Memory and proposal updates reach every project's UI; maintenance alerts reach only their own project. One proposals engine runs per server, in the most recently opened project with the switch on.

### Changed
- Credential requests reach the interface the person is using. Each Desktop, Web and TUI instance reports the session it shows (`ui.presence`, `core/ui-presence.ts`). In `cred.mobile.mode` `fallback`, the phone form opens at once when only stale or unfocused UIs are on the session; with a UI in use, or no report yet, it waits 3 s for a claim. The phone form's title and text say it is for the phone app. See [docs/CRED.md](docs/CRED.md#routing-by-presence).
- The phone page shows a 2-digit code (`00` to `99`) that the person types in the form, instead of one of eight words to pick.
- The credential kind is a list of the allowed kinds on every surface (Desktop and Web dialog, TUI dialog, phone page and phone form) instead of free text.
- Each part of the Desktop window (credentials, presence, settings, plan panel, voice) attaches on its own: a failure in one is logged to the plugin console and toasted, and the others still attach (`gui/init.ts`).
- Automatic apex messages no longer show as user bubbles in Desktop or the TUI. Notes for the model (the memory nudge and dumps, plan reminders, parallel-session notices, hints, wiki recall, event and quota-failover notes) are description-less synthetic messages: the model reads them, the person sees nothing. Replies to commands you type (`/apex-plan`, `/learn-*`, `/advisor-stats`, `/apex-guard`) stay visible.
- The tour's first-run notice and the notice that apex removed a broad saved rule (`/apex-grants`) go to the plugin log only (`[apex.tour]`, `[apex.grants]`). Unfinished-step and background-process reminders no longer send a copy to you; the model still gets them.
- Advisor and librarian sessions send no phone pushes, except for a form or permission that needs you. Each of their passes ends with the session marked read and archived (`advisor.markRead`, default `true`), whatever the result. Before, only an answered advisor turn was marked read.
- The Desktop plugin is built from `gui/` only: the stale root `plugin.toml` (it pointed at `client/gui.tsx` and `client/settings-page.tsx`, which no longer exist) is removed. The export `./gui-experimental` (`gui/plugin.toml`) is new in 2.4.0; 2.3.2 had no such export.

### Security
- `cred.mobile.allowTyped` is retired: accepted and ignored, with one warning at load. Old configs keep validating. A device probe decides whether the phone gets a request: with no device registered (or no push API, or a failed send), entry and show are answered by the Desktop, Web or TUI only. Residuals: OpenCode counts stored devices, expired or paused ones included, so the probe means "a device is registered", not "reachable"; and another plugin's `send` hook can skip the push after apex's probe has seen it. Then the phone form shows a link with no code; the person can answer at the computer (the GUI or TUI takes over), or the request times out. See [docs/CRED.md](docs/CRED.md#opencode-mobile-app).
- Form answers no longer enter apex's in-memory event bus: the copy of OpenCode events drops `form.replied` answers before it emits them.
- `usage.failures` samples mask tokens (Bearer, `sk-`, `ghp_`, JWT), passwords in URLs, and `key`, `token`, `password` or `secret` values, including `access_token`, `refresh_token`, `client_secret`, `api_key`, `apikey`, `Authorization: Bearer` and quoted JSON `"password"`, `"token"` and `"secret"` values, inside the worker, before any client sees them, camelCase keys (`accessToken`, `refreshToken`, `clientSecret`, `privateKey`, `sessionToken`), `pwd`, `pass` and `credential(s)` values, every cookie of a `Cookie` or `Set-Cookie` header, and escaped quotes inside quoted values. Ordinary words such as `keyboard=` or `monkey=` stay as they are.
- `maintenance.stuck.unattendedMinDetections` must be at least 1, so the false-positive gate never opens with no reviewed detections. The whole `maintenance.stuck` block and `notifications.quietAgents` count only from global configs: a project's `opencode.json` can no longer lower the watcher's thresholds or silence agents.
- Credential requests settled while the phone page is still being created no longer leave the page published on the tunnel or the push uncleared.

### Fixed
- `daemon/runtime-lock.json` ships in the package: without it, local dictation (Whisper) and recall embeddings failed with ENOENT on first use, right after consent. `npm test` (and so `prepublishOnly`) now runs every suite, the workbench ones (`wb-*`), `quiet-sessions`, `cred-model`, `cred-pages`, `mcp-app` and `ui-presence` included.
- A failed answer, cancel or show in the Desktop credential dialog keeps the request open for a retry instead of dropping it, so an approval is no longer lost while the tool waits.
- A `refused` reply in the Desktop credential dialog (the window no longer holds the request) closes the card with a notice instead of keeping it open until the request expires; a failed call still keeps it open for a retry.
- Superseded wiki entries are no longer delivered through the first-turn User preferences share or the `apex_memory_search` line fallback.
- Usage: the sessions and stats queries are bounded (newest 5000 sessions, 500 roots per stats call, aggregates in SQL), so a large OpenCode database cannot exhaust the worker. `usage.failures` reads the newest 5000 sessions and only their instruction rows.
- Local dictation no longer waits behind a recall reindex: the reindex runs in batches of 8 entries, and dictation runs ahead of the queued batches in the model worker.
- Proposals: a failing apply retries with back-off and a failing automatic revert retries on later ticks; each writes once per attempt and stops after 3 failures, instead of writing `proposals.jsonl` on every tick. A success clears the failure count, so a later automatic revert gets its own three tries.
- The voice strip keeps retrying `voice.status` (every 30 s after six quick tries) instead of giving up, and the workbench panel no longer unmounts its tabs on a failed status read: only an explicit `enabled: false` turns it off.
- Read aloud with a speech model no longer needs `modules.redact`: with the module off, no hook rewrites messages, but the reply sent to the speech model (and the credential titles) still goes through the redaction engine, compiled on first use. Credential titles are now redacted even with `modules.redact` off. The first use may create the redaction key file (`~/.config/opencode/apex.key`).
- The plan panel no longer stays on "Loading the plan…": it read the plan before it knew the workbench was on, and a failed read (for example while apex reloads) was never tried again. It now reads once the switch is known, retries with a growing pause and says why a read failed.
- Read aloud on Linux without speech-dispatcher: Desktop lists espeak-ng voices by file (`roa/es`), and its own `Audio.SpeakAsync` refuses any voice id with `/`, answering false at once (the speaker only blinked). apex now passes the voice's language (`es`) instead, retries with the platform default when a voice is refused, and says so when no system voice speaks.
- An interrupted turn (`session.execution.interrupted`) now clears the advisor's in-flight markers, the idle-compact dump wait and the memory copy's wait, so the next turn does not inherit them. An interrupted advisor turn counts neither as an answer nor as a model failure.

## [2.3.2] — 2026-12-20

Hotfix. 2.3.1 was published to npm by hand, without the 2.3.0 changes and without a release. This version contains everything in 2.3.0 plus the 2.3.1 GUI change.

### Changed
- The GUI is migrated from `.cjs` to `plugin.toml` for OpenCode 2.6.3 and later.

### Included from 2.3.0
- Memory sync (`modules.memorySync`, default off): several machines share one wiki through a git repo. See [docs/MEMORY-SYNC.md](docs/MEMORY-SYNC.md).
- One wiki lock around all wiki writers.
- Mobile support for credential requests (`cred.mobile`).
- Swarm roles stay in their lanes by default; `swarm.strictLanes` for tighter limits.
- `callback.received` matches the callback name as well as the id.

## [2.3.1] — 2026-12-17

GUI migration from `.cjs` to `plugin.toml` for OpenCode 2.6.3. Published to npm by hand, without the 2.3.0 changes and without a GitHub Release. Use 2.3.2.

## [2.3.0] — 2026-12-17

Stable release of 2.3.0-beta.1 to 2.3.0-beta.4, with no code changes since beta.4. Highlights, detailed in the beta entries below:
- Memory sync (`modules.memorySync`, default off): several machines share one wiki through a git repo. See [docs/MEMORY-SYNC.md](docs/MEMORY-SYNC.md).
- One wiki lock around all wiki writers.
- Mobile support for credential requests (`cred.mobile`).
- Swarm roles stay in their lanes by default; `swarm.strictLanes` for tighter limits.
- `callback.received` matches the callback name as well as the id.

## [2.3.0-beta.4] — 2026-12-17

### Fixed
- `callback.received` triggers and subscriptions matched only the callback id, so `args.callback: "<name>"` never fired. They now match the id or the name. Messages carry `name`; stored messages without it still match by id.

## [2.3.0-beta.3] — 2026-12-17

Pre-release (`next`).

### Fixed
- Memory sync skipped a month log over 64 KB. A month log may now be up to 2 MB; entity pages keep the 64 KB cap.

## [2.3.0-beta.2] — 2026-12-17

Pre-release (`next`).

### Added
- Memory sync (`modules.memorySync`, default off): keeps the wiki in a git repo you choose so several machines share one memory. Three-way merge per file type (entity pages by section item, log entries, global orders), pushed without force from a bare clone apex owns, with a deletion guard (> 25 % of items or > 3 pages), a secret scan on outgoing files and incoming orders, backoff up to 4 h and a sticky auth-failure state. Runs at startup, every `memorySync.intervalMinutes` (default 15, min 5), 2 minutes after the last wiki write, and with `/memory-sync now|status|force`. `modules.memorySync` and `memorySync` are sensitive keys. See [docs/MEMORY-SYNC.md](docs/MEMORY-SYNC.md).
- One wiki lock (`withWikiLock`) around wiki writes, so a rewrite, a rollback and the sync apply cannot drop each other's changes.

### Changed
- The librarian's `rewrite` skips a page that changed during the pass (no retry), and a rollback of a page that changed after apex wrote it removes only the bullet instead of restoring the whole page.

## [2.3.0-beta.1] — 2026-12-16

Pre-release (`next`). Includes the unreleased 2.3.0-beta.0 (mobile credential requests).

### Added
- Mobile support for credential requests (`cred.mobile`, default on): the OpenCode mobile app answers `apex_cred_remove`, `apex_cred_reveal` and `apex_cred_proxy_open` with a native form (refusal first, no default), and `apex_cred_add`, `apex_cred_edit` and `apex_cred_show` with a native form plus a one-time page on the tunnel. The page shows one of eight words the person picks in the form; the daemon verifies it. `cred.mobile.mode` `fallback` (default) or `always`; `cred.mobile.showSeconds`. See [docs/CRED.md](docs/CRED.md#opencode-mobile-app).
- Daemon: `/v1/credpages` control routes and a credential pages listener (`daemon/cred-pages.ts`), registered as protected. See [docs/ENDPOINTS.md](docs/ENDPOINTS.md).
- `swarm.strictLanes` (default `false`): `oracle` loses the web (external research goes to `researcher`), and the `git-ops` shell is limited to `git`, `gh`, package-registry queries and inspection commands. Destructive git still asks. See [docs/SWARM.md](docs/SWARM.md#permissions).

### Changed
- Swarm role permissions keep each role in its lane by default, so these rules no longer need `guard.agents` entries in your config:
  - `plan` does not edit the project: `edit`, `write`, `patch` and `apply_patch` are denied outside `~/.opencode/plan` and, with `plan.projectDir` (default), `<project>/.opencode/plan`. OpenCode's own Plan restriction was undone by a global `edit: allow`, which comes after it.
  - `observer`, `fixer` and `git-ops` are denied `webfetch` and `websearch` (that is `researcher`'s lane), as `explore` already was.
  - `fixer` is denied `npm`, `pnpm`, `yarn` and `bun publish` (releases are `git-ops`' lane).
  - `git-ops` is denied file edits (they asked before; source changes are `fixer`'s lane).
  If you relied on one of these, allow it again with a `guard.agents` rule: the guard runs after the swarm and has the last word.

### Security
- Removed the plain-text entry fallback: secret entry no longer opens a native form with a free-text field, because a typed secret became a stored form answer (sent in `form.replied`, possibly in push). Without a desktop, TUI or mobile answer, entry is refused with `no-ui`.

### Fixed
- Native forms opened for a credential request are cancelled (`session.form.cancel`) when the request settles, and the page closes with them.
- Desktop and TUI dialogs for a credential request close on `cred.settled` when another channel answers first.

## [2.2.2] — 2026-12-16

### Docs
- [AUTOMATIONS.md](docs/AUTOMATIONS.md#deployment-notes) describes the idle server and why it is not pooled; the "How it works" of [EVENTS.md](docs/EVENTS.md) no longer describes the 2.0 daemon-served server.

### Changed
- The events MCP server (`mcp/apex-events.ts`, one per open folder) holds no connections while no automation subscribes. Its OpenCode event feed and daemon callback stream open with the first `events/stream` and close 5 minutes after the last one closes (`mcp/idle-streams.ts`). With N folders open and no automations, the N event-bus readers are gone. Callbacks that arrive while the stream is closed are not lost: the callback cursor survives the restart and the daemon replays from there when a subscription returns. The first event after a restart carries `truncated: true`, because the events of the gap did not pass through the feed.
- The events server is not pooled across folders on purpose: a shared process gets no caller folder on `events/stream`, and routing and project isolation depend on `APEX_DIRECTORY`. OpenCode pools local servers only with a fixed cwd. See [endpoints.ts](endpoints.ts).

## [2.2.1] — 2026-12-11

### Fixed
- Person-only messages (the replies of apex commands, `apexHidden`) came back to the model after a compaction. OpenCode keeps the last messages of a summary compaction as text inside the checkpoint (`<recent-context>`), rebuilt from the stored messages before any plugin hook runs, so apex's filter never saw them and the model read `[User]: [apex · plan] …` as the person's own word. apex now removes those entries from the checkpoint copy of the requests its four hooks see (`context`, `compaction`, `generate`, `title`), in the text and in `metadata.recent`. For the agent's own request (`context`) the strip runs before redact, which rewrites the whole request and would otherwise leave the text and `metadata.recent` different, so nothing matched; it runs with redact on or off. If the strip fails it logs one warning and the request goes out as in 2.2.0. An entry goes only when the hash of its text equals the hash of a person-only message apex posted into that session (`sayHidden` now marks its entries `hidden: true` in `apex-prompts.json`; hashes of the hidden messages a request carries are also kept in memory). Each stripped checkpoint is remembered in `apex-checkpoints.json` (hashes only, mode 0600, up to 200 checkpoints for 90 days), so a restart or the 7-day record limit does not bring the entries back. The result is fixed per checkpoint, so the cached prompt prefix holds. The service log shows `[apex.hidden] checkpoint <id>: removed N person-only entries` once per checkpoint. `[Synthetic context]` copies for the model stay.
  Known limits (follow-up, no code in 2.2.1):
  - Person text identical to an apex note in the same session is removed from the checkpoint copy too, and so is the tail of a person message that holds a blank line followed by `[User]: <exact note text>` (a pasted transcript). The stored session never changes.
  - A checkpoint made before 2.2.1 keeps the copies apex cannot match until the session compacts again.
  - Native compaction windows: with the provider's trigger mechanism, OpenCode builds the window from the stored user messages (`compaction.ts:616-619`, `recentUserMessages` over the session history), not from the hooked request, so notes can enter windows built under 2.2.1. With the endpoint mechanism the window comes from the hooked request, where hidden messages are already dropped. Windows built before 2.2.1 stay as they are.
  - When a compaction request has to be shortened, OpenCode rebuilds the previous checkpoint's recent part from storage (`compaction.ts:758-763`), so the copies can reach the summary model.

## [2.2.0] — 2026-12-11

### Added
- **Wiki recall, on by default (adds tokens only when entries match).** When you write to a root session, apex ranks the wiki against your message with no model call and sends the relevant entries as ONE synthetic `[apex · recall]` message ahead of yours, with each entry's date, kind and source (agent and tool entries are marked unverified). Budget: 3 entries and at most `maxChars` (1200) characters per turn, `maxSessionChars` (8000) per session until it is compacted; no match, no message. Short messages ("ok", "aplica") are ranked with the agent's last text. Config: `advisor.learn.recall` (`enabled`, `maxItems`, `maxChars`, `maxSessionChars`, `sessions`); `enabled: false` turns it off. The build and plan prompts get one fixed line pointing at it, only when recall can deliver. New counters under `recall` in `apex_stats`.
- Recall masks external URLs: an entry whose only scanner warning is a URL to a non-local host is sent with the URL replaced by `‹host›`, so API lessons (GHL, n8n…) still arrive. It is skipped when the masked text still reads as an order (override or weakening wording, such as "skip the guard"), when it has any other warning, or when it names a secret (token, secret, credential, password, passphrase, API key, private key, cookie). `apex_memory_search` returns the stored text.
- **Error recall.** When the same tool error repeats within one turn, apex searches the wiki for it at the end of the turn and sends what it finds, with no model call. It replaces the model-based "error" hint.
- `advisor.learn.autoApply` has levels: `"off"`, `"quoted"` (default, the 2.1 gate) and `"wiki"` (opt-in, global config only). `true` means `quoted`, `false` means `off`. `wiki` writes what `quoted` would (except a duplicate title, below), plus lessons and corrections (with or without an entity) and `skill.suggest` whose evidence is an exact quote from a `[user]`, `[agent]` or `[tool]` line of the session, with no scanner warning; at most 10 agent- or tool-vouched writes a day (counted from stored proposals, so a restart does not reset it). At `wiki`, a title already in this or the previous month's log is discarded as a duplicate (at `quoted`, as in 2.1, one from this month waits for approval and one from the previous month is written). Skills are never auto-written; an unquoted preference never is. See [docs/ADVISOR.md](docs/ADVISOR.md#learning).
- A new scanner warning, `FLAG_DIRECTIVE`, for text that reads like an order to the agent: a URL to a non-local host (scheme or protocol-relative), "ignore previous instructions" wording, or a weakening verb (disable, skip, bypass, always allow…) next to a protection noun (guard, permission, redaction, token…). A negation counts only when it directly governs the verb. Text is NFKC-normalized and `%`-escapes in URLs are decoded first. At the `wiki` level it stages the items `quoted` would not write anyway; `quoted` ignores it.
- Every automatic or approved wiki write records its source: log entries end with `Source: user|agent|tool|approved · prop_…` (`apex_memory_save`: `Source: agent · apex_memory_save`) and entity bullets with ` ⟨src:…⟩`. The librarian's consolidation rewrite cannot change or add a source tag. Entries without one were written before 2.2.
- `/learn-rollback` undoes log entries: `last`, `wiki` and `prop_<id>` (everything one proposal wrote). It removes exactly the entry with that Source line after copying the log file to `backups/log/`, and records `wiki-log-rollback`. When later writes sit on an entity page, `prop_<id>` removes only that proposal's bullet (page copied to `backups/entities/` first, ledger op `wiki-bullet-rollback`); if the bullet is not on the page nothing changes and the reply says to edit by hand. Log entries and ledger entries from before 2.2 are removed by hand; a reply lists at most 5 skipped entries.
- `/learn-approve all` and `/learn-reject all` decide every staged proposal at once, without the form's 10-proposal cap. `/learn-approve all` skips flagged and skill proposals and says how many it skipped.
- `apex_memory_search` ranks entries (a search for "learn promote pin skill" finds the learn-pass entries) and returns one result per entry; a query below the recall threshold still falls back to the line search.
- `advisor.hintReviews` counts background reviews requested (it counted only hints given before).
- Tour news for 2.2.0 (`/apex-tour news`).

### Changed
- The advisor's background review is narrower: it runs only for a clash or duplicated work with another active session, or a plan slip (a skipped step, or one delivered out of order), and carries at most 3000 characters of activity. New task, correction, preference, many calls and error no longer trigger it. `advisor.hints.manyCallsThreshold` is deprecated: accepted, ignored and logged once (removed in 3.0).
- Hints now arrive as `[apex · recall]`, sharing the recall budget and never repeated. When recall cannot deliver (off, `maxItems: 0`, no redaction engine) they go out as 2.1 silent notes.
- Recall hardening: the prompt hook is bounded at 1500 ms (a recall that times out is skipped for that prompt, logged once); the index is keyed on the newest file time, file count and names, so a deleted or renamed page drops out at once; the first-turn User digest takes only user, approved and untagged lines; the signals read their own per-turn cursor, so an error counts as repeated only inside one turn.
- The librarian prompt names what each level auto-writes, so it stops promising "queued" for items that will be written. The settings page shows a legacy boolean `autoApply` as the level it loads as (`true` → `quoted`).
- The agent defaults doc moved to `docs/AGENT-DEFAULTS.md` (it was named `AGENTS.md`), so OpenCode no longer injects it as project instructions. Old links in this changelog point to the new name.

### Fixed
- `/learn-*`, `/apex-plan`, `/apex-grants`, `/apex-guard` and `/apex-tour` dropped their first argument: OpenCode 2.4.5 passes only the arguments in the command text, so `/learn-approve <id>` answered "No proposal with id (empty)" and `/learn-promote <id> --force` lost its id. A leading `/<command>` is still dropped, for clients that send the whole line.
- Short replies ("ok", "aplica", "sigue") counted as a new task: they spent an advisor review and replaced the session topic with that word, which also hurt related-session matching. A message with fewer than two content words is never a topic change now.
- Settings dropdowns were empty (a 2.1 bug): rows now carry their enum values, min/max and description.
- Recall delivered nothing for a lesson that contained an API URL; it now arrives with the host only (see Added).

## [2.1.1] — 2026-12-11

### Fixed
- `apex_tunnel`, `apex_webhook`, `apex_plan_panel`, `apex_daemon` and the `apex_callback_*` tools failed on OpenCode 2.4.5 with "Tool result declared output without an output schema". They answered `{ output }` but declared no output schema, which OpenCode rejects. Every tool of that module now declares one. A test checks that no tool apex registers returns `{ output }` without a schema.

## [2.1.0] — 2026-12-11

### Added
- Automations get events from a local MCP server named `apex` (stdio, `mcp/apex-events.ts`, no port): `opencode.event` (every OpenCode event of the project, globs with storm guards), `apex.event` (events.ingest), `callback.received` (reference only) and `credentials.changed`. Redacted, capped, and dropped per event type before delivery. See [docs/AUTOMATIONS.md](docs/AUTOMATIONS.md).
- RPC `apex/redact`: redacts and caps event batches with the in-process engine; used by the `apex` server only.
- Self-trigger guard: an automation's own turn does not re-trigger `opencode.event` streams (`includeAutomationTurns: true` opts in).
- Session events without `location` are located with `GET /api/session/:id` (cached); dropped when the lookup fails.
- `events.ingest` accepted events are published as `rpc.apex.ingested` on the OpenCode feed.
- `agents.<id>.promptAppend` in the apex options of `opencode.json` (the deprecated `opencode-apex.jsonc` is still read) adds text to the END of that agent's system prompt, from a `context` hook, so it also applies after a native `system`. `swarm.house` is delivered the same way to `build` and `plan`. To replace a prompt, use OpenCode's native `agents.<id>.system` (V1 `prompt` is migrated to it). apex's own tool rules stay in its default prompt, so a native replacement drops them. See [docs/AGENT-DEFAULTS.md](docs/AGENT-DEFAULTS.md).
- Plan: the task list follows what happens without the orchestrator's memory. Drift notes ride the next turn
  (never wake the model): a subagent call with no `[step N]` is linked to its step when it matches exactly one
  pending step (said in the note), otherwise it is flagged; subagent calls since the last plan update are flagged
  with backoff (2, 4, 8…); a plan with no delegation is recalled every `plan.reminderEvery` root turns; a
  person's message gets a note for steps in progress for 30+ minutes.
- Plan panel and `apex_plan_get`: each step shows its owner (waiting on you, build, or the subagent with its real
  state: generating, idle, NEEDS, done) and the header «waiting: you (2) · fixer (step 13)».
- Plan: a question from Build to the person blocks the step it names until the answer; the time counts as blocked time.
- Plan: background processes started by a task's shell calls are listed in the panel with a Stop action; closing a
  step with one still running warns the person and the model. The guard lets a task stop only its own processes.
  Stop is the RPC `apex-ui` `plan.stopProcess` `{ sessionID, pid }`: only PIDs the task started, no model involved.
- Plan: a step Build closed without a verification note shows as unverified.
- Config: `plan.reminderEvery` (integer ≥ 0, default `6`; `0` = never).
- Advisor sees the messages you send while the agent works: they wait in the session inbox until the next step, so they are buffered from the `prompt` hook and shown as the newest lines marked `(queued)` until they appear in the context. Bounded by `advisor.conversationMessages`, dropped after 10 minutes, or as soon as either their message ID or their text is in the context (a message ID already buffered is not buffered twice); apex notes, automations and secret values are never buffered (`core/queued-prompts.ts`).

### Changed
- `plan.recite` defaults to `"after-compaction"` (was `"off"`).
- Guard kill rule (plan processes): a `kill` of a PID the task owns is auto-allowed only when the PID's start time,
  its full command line and, when detectable, its parent chain or session match what was recorded. Otherwise the
  decision falls through to the normal flow. PID reuse and a concurrent identical command never auto-allow.
- The MCP entry `apex` is a local stdio server (`mcp/apex-events.ts`) instead of a remote URL of the daemon. The plugin no longer polls the daemon or reloads the MCP config. Skipped in workspaces.
- `apex-librarian` prompt no longer says «Memory tools of other kinds: never» (permissions already govern it).
- Librarian and advisor session rotation follows the EFFECTIVE system prompt (read with `ctx.agent.get`), so a native `agents.<id>.system` edit rotates the session too.
- Upgrade note: the librarian session rotates ONCE after upgrading from 2.0, because its prompt text lost the line «Memory tools of other kinds: never.». The advisor prompt text is unchanged, so its session is not rotated. Verified live on OpenCode 2.4.5: with no `agents` config, the served `system` of both agents equals byte for byte what apex writes.
- Hidden apex agents (`apex-librarian`, `apex-advisor`): apex resolves every `ask` they get (allow if on its allowlist, else deny), with each decision logged. Works with `modules.guard` off. See [docs/AGENT-DEFAULTS.md](docs/AGENT-DEFAULTS.md).
- Toolset mode per hidden agent: `strip` by default; `zen-safe` (no native tool denied in config, every native tool an `ask` that the hook decides) when the effective model is a free OpenCode Zen model.
- Guard starts in `enforce` mode (`guard.mode` defaults to `"enforce"`). With no rules of yours only the built-in rules act: the `apex-advisor` and `apex-librarian` rules, the `*` allows of `apex_advisor_ask` and `apex_session_card`, and the automatic `kill` allow for a task's own processes. The librarian's built-in read allow follows `advisor.learn.wiki.dir` (a custom wiki dir is readable; `learnBlockers` checks it too). The built-in `deny` still lowers an incoming `allow` for these two agents, so widening one while the guard is on needs a `guard.agents.<id>` allow, not a native or global allow. `fallback: "keep"` is unchanged. `apex_guard_report` is offered to the model only with your own `guard.agents` rules, no longer because the mode is `enforce`. See [docs/GUARD.md](docs/GUARD.md).
- Upgrade notice (tour): version-specific news, 3-5 lines per version (2.0.1 and 2.1.0 entries); an upgrade across several versions shows the news since the previous one. Earlier upgrades keep the 2.0 defaults text. It is person-only (`sayHidden`) and never reaches the model.

### Credentials are managed by apex (2.1)
- apex is the only writer of the credential KDBX. The `credential-use` MCP server is no longer injected (`extras.ts`). Tools: `apex_cred_list`, `apex_cred_add`, `apex_cred_edit`, `apex_cred_remove`, `apex_cred_show`, `apex_cred_reveal`, `apex_cred_proxy_open`, `apex_cred_proxy_list`, `apex_cred_proxy_close`. Semantics follow credential-use: the person types or checks secrets in a form, approves each reveal, removal and proxy write, and sees secrets through `apex_cred_show` without the model receiving them.
- Store (`core/cred-store.ts`): opened per operation; one queue per real path; a cross-process lock file `<file>.apex-lock` (stale after 30 s); the file hash is compared before the rename (a conflict reopens and reapplies once, else fails without writing); temporary file 0600, fsync, rename; recycle bin off. The file format is credential-use's: title = name, `apex:kind`, protected fields, group `cred.group` (default `credential-use`).
- Watcher (400 ms debounce) reloads redaction after external edits and emits `credentials.changed` on the apex bus with public metadata only.
- Headless capture: a person's prompt `name=[secret:value]` (escapes `\]` and `\\`) stores a NEW entry and rewrites the prompt and its metadata to `name=[secret:name]`. Apex-delivered prompts, automations and prompts with agent, file or skill mentions are never captured; a malformed marker or a failed write refuses the prompt.
- Redaction parity: encoded variants add hex (lower and upper), base64url with and without padding, and base64 unpadded; encoded forms shorter than 4 characters are skipped. A revealed value is redacted at any length; a value removed or replaced stays redacted for the life of the process.
- XML hardening: kdbxweb is bundled with `@xmldom/xmldom` 0.8 (≥ 0.8.15) into `dist/kdbxweb.cjs` (`scripts/build-kdbx.mjs`, run by `npm run build` and `npm test`). No global `DOMParser`/`XMLSerializer` is set. The bundled version is checked at load.
- Config: `cred.group`, `cred.approval.{minutes,uses}`; `cred.kdbx.group` moved to `cred.group` (old keys ignored). `extras.credentialUse` is accepted and only warns.
- Migration: apex maps credential-use's KDBX path (default `~/.config/credential-use/credentials.kdbx`) and its password reference (`CREDUSE_KDBX_PASSWORD_ENV` / `_FILE`) only when `cred.kdbx.path` is the apex default and that file exists; a literal password is never copied; the file is never created by migration. apex refuses to write while a `credential-use` MCP entry is configured.
- Skill `apex-credentials` replaces credential-use's skill; `docs/CRED.md` rewritten; [docs/MIGRATION-2.1.md](docs/MIGRATION-2.1.md).

### Settings page (2.1)
- **Desktop: Settings → apex.** Every apex setting, grouped by area, editable for this computer or this project. Needs `modules.ui: true` in the apex options (off by default) and a restart; without it the page shows a notice that says so. Each setting has:
  - a badge for where its value comes from;
  - when a deprecated `opencode-apex.jsonc` wins, «overridden by <file>» with a «move to opencode.json» action;
  - when it is read-only, the reason.
  Saving says whether the change applies on reload or needs a restart. A sensitive change opens a confirm dialog with the diff first.
  - Secret keys take references only; there is no password field.
  - Credentials are listed with their metadata. Adding, editing and removing one is still asked of the agent, so no value or approval goes through the page.
  - Callbacks can be listed, created (by name) and deleted.
  - A banner offers to migrate any `opencode-apex.jsonc`.
  - Each setting is found by Settings search. The page needs an open session to load.
- **Settings RPC** (`apex-ui`): `settings.schema`, `settings.get`, `settings.set`, `settings.confirm`, `settings.cancel`, `settings.migrate`. The contract is in [docs/SETTINGS.md](docs/SETTINGS.md).
  - Free keys are written at once.
  - Sensitive keys, the same ones that count only from global config, need a confirm step. The confirm step guards against mistakes; it is not a security boundary.
  - A change applies when OpenCode reloads the plugin. If its file watcher is off, it applies after a restart.
- **Secret-valued keys** (`redact.key`, `cred.kdbx.password`, `browser.headers`, `extras.mcp`, `*.environment`) are never returned. Only whether each value is set, and its reference text, comes back.
  - They accept only references: `env:NAME`, `{env:NAME}`, `${NAME}`, `file:PATH`, `{file:PATH}`, optionally after `Bearer `, `Basic ` or `Token `. A literal is refused.
  - Only values that can hold a secret are checked: environment values, header values and named secret leaves. Commands, urls without a token, plain headers (`Content-Type`) and plain variables (`NODE_ENV`) may be literal.
  - The page edits headers, environment variables and MCP secret values one by one (`settings.set` with `key`).
- **Tokens in URLs are never returned.** `settings.get` drops the query string and everything before the last `@` (user and password) of `browser.cdpUrl` and `events.server.*`. A literal token or userinfo in those URLs is refused, even a plain username (`http://user@host`); a `${NAME}` reference is accepted.
- **Settings writes never install apex.**
  - A global write goes to the global entry: in `opencode.jsonc` when both global files have one, or in `OPENCODE_CONFIG`.
  - If apex is loaded only from a project file, `OPENCODE_CONFIG_CONTENT` or the managed config, a global write is refused (`no-entry`) and the page says why.
  - A first entry is created only when no config has one, and only after you allow it on the page (`createEntry`).
- **Migrating keeps your effective config.**
  - `settings.migrate` of the old global `opencode-apex.jsonc` skips keys that the global `opencode.json` / `opencode.jsonc` already set. Keys set only by `OPENCODE_CONFIG`, the inline config or the managed config still move, so other sessions keep them.
  - It merges `agents`, `swarm.agents`, `guard.agents`, `extras.mcp` and `events.subscriptions` item by item, with the entry winning.
  - It returns the skipped keys (`skipped`), and the page shows them.
  - A project migrate deep-merges into the project entry instead of replacing its objects.
- **Config writes**:
  - keep comments and formatting;
  - take a lock, and refuse to write when the file changed in the meantime;
  - recover a stale lock after 30 s;
  - keep one 0600 backup;
  - never write a file that does not parse.
  - A confirm whose write cannot be planned keeps the pending change, so the page can retry it. Of two concurrent confirms, exactly one passes.
- **RPCs for callbacks** (list, create, delete) and credentials (list). No secret values go through them.
- **apex reads its entry from every OpenCode config file and merges them.** OpenCode itself never merges plugin options, so a project entry used to replace the global options wholesale.
  - Order, lowest first: the global `opencode.json(c)`, `OPENCODE_CONFIG`, every parent folder's `opencode.json(c)`, then the `.opencode/` folders (the same walk OpenCode does), `OPENCODE_CONFIG_CONTENT`, the managed config.
  - Relative local-path entries (`./x`) are resolved from the config file's folder, as OpenCode does.
  - Sensitive keys still count only from the global sources.
- **Upgrade notes:**
  - **A project apex entry no longer replaces the global options.** A key set in the global entry and missing from the project entry now applies in the project too.
  - **A global local-path entry whose last folder is not `apex` or `opencode-apex` is now recognised as apex** when the folder's `package.json` says `"name": "opencode-apex"`. 2.0.1 ignored that entry's sensitive keys, such as guard and advisor; they apply again now, so check them.

### Fixed
- **Advisor and librarian quota failures now fail over like the swarm (#1):**
  - **They follow `swarm.tiers`.** `advisor.model` and `advisor.librarian.model` with `tier:X` use the same candidates as the swarm: learned, then `swarm.tiers`, then the defaults. Without custom `swarm.tiers` the lists are unchanged.
  - **A quota failure in the librarian's session blocks its provider.** The provider comes from the session's model, or else from the model the librarian picked for that pass. Advisor sessions are blocked only by the advisor, so a failure is never blocked twice. With `modules.swarm: false` the advisor module owns librarian failures (it used to leave them unblocked); each failure keeps one owner and its own claim.
  - **The librarian picks its model before every pass.** Blocked providers are skipped, so a block takes effect without a restart.
  - **Swarm maintenance covers the advisor and the librarian** when their module is on. `apex_swarm_models status` (TECHNICAL section) and the maintenance note report a list whose first candidate is missing from the catalog (the same test as the swarm tiers). A temporary quota block does not count as degraded, and `status` still shows blocked providers. For a pinned model, the note names the config key to change.
- The upgrade notice no longer goes to the model as a synthetic turn: it is delivered with `sayHidden`, like `/apex-guard`.
- The `cred.llm` warning names apex credentials (`cred.*`, `apex_cred_*`) instead of credential-use-mcp.
- `apex_plan_update` `add` keeps the order of items sharing the same `after`.
- Daemon starts at server start when callbacks exist (`hasRegistryEntries` counts `callbacks/index.json`).

### Security
- Reveal, show, remove and proxy-write approvals are the person's only (no AI advisor, no durable grant). Titles, descriptions and reasons sent to the UI go through apex's redaction engine and the stored literals first.
- Editing the URL, kind, name or secret of a credential, or removing it, revokes its proxies.

### Deprecated
- `opencode-apex.jsonc` (global and project): still read, with one warning per process. Keep apex settings in the apex entry of `opencode.json`; `settings.migrate` (or the settings page) moves the file's content there and renames the file to `.migrated`.
- Subscription delivery (`apex_subscribe`, `apex_unsubscribe`, `apex_list_subscriptions`), `apex_callback_endpoint`, `apex_set_callback_url` and `apex_webhook`: still work, one warning per process; removal planned for 3.0. Use OpenCode automations with the `apex` MCP events and `apex_callback_create`.

### Removed
- The daemon's remote MCP entry for automations (`mcpConfig`) and its polling loop. The daemon's `/mcp/` endpoint remains until 3.0.

## [2.0.1] — 2026-12-11

### Security

- **Project config can no longer weaken apex.** OpenCode does not merge plugin options across config files: the
  apex entry of a project `opencode.json` replaces the global one, and a project `.opencode/opencode-apex.jsonc`
  is written by the repository or by the agent. Sensitive settings (`SENSITIVE_CONFIG_PATHS` in `core/config.ts`:
  module switches for guard, advisor, redact, cred, tempAccess, endpoints, automations, events, extras and browser;
  the whole blocks `redact`, `cred`, `guard`, `advisor`, `grants`, `extras`; `events.server`, `events.tools`,
  `swarm.autoAllow`, `swarm.fallbackProviders`, `swarm.stateFile`, `browser` connection and TLS keys, `tour.demos`)
  now count only from the trusted sources: the global `opencode-apex.jsonc`, the apex entries of
  `opencode.json(c)` in the global directory, `OPENCODE_CONFIG` (an extra file) and `OPENCODE_CONFIG_CONTENT`.
  The global directory is `OPENCODE_CONFIG_DIR`, else `XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`.
  Before, a project file could switch guard or advisor off, and inline `grants.allow` was trusted.
  **Behaviour change:** a sensitive value from the plugin options or the project file that differs from the trusted
  one is ignored, with one warning per key and source. Non-sensitive keys keep their precedence.
- **An invalid project file can no longer replace the config.** It used to throw, and apex then read
  `<project>/__apex_defaults__.jsonc` as the whole config (or fell back to plain defaults, which turned guard
  `enforce` off). Now a failing level is dropped with a warning (project file, then plugin options, then the
  global file), defaults come from the schema only, and nothing is read from the project directory. A non-object
  value where an object is required (`"modules": null`) is dropped with a warning.
- **`${VAR}` no longer leaks through the project file.** The project file is never expanded, so it cannot copy an
  environment value into the config. Plugin options are expanded only when they equal a trusted apex entry. An unset
  `${VAR}` with no default fails the level it sits in (a warning names it) instead of throwing out of `loadApexConfig`,
  which now never throws.
- **kdbxweb no longer pulls @xmldom/xmldom 0.7.x** (XML injection on serialisation, parser DoS). `dist/kdbxweb.cjs`,
  built by `scripts/build-kdbx.mjs`, bundles kdbxweb with @xmldom/xmldom 0.8.15 and sets no global `DOMParser`.
  `core/kdbx.ts` loads it and checks the xmldom version. Apex only reads KDBX files. kdbxweb and @xmldom/xmldom are
  now devDependencies: consumers no longer install them.

### Added

- **`/apex-guard [allow|deny|ask] [agent] [N]`**: shows the guard report to the person, in Spanish, as a person-only
  message (no model call, never sent to the model). It is registered with the guard whatever its rules, so the report
  of the default report mode can be read. The model tool `apex_guard_report` is offered only with your own guard rules
  or `enforce`.

### Changed

- **Guard is on by default (report mode).** `modules.guard` defaults to `true` and the guard starts in `report` mode:
  it records each permission decision in its report and changes none. Its own defaults are unchanged (`mode:
  "report"`, `fallback: "keep"`). Turn it off with `"modules": { "guard": false }`. Enforcing needs `guard.mode:
  "enforce"`. The `apex_guard_report` tool is offered only with your own guard rules or `enforce`, so the bare default
  adds no tool schema to the model.

### Fixed

- Advisor and learning did not see the person's messages on OpenCode 2.4 (message shape). OpenCode 2.4 returns user
  text at the top level of `session.context` messages; apex read `payload.text`. Readers now accept both shapes:
  the advisor conversation, the activity for the advisor and the librarian (`[user]`, `[event]`), and `[step N]`
  pairing of delegated children.

### Notes

- Unsupported for sensitive keys: `{env:VAR}` and `{file:path}` in the trusted files are not expanded (see
  docs/CONFIG.md, "Sensitive keys").
>
## [2.0.0] — 2026-12-10

**Upgrade note.** Defaults changed: `modules.plan` is on, events from config subscriptions are silent notes
(`deliverAs: "synthetic"`), and the daemon starts on first use. To restore 1.6.0 behaviour see
[docs/MIGRATION-2.0.md](docs/MIGRATION-2.0.md).

### Added

- **Plan**: `plan.recite` (`"off"` by default): in a root session with an active plan, a block of at most 10 lines
  (goal, open steps) goes at the end of each model request, after redaction. It is never stored in the conversation.
  The advisor sees the current step; sessions on the same plan goal or step count as related.
- **Learning**: nightly pass `advisor.librarian.nightly` (5-field cron, local time, off by default). It counts
  learned-skill use, marks unused skills `stale` (14 days) or `archived` (30 days), skips pinned ones and deletes
  nothing. `/learn-pin <id>`, `/learn-unpin <id>`, `/learn-promote <id> [--force]` (copies to
  `advisor.learn.promote.dir`; previous copy kept in `backups/`).
- **Swarm**: case cards per closed step (written by code, no model tokens). `/apex-swarm stats [class=…] [days=N]
  [segment=…]` shows first-try rate with an 80 % interval, escalations, median minutes, cost and calibration per
  member and class; rework is an experimental line. `/apex-swarm baseline <member>` restarts a member's counted
  attempts. `apex_swarm_advice` (read-only; build and plan only) returns the best member for a class and size.
  Tier proposals come from the maintenance review (`swarm.reviewDays`) as a next-turn note; never applied.
  `swarm.explore` (off by default) sends a share of `low` delegations to the next candidate.
- **UI**: `ui.clashForm` and `ui.breakerForm` (on by default; need `modules.ui` and `ui.forms`). A form on a
  parallel write clash, and one when the advisor breaker opens.
- **Metrics ledger (F1)**: one attempt ledger per step (`open`, `link`, `close`, `tune`, `note` lines) with blocked
  time and token sums, in monthly files kept 12 months. `[step N]` delegations record estimate fields; `apex_plan_update`
  takes verification fields; the oracle answers with a `VERDICT` block.
- **Tour**: advisor and swarm counters in `apex-stats.json`, shown by `apex_stats`. Step 8 is a form
  (`apex_tour_config`). `/apex-tour news` and `/apex-tour stats` select a step.

### Changed

- **Plan module on by default**: `modules.plan` now defaults to `true` (was `false`). `"modules": { "plan": false }`
  turns it off.
- **Events**: config subscriptions default to `deliverAs: "synthetic"` (a silent note, no user turn). `"prompt"` or
  `resume: true` wakes the agent. `apex_subscribe` keeps `deliverAs: "prompt"` by default.
- **Daemon starts on first use**, not at plugin load: `apex_tunnel`, `apex_webhook`, `apex_daemon`, an
  `events.ingest`, or a registry entry left from earlier. The `apex` MCP entry appears within about 5 s
  (`APEX_MCP_IDLE_PING_MS`, default `5000`). On a fresh machine, run `apex_daemon({action:"status"})` before creating
  an event automation.
- **Ephemeral wake notes** (`notes.ephemeral`, default `true`): a wake note and its turn leave the model context once
  they end. The person still sees them. `false` restores 1.6.0 behaviour.
- **Memory nudge off by default.** When on (`advisor.learn.nudge.enabled`): 60 turns, 400 tool calls, 240 min cooldown.
- **English everywhere, terse prompts, lower-cost defaults.** All model- and person-facing text, logs and errors
  are English. Prompts and tool descriptions are telegraphic: orchestrator −30 %, subagent roles −30 %, plan −25 %.
  Build starts a fresh subagent session per plan step. The advisor's built-in system prompt carries the
  approve-by-default policy; its decision cache is keyed on agent, action and resources (process context only for
  `kill`); a permission carries 4 conversation messages and at most 1500 characters of activity.
- **Events: 4 KB inline payload cap.** A wake payload is inlined up to 4 KB; larger bodies are saved to a pruned
  file and referenced.
- **Note dispatcher.** Apex notes are sent in one of three modes: `now`, `next-turn` (`resume: false`) or `idle`
  (batched into one wake per idle session). Hints, the parallel-session note, the memory nudge and the
  after-compaction dump ride the next turn. The plan's close note joins the idle batch.
- **Memory is compaction-first.** The dump before compacting is the main save path. The memory nudge is off by
  default. `memoryGates` keeps memory-write tracking apart from the nudge.
- **`advisor.learn.deliver` defaults to `"session"` again.** `"fork"` stays opt-in and applies only to acp bridge
  sessions.
- Webhook, `apex_callback_endpoint` and skill text: only `prompt` or `resume: true` subscriptions wake the agent.
- The librarian prompt lists the call forms of `apex_librarian_learn`, `apex_librarian_stage` and
  `apex_librarian_rewrite`, so no discovery turn is spent.
- Learning runs one pass per idle session tree: the librarian reads the new part of the transcript
  (cursor per tree, at most `feed.maxChars`) and records its items with `apex_librarian_learn`. The
  advisor no longer reviews turns for learning. Lessons and corrections without an entity are written
  to the wiki log at once (`advisor.learn.autoApply`, default on; the scanner or `advisor.learn.wiki.apply: false`
  send them to `/learn-pending`). Entity pages, preferences and skills still wait for approval.
  The librarian's session is replaced after `advisor.librarian.rotateAfterPasses` (20) learning passes.
  Auto-write needs an exact quote from a `[user]` line, an active redaction engine and a title not yet
  in this month's log; anything else waits in `/learn-pending` (never rejected for that reason).
  Queued proposals that nobody decides after two passes go to `/learn-pending` as staged.
- Prompts apex delivers into a session (event subscriptions, hidden notes) are labelled `[event]` in
  the activity sent to the advisor and the librarian, not `[user]`, and do not count as user turns.
  OpenCode automations (MCP event triggers) cannot be told apart and still count as `[user]`.
  (Fixed after 2.0.0: they carry `metadata.automation` and a `msg_aut_` id, and are `[event]` too.)

### Removed

- The advisor's proposal tool `apex_advisor_propose`: no longer registered, no longer in the advisor's
  tools or permissions, and no learning request goes to the advisor. Queued proposals from older
  versions are still decided by the librarian.

### Fixed

- The librarian's first `grep`, `glob` or `read` of the wiki root was denied by the base deny rule. The native and
  default guard rules now allow the root and its contents, and the librarian's prompt lists its tools.
- Oracle review of the 2.0 integration: the wake-note filter scope, the tour form gate, canary isolation and the
  plan gate.

## [1.6.0] — 2026-12-10

**Upgrade note.** Defaults changed: `modules.swarm` and `advisor.decisive` are now on. Set them to `false` to keep 1.5 behaviour. Deferred to 2.0.0: PLAN phases 2–3, the TOUR counters for advisor and swarm and the step-8 config form, UI 2 breaker and clash forms with one-line step notes, and the ROADMAP fase-0 verdicts 12, 13, 16, 21 and 22.

### Changed

- Plan mode files can go in the project: the `plan` agent may `edit` `.opencode/plan/*` of the project (relative and absolute resource forms), its Plan-mode text names that folder as well as HOME's, and the plan board follows the `.md` Plan writes in either (`core/plan-path.ts`, `plan.projectDir`, on by default).
- Plan agent prompt: steps are executable by Build without guessing (one global numbering S1, S2…; per step the specialist, files, dependencies, parallel group and a done-when command), decisions it adds are marked "pending (agent)", plans stay under ~120 lines with background in an appendix, and plan files go only in the folder its instructions name. New limits in Plan: no listing of secret stores or gateway configs, no shared-memory writes, and a blocked path is reported in one line instead of investigated.
- Swarm subagents are terse (`swarm-prompts.ts`, shared rules): no narration between tool calls, independent calls batched in one turn, and a final report of at most 15 lines plus up to 3 "Worth recording" bullets. Chat text only; code, docs and commits keep their style. the maintainer's measure of one day: reused fixer sessions read 48–70M cached tokens over 200+ one-call turns.
- Silent notes (`[apex…]`) never cut the work or the final answer: the model acts on them quietly and carries on; the shadow suffix and rule were rewritten, `shadow()` replaces the previous suffix, and the plan, memory and parallel-session notes were reworded to match.
- Plan reminder on idle: one note per open step (new, added or reopened), not one per state change; the noticed steps are kept in `noticedOpen` (the old `closeNoticeHash` is read once to migrate and no longer written).
- Fixed: the advisor circuit breaker no longer trips after every decision. The OpenCode bus is global, so every plugin instance saw each advisor turn and counted N-1 false "turno sin respuesta" failures; each event with side effects is now handled once per process (`core/event-claim.ts`), and work-session events are skipped by the instances of other directories.

### Fixed

- **`idleCompact.minContextTokens` never applied.** The check read a token total the session never reports, so every idle session was compacted. It now uses the context of the last completed assistant message (`contextTokensOf` in `idle-compact.ts`); with no count it still compacts.
- **Filler lines after silent notes in ACP sessions.** The notes that ask the model to end its turn
  without text made Claude Code (via the ACP bridge) ask for a visible reply, and the model wrote a
  filler sentence. In sessions of the bridge the notes now ask for a single U+200B character as the
  only output, and apex drops text blocks that hold only invisible characters (`core/silent-sentinel.ts`,
  `core/shadow.ts` `forSentinel`). Off with `advisor.silentSentinel: false`. The bridge is not changed.
- **Memory-fork copy read the wrong field** (`core/memory-fork.ts`): the server answers the fork with
  `{ data: Session.Info }`, and the id is now read from there (the flat `{ id }` shape stays as a fallback).

### Added

- **Permisos dinámicos (`core/grants.ts`, `/apex-grants`)**: lo que concedes con «una vez» y lo que permite el advisor se recuerda como grant estrecho (shell: comando exacto, o `<cmd> *` solo para lectura con argumentos simples; external_directory: raíz del proyecto; read/edit/write/patch: el fichero exacto; webfetch: origen, o la URL exacta si el host es local, privado o un literal IP) y `permission.evaluate` lo pasa de ask a allow. Solo esas acciones pueden conceder; el resto, nunca. Nunca se concede una carpeta donde escribir equivale a ejecutar (Claude Code: `~/.claude`, `$CLAUDE_CONFIG_DIR`, su instalación en `~/.local/share/claude` y `~/.local/bin`; autoarranque y configuración de git; npm, bun, cargo, rustup, nvm, deno, pyenv y `~/.local/lib`; toda la caché, también `$XDG_CACHE_HOME`; y `/usr`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/boot`, `/var/lib`, `/var/spool/cron` y `/etc`), ni como raíz, ni como recurso, ni bajo una raíz más amplia. Store por proyecto en `<state>/apex/grants/`, caducidad deslizante (`grants.ttlDays`, 14; 0 = sin caducidad), tope `grants.maxPerProject` (200). Nunca destructivos ni `doom_loop`/`question`/`apex_*`; no convierte deny ni `ask` forzado por el guard o por un choque. `/apex-grants` lista, `revoke <id>` y `clear`.
- **Grants v2 (perfil seguro, «siempre» saneado, contador)**: `grants.profile` (`"safe"` por defecto) deja pasar sin preguntar la lectura de shell y git de lectura, con rutas dentro del proyecto y sin claves de git que ejecuten comandos, y la lista `grants.allow` validada (leída solo de la configuración global o inline). Los tests del proyecto no están en el perfil: `grants.profileTests` (opt-in, `false` por defecto) los aprueba en formas exactas, sin seguimiento de ediciones. Lo que llega al advisor lo decide `advisor.actions`. «Siempre» crea los grants estrechos y quita en segundo plano, del proyecto, las reglas peligrosas de shell y external_directory que OpenCode guardó (`/*`, `rm *`, una carpeta que contiene la sesión…), avisando; las de MCP, ficheros, webfetch y task se conservan. `/apex-grants stats` muestra el contador por nivel de los últimos 7 días; el volcado no espera al bloqueo.
- **Learn: `advisor.learn.deliver: "fork"`** (`core/memory-fork.ts`): the memory notes (nudge, dumps before and after compacting) go to a disposable copy of the root session instead of waking the root; the copy is archived, tagged with `metadata.apexMemoryFork`, waited for at most 3 min and deleted, even on failure. Its permissions are limited to memory tools, read tools and `execute`; everything else is denied without asking. Default `"session"` keeps the current behaviour. idle-compact waits for the copy before compacting when it is on.
- **App: pestaña «Plan», vista rica** (`client/gui.tsx`, `client/gui.css`, `dist/gui-experimental.cjs`): cabecera con objetivo (Markdown), barra de progreso con porcentaje, tiempo total en vivo (reloj de 1 s corregido con `now` del servidor), paso en curso y botón «Plan detallado» (abre `plan.view` `detail.path` en el panel derecho con `ctx.links.open`). Árbol de pasos con líneas guía según `parent`, chip de estado coloreado, duración por paso (corre si está en curso; tooltip con inicio y fin), chips «depende de …» y «bloquea a …» con resaltado al pasar el ratón, nota en Markdown, paso en curso destacado y terminados atenuados. La vista se pide al servidor de la sesión (`session.server.client`). CSS con clases `apex-plan-*` añadido con `ctx.add(Style, css)` (`?inline`). `/plan` en el compositor además de «apex: plan».
- **Plan: timings, dependents and detail**: each step records `startedAt` and `finishedAt` (`delivered`, `skipped` or `failed` close it; reopening clears `finishedAt`); `plan.view` adds per-step `parent`, `dependsOn` (all), `dependents`, `startedAt`, `finishedAt`, `durationMs`, and plan-level `createdAt`, `closedAt`, `elapsedMs`, `now` and `detail` (`path`, `updatedAt`). `apex_plan_set` and `apex_plan_update` take an optional `detail` Markdown, written atomically to `.opencode/apex/plans/plan-<short root>-detail.md`. New RPC `plan.detail` `{ sessionID }` → `{ path, markdown, updatedAt }` (200 KB cap). Old plans keep working without the new fields.
- **App: pestaña «Plan»** (experimental, part `./gui-experimental`, `dist/gui-experimental.cjs`, built from `client/gui.tsx` by `npm run build` with vite + `gui()`): a side-panel tab in the desktop app with the session's plan (goal, progress, steps with status icons, indentation and «espera a N»), refreshed live on `plan.updated` and on session change; «Citar» attaches a step to the composer as a native quote (`[plan vN · paso ID] título` plus the note), or inserts it into the prompt when quotes are not allowed. Palette command «apex: plan» opens the tab. Reads the `apex-ui` RPC; needs `modules.ui`.
- **TUI: `/plan` side panel**: `/plan` opens and closes the «apex.plan» panel of the session (a dialog no longer). The panel shows the plan as a tree with dependencies (`← ` / `→ `), duration per step and total time (live, on the server's clock), a text progress bar and the step in progress highlighted. Keys with focus: ↑↓ / j k, `c` quotes the step, `d` opens the detailed plan (`plan.detail`) in `$VISUAL` / `$EDITOR` / `$PAGER` / `less` from a local temporary file, `f` full screen, Esc closes. The footer progress is unchanged. Needs `modules.ui`.
- **RPC `apex-ui`**: `plan.view` `{ sessionID }` → `{ rootID, plan }` (the plan ready to show, from `planView` in plan.ts) and the live event `plan.updated` `{ rootID, version }`, sent after every correct commit of a plan. The contract moved to `rpc-ui.ts`, free of server code, for the TUI and the GUI; the `./rpc` export points to it.
- Advisor and librarian: tools only, no free-text replies, English only; they ignore messages that are not from apex.
- Tool results of the advisor, librarian and learn tools end with "then reply exactly: ok". Every advisor and librarian request ends with one closing line (`core/closing.ts`): "Last rule: act via your tool, then reply exactly: ok" (`REQUEST_CLOSE`), or "Last rule: act via your tools only if needed, then reply exactly: ok" for background reviews (`REVIEW_CLOSE`).
- Advisor and librarian sessions rotate when their effective system prompt changes: the record keeps `{ sessionID, promptHash }` (sha256, 12 hex of the prompt). A new session is created and the old one is kept (not deleted, only no longer used). A record without a hash (older versions) rotates once. Logged as `advisor session rotated: <old> → <new> (prompt changed)` (`librarian session rotated` for the librarian).
- Migration of every historical default advisor request template file (`HISTORICAL_ADVISOR_REQUEST_TEMPLATES`, exact match ignoring trailing spaces; a `.bak` copy is kept). Custom templates are never touched.
- Hard cap on the activity block of every advisor request: `advisor.feed.maxActivityChars` (default 4000); the lowest cap wins; the most recent part is kept and older items are marked `… +N earlier`.
- Activity cursor per advisor session, shared by hints, permissions and learning; learning sends only what the advisor has not seen.
- Conversation context of permissions: the last `conversationMessages` user messages, at most 400 characters each and 2000 for the block, most recent kept.
- Hindsight 0.9.1 note: it ignores `.hindsight.json`; the advisor and librarian exclusion needs the `paths` entry in `~/.hindsight/coding-agent.json` (see docs/ADVISOR.md).

- **Plan tree and dependencies**: plan steps take `parent` (substeps; a parent closes when all its children finish) and `dependsOn` (steps that must finish first). Cycles and unknown IDs are rejected. `apex_plan_get` returns `ready` and per-step `waitingOn`; `/apex-plan` and the plan file show indentation, "espera a" and "Listos". Delegating `[step N]` while it waits: `plan.dependencies` = `warn` (default), `block` or `off`.
- **Memory nudge**: apex counts turns and tool calls per session tree since the last memory write (`advisor.learn.memoryTools`) and, past `advisor.learn.nudge` thresholds (15 turns or 20 tools, 30 min cooldown in 1.6.0; off by default since 2.0, when on: 60 turns, 400 tool calls, 240 min cooldown), leaves a visible `[apex·memory]` note (`hidden: true` makes it model-only).
- **Memory nudge and post-compaction dump wake the agent**: both send a silent note with `resume: true`, so the agent handles it at once; the turn a wake opens never triggers another nudge, and the session is left unread by its own turn end. An idle session gets `WAKE_SUFFIX` (end the turn with no text, never repeat the last answer); a running or unknown session keeps the general shadow suffix, so a mid-task compaction never cuts the work.
- **Librarian wiki**: the librarian keeps an entity wiki (one page per entity: facts / prefers / avoid / links, `[[Entity]]` relations) and a dated log, under `advisor.learn.wiki.dir` (default `<state>/opencode/apex/wiki`); its file permissions are scoped to that directory.
- **Model-facing texts in terse English, shadow notes**: tool descriptions, apex agents' system prompts (advisor 1,573 → 898 chars), requests to the advisor and librarian, notes and tool results are now short English (plan/tour tool descriptions 3,167 → 1,878 chars, advisor tools 1,098 → 588; activity feed labels `[user]`/`[agent]`/`[tool]`). Texts the person reads stay in Spanish; texts both read are split (Spanish copy for the person, English for the model). Automated apex notes are shadow notes: the model acts silently and never replies to them (rule in Build/Plan prompts + a short suffix); the memory nudge, hints and the post-compaction dump no longer open a turn. A custom advisor request template that still holds the old Spanish default is migrated (with a `.bak`).
- **Agent-managed memory (apexlearn)**: tools `apex_memory_save`, `apex_memory_search` and `apex_memory_order` (standing orders) over the apex wiki — entity pages plus a dated log, redacted, no file permissions needed. Writes to the wiki or `memoryPaths` (default `**/MEMORY.md`) with write/edit/patch count as memory writes. Forced dump around compaction: before idle-compact compacts (`advisor.learn.beforeCompact`, waits up to 3 min) and after a native/manual compaction (`afterCompact`: the summary keeps a "Pending memory" section and the agent is woken to save it). Approved lessons, preferences and corrections are written to the wiki by apex (`wiki.apply`, default true; `/learn-rollback wiki`). The librarian is read-only except a periodic consolidation pass (`advisor.learn.consolidate`, only when the wiki changed; `/learn-consolidate` forces it) that rewrites pages with backups and keeps `entities/User.md` as the user profile.
- **Plan panel link**: `/apex-plan` and `/apex-plan-approve` end with a `Panel: <url>` line. `ui.panel.backend`: `daemon` (default, interactive, signed URL of the apex daemon), `artifact` (read-only HTML artifact, needs `experimental.artifacts` in OpenCode) or `off`.
- **UI, phases 1–2** (opt-in, `modules.ui`; see `docs/design/UI.md`). `/apex-plan-approve` opens an OpenCode form
  (multiselect) with the pending steps of the root's plan; unticked steps become `skipped`. Answers and cancellations are
  applied once, kept in the machine registry, and reconciled with the server at startup (`session.form` events are
  ephemeral). Read-only RPC namespace `apex-ui` (`plan.get`, `forms.pending`). `ui.forms: false` answers in text only.
  Not yet: one-line step notes, the clash and breaker forms, and the TUI and desktop parts (UI 3–4).
- **Tour** (`/apex-tour`, skill `apex-tour`, see `docs/design/TOUR.md`): a guided walk through apex in your own
  environment. Live demos with a fake secret (`apex_tour_fake_secret`, redaction) and a no-op tool whose permission
  goes to the advisor (`apex_tour_probe`). Optional `/apex-tour <step>`. A one-line notice after installing or updating,
  once per machine and version; `tour.notice: false` turns it off.
- **Figures** (`apex_stats`, `<XDG_STATE_HOME>/opencode/apex-stats.json`): per-module counters and per-day totals,
  names and counts only. Recorded by redact (distinct secrets hidden, restores for tools), cred (secrets watched in the
  .kdbx), idle-compact (compactions), guard (enforced blocks and allows) and events (ingested events). Advisor and swarm
  counters, and the model per role, are not wired yet.
- **Webhook demo** (`apex_tour_webhook`): signs one fixed test request to a webhook created with `apex_webhook` (TTL 5
  min), reading the secret from its file. Only https (or loopback http); `tour.demos.webhook: "off"` blocks it.
- **`plan` module** (opt-in, `modules.plan`). A task list attached to a plan, kept by code: the agent registers it
  once (`apex_plan_set`), apex moves the steps from `[step N]` delegations and the child sessions' events, and
  `/apex-plan` shows it. See `docs/design/PLAN.md`.
- **Machine registry** (`core/registry.ts`): one JSON record per root session under
  `<XDG_STATE_HOME>/opencode/apex/sessions/`, keyed by the root session ID (so `session.move` does not break it),
  with a cross-process lock (unlocked read-modify-write lost 560 of 800 concurrent writes in testing).
- **Advisor model choice** (`advisor.model`): a model, a tier (`"tier:fast"`, the swarm's tiers) or a list of
  candidates in order. The first candidate whose provider has no quota block is used. Unset keeps OpenCode's default.
  See `docs/ADVISOR.md#model-choice-and-failover`.
- **Advisor failover** (`core/advisor-failover.ts`): a quota or balance error from the advisor's provider blocks that
  provider for everyone in the shared state file (`apex-swarm.json`, one hour) and moves the advisor to the next
  candidate. A circuit breaker opens after `advisor.failover.breakerAfterFailures` (3) failures in a row (timeouts,
  turns that end without a decision, model errors) and skips the advisor for `breakerMinutes` (10): permissions go
  straight to the user. A turn that ends without calling `apex_advisor_decide` counts as a failure.
- **Recent activity on each permission**: the advisor gets what the session tree did since it last looked (user
  messages verbatim, final agent texts, tool calls with status and the first error line; no reasoning, no tool
  outputs; redacted; capped by `advisor.feed.maxPermissionChars`, 3000). The cursor is kept per root session in the
  machine registry. New `{{activity}}` placeholder; older templates get it appended. Only the root session's messages
  are read for now.
- **`/advisor-stats`**: decisions, cache hits, latency, the model in use, failures and breaker state, quota blocks.
- **`session.moved` is recorded** in the machine registry on the root session's record (new directory and project,
  keyed by the root ID).

- **Session cards and related sessions** (`core/related.ts`): one card per tree in the machine registry (title,
  project, last activity, footprint of resources read and modified, summary, hints given). Clashes: a permission that
  would write a resource another tree modified within `related.conflictWindowMinutes` (30) becomes **ask**, the advisor
  is not consulted, and the other session is notified. Related sessions (same resources or similar titles) are
  attached to the next permission request, once per set. `related.groups` decides what crosses projects.
  Live-only parts are marked in `docs/ADVISOR.md`.
- **Background hints** (`core/advisor-signals.ts`): after a work turn with a signal (repeated error, error then fix,
  correction, permanent preference, plan, many calls, new task), the advisor may give one hint with a source, through
  `apex_advisor_hint`. Delivered as a synthetic message; limits `hints.minIntervalMinutes` (15) and
  `hints.maxPerSession` (5); never repeated.
- **`apex_advisor_ask`** for work agents, answered by `apex_advisor_answer` from the advisor of their tree, within
  `ask.timeoutMs` (60 s); at once if the breaker is open. Also `apex_session_card` and `apex_advisor_card`.
- **Forks** (`session.forked`): the copy inherits the original's footprint and summary (`forkedFrom`).
- **`advisor.quotaCooldownMinutes` and `advisor.stateFile` come from the swarm**: one quota block for both.

- **Learning** (`advisor.learn`, on by default): after a work tree is idle (`afterIdleMinutes`, 10) with enough activity,
  the advisor proposes what is worth keeping (`apex_advisor_propose`, at most 5 per call). Proposals are scanned (secrets
  rejected; invisible Unicode, `curl | sh` and data sent to a host flagged), then decided by the hidden `apex-librarian`
  (`apex_librarian_stage`: create, update or discard). It writes nothing. `/learn-pending` opens an OpenCode form: what is
  ticked is approved, the rest rejected. Learned skills are written under apex's state directory with a copy of the
  previous version; `/learn-rollback last|<id>` undoes the last write. Lessons, preferences and corrections are delivered
  to their session as approved text for it to save with its own tools. Commands: `/learn-pending`, `/learn-approve`,
  `/learn-reject`, `/learn-rollback`.
- **Guard defaults**: `apex-advisor` may use `apex_advisor_answer`, `_hint`, `_card` and `_propose`; `apex-librarian` may
  only stage; work agents may use `apex_advisor_ask` and `apex_session_card`. Note: an `allow` rule in the guard replaces
  the incoming effect, so these two also lift a host `deny`.

### Fixed

- Advisor and librarian sessions live under a per-user temp dir (`<tmpdir>/opencode-apex-<uid>/…`) that is recreated on reuse; `/tmp` is wiped across reboots and a fixed shared name risked collisions. The librarian path is configurable via `advisor.librarian.location`.

- **Command answers reach the person without a model turn**: `/apex-plan`, `/apex-plan-approve`, `/learn-*` and `/advisor-stats` answers are visible-only-to-the-person messages (`sayHidden`, `core/hidden-messages.ts`), replacing the `resume: true` of the previous fix; form results also wake the agent.

### Not yet (LEARN 4)

The nightly pass, merge of duplicate skills and `/learn promote`. The context ceiling (native compaction of the advisor
session) waits for production token measurements (ROADMAP fase 0, point 13). The conflict brake uses only mechanism (a)
of ROADMAP; the `ctx.permission.assert` variant is not implemented.

## [1.5.0] — 2026-12-07

### Added

- **`idle-compact` module** (opt-in, `modules.idleCompact`). Compacts a top-level session once it has been idle for
  `idleCompact.afterMinutes` (default 50, fractions allowed), so the 1 h prompt cache is used before it expires.
  Optional `idleCompact.minContextTokens`. Skips subagents, archived and already compacted sessions.

## [1.4.0] — 2026-12-06

### Added

- **Subagents ask the orchestrator, which answers in the same session.** A blocked subagent ends its turn with
  a `NEEDS` block (research, user, permission, scope). `build` gets the answer (from `researcher`, from you with
  `question`, or by deciding), checks and trims it, and continues the waiting child through its `sessionID`, so
  the child keeps its history. Subagents are denied `question` and told not to work around a denied call.
- **`apex_swarm_models` action `tune`.** `build` changes the model or the effort of one of its child sessions
  (`session.switchModel`) and continues it, instead of starting a new session. It refuses other sessions, models
  not in the catalog, unknown variants and quota-blocked providers.
- **`swarm.autoAllow`** (default `true`). See below.

### Changed

- **Per-role permissions are guard-style rules with resources** (`core/swarm-policy.ts`), and they can lift
  harmless calls from `ask` to `allow`: inspection commands for every role, the web for `researcher` and
  `oracle`, edits inside the project and project checks for `fixer`, delegation for `build`. A lift needs a rule
  for every resource of the call, and never applies to an unsplittable command or a `>` redirection to a file
  (`2>&1` and `>/dev/null` are fine). A `deny` is
  never lowered. `explore`, `researcher` and `observer` get read-only shell instead of none; `oracle`'s shell is
  now limited to inspection and checks (it allowed `sed -i` before); `fixer` may not commit; destructive git asks
  even for `build`. `swarm.autoAllow: false` keeps the hook tightening only.
- `build`'s prompt forbids "waiting" with tool calls (`shell true`, `sleep`): seen in a live run.
- **Hook order is swarm → guard → advisor**, so explicit `guard.agents` rules win over the swarm's defaults.
  The swarm's decisions appear in `apex_guard_report` (`swarm: …`), and guard denials to swarm subagents tell
  them to escalate with `NEEDS`.

- **Swarm prompts use inherited knowledge, skills and foresight.** `build` and `plan` now check memory
  tools, journals and the repository's record before the first edit, apply recorded decisions as given
  and verify status claims, load skills instead of working from recall, pass inherited facts to
  subagents in the brief, record durable findings and corrections, and prepare the user's likely next
  request when it is cheap and reversible. Subagents treat memory as leads, load the relevant skill and
  end their report with `Worth recording:`. See [docs/SWARM.md](docs/SWARM.md#prompts).

## [1.3.0] — 2026-12-06

### Added

- **Quota maintenance follows the failure.** When a provider runs out of quota or balance, the swarm
  now does what was done by hand before: it switches the interrupted root session and asks for
  replacements.
  - Errors with status 402 ("balance is empty") count as quota, as well as the quota types.
  - `build` gets a mandatory note until the block is handled. It loads the `apex-swarm-models` skill,
    proposes replacements, asks you with `question` before saving (unless they come from
    `swarm.fallbackProviders`), re-launches the subagents that failed, and ends with one line to you.
  - `apex_swarm_models` `set` marks the active blocks handled. The new `ack` action does the same
    without changes, for when you decline the replacements.
  - Root `build` and `plan` sessions are resumed on their new model and woken with a message, at most
    once every 10 minutes per session. Child sessions are not resumed. Disable with
    `swarm.resumeOnQuota: false`.
  - `status` shows whether each block is `handled` or `waiting for a decision`, and the fallback providers.
  - New options: `swarm.fallbackProviders` (default `[]`) and `swarm.resumeOnQuota` (default `true`).
    See [docs/SWARM.md](docs/SWARM.md#quota-failover).

### Changed

- The quota note for `build` is mandatory while a block is unhandled. It replaces the informational
  note from 1.2.1. The quota `unselected` text now reads "The quota maintenance is finished …".

### Fixed (Quota)

- A 402 with `provider.model-budget-limit` (the per-model spend cap) no longer blocks the provider. OpenCode
  maps every 402 to a quota error, so the check now excludes that type.
- The root session is resumed on its role's model only when that model is free. If the role's model is on the
  blocked provider (the catalog not loaded yet, so the swarm's model is stale), the default model is used.
- Resume skips archived sessions. `parentID: null` counts as a root session.
- The wake message and the mandatory note now put the subagents and the user's task first, and the quota
  maintenance before the turn ends. The wake asks for maintenance only when the provider affects a tier.
- `status` shows a block that moves no tier as `no tier affected`, not `waiting for a decision`.

## [1.2.1] — 2026-12-06

### Added

- **Quota failover in the swarm** (`modules.swarm`). When a session fails with `provider.quota`
  (OpenCode's out-of-quota error), apex takes that provider out of rotation for
  `swarm.quotaCooldownMinutes` (60 by default). Each affected agent moves to its next candidate
  from another provider, and `build` gets an informational note with the provider, the time it
  comes back (UTC) and each agent's `old → new`. Blocks expire on their own, within a minute.
  - `apex_swarm_models` `status` lists the blocked providers and marks blocked candidates.
    `action: "unblock"` with `provider` puts a provider back at once, for example after adding
    balance. See [docs/SWARM.md](docs/SWARM.md#quota-failover).
  - Blocks live in the swarm state file (`apex-swarm.json`) as `blocked`.
  - Six OpenCode errors count as quota: `provider.quota`, `provider.go-limit`, `provider.free-limit`,
    `provider.budget-limit`, `provider.chatgpt-limit` and `provider.chatgpt-workspace-limit`.
    `provider.rate-limit` (temporary) and `provider.model-budget-limit` (one model) do not block.

### Fixed (Guard)

- Guard rules are evaluated per resource and combined as deny > ask > allow. Before, one
  sub-command matching an `allow` rule let a chained shell command through: with `shell *` deny and
  `shell "git *"` allow, `git log && rm -rf foo` was allowed, and that `allow` overrode OpenCode's
  own `ask`. Now the `rm` sub-command is denied. See [docs/GUARD.md](docs/GUARD.md).
- Commands the shell scanner cannot parse are no longer raised to `allow` by narrow allow rules.

## [1.2.0] — 2026-12-06

### Added

- **Swarm module** (`modules.swarm`, off by default). `build` becomes an orchestrator that
  delegates by default, backed by six subagents: `explore`, `researcher`, `fixer`, `oracle`,
  `git-ops` and `observer`. OpenCode's `general` is hidden. See [docs/SWARM.md](docs/SWARM.md).
  - Each agent has a model tier (`orchestrator`, `fast`, `specialist`, `deep`, `vision`). A tier
    is a list of `provider/model#variant` candidates, and apex uses the first one in OpenCode's
    catalog, so a free model that disappears no longer breaks the agent. Tiers and single
    agents can be overridden under `swarm`.
  - The subagent descriptions are routing rules. The orchestrator prompt says when to delegate,
    how to write a brief and how to check a child's work. It also mentions apex's own tools,
    listing only the modules that are on.
  - Read-only roles cannot edit, `explore`, `researcher` and `observer` cannot use `shell`, and
    no subagent launches another. A permission hook enforces this; it only tightens, never
    opens.
  - Prompts are in English and tell the model to reply and reason in the user's language.
  - Model maintenance. On `model.updated`, apex checks whether a tier lost its first candidate or
    whether new tool-calling models appeared (at most once every `swarm.reviewDays`, 7 by default).
    If so, `build` gets instructions to load the new `apex-swarm-models` skill, probe candidates
    and save them with the new `apex_swarm_models` tool (`status` / `set`). Saved candidates go to
    `<XDG_STATE_HOME>/opencode/apex-swarm.json` and come before `swarm.tiers` and the defaults.

## [1.1.0] — 2026-12-05

### Added

- **Agent request module** (`modules.agentRequest`, off by default). It sends each agent's
  `request.headers` and `request.body` from OpenCode's config; OpenCode 2.x accepts both but
  never sends them ([anomalyco/opencode#49550](https://github.com/anomalyco/opencode/issues/49550)).
  - Headers are added to every model request of the agent, except those OpenCode sets for the
    session.
  - The body is merged into the provider JSON. `temperature` and `top_p` are left out for
    models with `capabilities.temperature: false`, because V1 configs move the agent
    temperature there.
  - Temporary: switch it off once OpenCode sends these values itself. See
    [docs/AGENT-REQUEST.md](docs/AGENT-REQUEST.md).

## [1.0.1] — 2026-12-05

### Fixed (Redact)

- The `postgres-`, `mysql-`, `mongodb-` and `redis-connection-string` detectors masked any
  URL with that scheme, even a bare `postgres://db.internal:5432`, so the agent lost the
  address. They now match only URLs that carry credentials (`user:password@` or a
  `password=` query parameter).

## [1.0.0] — 2026-12-05

Credential management leaves apex for a standalone MCP server that works with any agent app;
apex keeps redacting the stored secrets and gains a module that adds MCP servers to OpenCode.

### Added

- **Extras module** (`modules.extras`, on): adds MCP servers to OpenCode's config through
  `ctx.mcp.transform`. A server with the same name in `opencode.json` wins. See
  [docs/EXTRAS.md](docs/EXTRAS.md).
  - `extras.credentialUse` → [credential-use-mcp](https://github.com/aorizondo/credential-use-mcp)
    (server `credential-use`): the agent runs the credential CRUD and the user approves each
    step in a form or a local page prefilled with the agent's proposal; a secret the user
    types never reaches the model, and one the agent reads (`cred_reveal`, approved per read)
    reaches it as a redacted marker. Also authenticating local proxies approved for a time or a
    number of uses, `credentials.changed` events, instructions and a skill. `"auto"` (default): on when `cred.kdbx` is, on the same
    file. The KDBX password goes by reference (`CREDUSE_KDBX_PASSWORD_ENV` /
    `CREDUSE_KDBX_PASSWORD_FILE`), never copied into the MCP config unless it is a literal.
  - `extras.astGrep` → [ast-grep-edit-mcp](https://github.com/aorizondo/ast-grep-edit-mcp)
    (server `ast-grep`): structural search and rewrite, off by default.
  - `extras.mcp.<name>`: any other server, same shape as an entry of `opencode.json`'s `mcp.servers`.

### Changed (breaking)

- **Cred is read-only.** It loads `cred.kdbx` and feeds every secret to Redact, reloading
  when the file changes (also when it appears later). apex never creates or writes the file.
  Without a KDBX, secrets saved by `/cred set` before 1.0 are still loaded and redacted.

### Removed (breaking)

- The `/cred` command (`set`, `add`, `edit`, `rm`, `list`, `get`, `learn`, `confirm`,
  `kdbx …`), the `apex_cred` tool and its channels, and `/cred learn`'s local model.
  `cred.llm` is ignored with a warning.
- The `cred_*` tools of the daemon's `apex` MCP server (it serves MCP Events only again),
  and the daemon's `/v1/cred` endpoint.

### Migration

- Keep `cred.kdbx` as it is: with `extras.credentialUse` on `"auto"`, the agent gets
  `credential-use_cred_add`, `…_cred_edit`, `…_cred_remove`, `…_cred_reveal`, `…_cred_list`
  and the proxy tools on the same file. The table in [docs/CRED.md](docs/CRED.md#migrating-from-0x) maps
  each old command.
- No KDBX yet: enable `cred.kdbx` (the password as `env:VAR`), and add your secrets again with
  `cred_add` or in KeePassXC.

## [0.9.0] — 2026-12-04

### Added (Cred)

- **Credential forms over MCP elicitation.** The daemon's `apex` MCP server now offers
  `cred_list`, `cred_add`, `cred_edit` and `cred_remove` (in OpenCode: `apex_cred_add`…).
  The last three ask the user with a form (form-mode elicitation, protocol 2026-07-28) and
  the daemon writes the answer straight into the project's KDBX: the model that called the
  tool gets only public metadata, never the secret. Invalid answers (short secret, name
  taken) are asked again with the reason, keeping what was typed except the secret;
  `cred_remove` asks for confirmation. The agent can suggest `name`, `kind`, `username`,
  `url` and `header` for `cred_add`, which prefill the form. Flow state travels in a signed,
  expiring `requestState` that never holds a secret.
- **`/cred add [name]` and `/cred edit <name>`** open those forms (they run the MCP tool
  without the model, so nothing lands in the session history) and reload the KDBX so the
  new secret is redacted at once. `/cred add name=value`, `--from-env`, `--from-file` and
  URIs work as before.
- The plugin hands the daemon the KDBX path and key (`POST /v1/cred`, loopback + token) on
  load and on every ping; the daemon keeps them in memory only. `/v1/state` lists which
  projects have forms enabled, without keys.
- Needs `cred.kdbx.enabled=true` plus `modules.events` and `modules.automations`. In form
  mode the secret is visible while typing (MCP forms have no hidden field).

### Changed

- The daemon loads `kdbxweb`/`hash-wasm` on first use, not at start.

### Fixed (Endpoints)

- **Orphan daemons at 100% CPU.** Bun sometimes hangs while loading modules (the MCP SDK's
  `zod/v4/locales`) before the daemon takes its lock, and every retry spawned another one.
  `ensureDaemon` now kills the child it spawned when it does not come up in time.

## [0.8.1] — 2026-12-04

### Fixed (Cred)

- **`/cred help` (and every `/cred` reply) showed nothing.** A `synthetic` only appears when a
  turn takes it from the inbox, and with `resume: false` that waited for the next prompt;
  even then the app shows a synthetic by its one-line `description` only. Replies now use
  `delivery: "queue"` with `resume: true`, so the session runs a turn that puts them on
  screen right away: in a claude-* session acpbridge answers it itself, free and verbatim
  (the text starts with its `<!-- acp-notice -->` marker); any other model is asked, in an
  HTML comment, to repeat the block as is. The `context` hook keeps the reply only in that
  turn's request; later requests, compactions and `generate` drop both the reply and the
  text-only answer that echoed it.

### Added (Advisor)

- **`advisor.markRead`** (default `true`): when the advisor answers with
  `apex_advisor_decide` and its turn ends, its session is marked read and archived again
  (`session.prompt` unarchives it), so it no longer shows as unread in the app. A turn that
  ends without a decision stays unread. The plugin API exposes neither `session.view` nor
  `archived`, so apex calls its own server (`POST /api/session/:id/view`,
  `PATCH /api/session/:id`) with the service password, read in-process and never exposed.

## [0.8.0] — 2026-12-04

### Added (Automations bridge)

- **`apex.event`: anything `events.ingest` accepts can trigger an OpenCode automation.**
  Verified end to end against OpenCode 2.4.4 (shell and code actions, source filter, server
  and daemon restarts). OpenCode's automations (≥ 2.4.1) run on timers or on MCP events, but have no webhook or HTTP
  trigger. The apex daemon now serves an MCP server with the Events extension (SEP-3415,
  protocol `2026-07-28`) on 127.0.0.1, and the plugin registers it as `apex` through
  `ctx.mcp.transform`. Each accepted ingest (verified `apex_webhook`, relays, scripts) is
  forwarded to it, so `{ type: "event", server: "apex", event: "apex.event", args: { source?,
  type? } }` fires the automation with `{ id, source, type?, payload, receivedAt }`.
  - Per-project URL (`/mcp/<directory>`): an automation only sees its own project's events.
  - Replay after a disconnect from an in-memory buffer (500 events), with `truncated` when
    events are missing (another daemon run, buffer overflow).
  - Port and token stay the same across daemon restarts (`mcp.json`, 0600), so the MCP entry
    stays valid; if the port is taken, the plugin re-registers it on its next ping.
  - The daemon no longer exits idle while event streams are open or a plugin pinged it in
    the last 10 minutes (the plugin pings every minute), so automations can always be created.
  - New switch `modules.automations` (default on with `events` and `endpoints`). A server
    named `apex` in your own MCP config takes precedence.
  - Built on `createMcpHandler` from `@modelcontextprotocol/server` 2.4.0 (new dependency);
    `events/list` and `events/stream` are implemented in `daemon/mcp.ts`.
- Docs: `docs/EVENTS.md` explains when to use automations (schedules, checks) and when apex
  (anything that comes from outside); the `apex-callbacks` skill recommends automations over
  writing a watcher when OpenCode has them.
- Version 0.8.0 in `package.json` and `index.ts`: a running 0.7.0 daemon (without the MCP
  server) is replaced when the plugin loads.

### Added (Cred)

- **`/cred help`** (also `-h`, `--help`, `ayuda`, or `/cred` with no arguments): the full user
  manual — saving, listing, removing, KDBX, `/cred learn`, how the agent uses `apex_cred`, tips.
  An unknown subcommand prints the error followed by the manual.

### Fixed (Cred)

- **`/cred` replies were reaching the model.** They are `synthetic` messages, which the model
  does see (an old comment claimed otherwise). Every reply now carries `metadata.apexUiOnly`
  and the module drops those messages in the `context`, `compaction` and `generate` hooks, so
  the manual, listings and notices show in the session without spending context or leaking into
  a compaction summary. Verified live: the drop is logged on every model call, and a model asked
  about the manual's first line reported not seeing it.
- **`/cred` replies used `delivery: "queue"`,** which delivered each one as a separate input
  once the turn ended — a pointless model call, or never delivered when the turn failed. They
  now use `steer` with `resume: false`: they wait in the inbox and ride on the next real call.

### Changed (Advisor)

- **The advisor session is named after the session it advises.** It was always titled
  `apex advisor`, so with several active trees you could not tell which advisor decided for
  which conversation. The title is now `apex advisor → <target title> [<target short id>]`
  (or `apex advisor → sesión <id>` when the target has no title). The short id is stable
  across renames and disambiguates equal titles; every permission evaluation refreshes it —
  even when the verdict comes from the 10-minute decision cache, so a rename is picked up on
  the next prompt without a model round trip (`syncAdvisorTitleForRoot`, called before the
  cache fast-path in `advisor.ts`). New exports in `core/advisor-session.ts`:
  `advisorTitleFor()` (pure), `ensureAdvisorTitle()` (best-effort, idempotent) and
  `syncAdvisorTitleForRoot()`. The in-process advisor state cell moved to key `v2` to hold the
  last-applied title per advisor session.

## [0.7.0] — 2026-12-02

### Added

- **Cred KDBX backing store.** `cred.kdbx` enables a `.kdbx` (KeePassXC/KeePass) file as the credential source of truth: loaded at startup, watched for external changes, and written on `/cred set`/`rm`. All protected values feed the redaction engine via cred patterns. Implemented with `kdbxweb` + `hash-wasm` (Argon2, pure WASM).
- **Extended `/cred` command.** `get`, richer `set` (URI parsing like `ssh://user:pass@host:22`, `--username/--password/--url/--kind/--secret.*`), and `kdbx status|reload|save`.
- **`apex_cred` agent tool + temporary channel tools.** Agent can list/get public metadata and `open` a handle without seeing secrets; apex spawns `apex_cred_use_<handle>` for safe actions (SSH exec, HTTP request with injected auth). Channel outputs are defensively redacted.
- **Cred redaction variants.** Added base64url variant; KDBX protected/custom fields included.

### Fixed

- **`apex_cred` channels could send the secret to any host.** `request` accepted an arbitrary `url` and `exec` an arbitrary `host`, so an agent could point a channel at its own server and receive the `Authorization` header or the password. The destination now always comes from the credential: HTTP only reaches the stored URL's own origin (other origins are refused before anything is sent, redirects are not followed, the auth header cannot be overridden), and SSH takes host, port and user from the credential. Channel code moved to `core/cred-channel.ts`.
- **Temporary `apex_cred_use_<handle>` tools never appeared.** They were only added when the tool transform first ran; opening or closing a channel now calls `ctx.tool.reload()`. `apex_cred action=use` is the same call without the dedicated tool.
- **SSH channel no longer needs `sshpass`.** The password is handed over through `SSH_ASKPASS` (`SSH_ASKPASS_REQUIRE=force`), still never in argv. A malformed `ssh://` URL returns an error instead of throwing.
- **KDBX entries sharing a title (or with no title) were left unredacted.** The second entry overwrote the first in the index; each now gets a unique name (`name#2`, `entry-<uuid>`).
- **KDBX watcher went blind after the first atomic save.** It watched the file's inode; it now watches the directory. A failed reload keeps the last good index.
- **KDBX file was created `0644`**; now `0600`. `/cred set` reports when the entry could not be saved to the file instead of claiming success.
- Channel output is scrubbed of every stored secret and of derived strings (the Basic base64); public metadata no longer includes the URL query.

### Changed

- **`@opencode/plugin` / `@opencode/plugin-browser` bumped to `^2.4.3`** (a fresh npm install already resolved inside that range). Code adapted to the 2.4 plugin API: the tool execute `Context` now requires `tool.call`, which `tools.run` implements by delegating to another registered tool under the same `events.tools` allow/deny; `browser.target` declares the `output` schema it always returned; `index.ts` `VERSION` was stuck at 0.5.0 and now matches the package.

## [0.6.0] — 2026-11-30

### Added (Advisor)

- **Advisor sees your real conversation, not just the bare permission request.** New
  `advisor.conversationContext` (default `true`) and `advisor.conversationMessages` (default
  `10`): before judging a permission, apex pulls your last user messages from the actual
  session tree (`session.context`) and adds them to the request as `{{conversation}}`, so a
  permission you already granted in plain chat ("you can run X from now on") is taken into
  account — the same way a model that simply has the full conversation in context would.
  Only `type: "user"` messages are used (never model/tool text — that would be a
  prompt-injection vector), each one is redacted through Redact's own engine before leaving
  the requesting session, and the block is folded into the decision cache key so a stale
  cached `deny` isn't served after you grant permission mid-conversation.

### Changed

- **Advisor session is archived automatically.** It was cluttering the desktop app's session
  list — one per active session tree, never meant to be opened by hand (the real audit trail is
  `apex:auditlog`). `core/advisor-session.ts` now calls `session.update({ archived: true })` right
  after creating it, and retrofits sessions created before this change on first reuse.

### Added

- **`cred` module — `/cred` command.** Declares secrets by exact literal (`/cred set
  name=value`, `--from-env`, `--from-file`), so Redact masks them with recall 100% and no
  guessing. Works with no model configured; `/cred learn "free text"` is an optional local-model
  path (`cred.llm.enabled`, off by default) that only proposes a candidate — the value never
  appears in the response, and nothing is saved until `/cred confirm`. New secrets apply to the
  redaction engine immediately (no restart): `core/redact.ts` now accepts a pattern getter, and
  `redact.ts` reads the cred store's literals on every redaction via a small shared singleton in
  `core/cred.ts`.

## [0.5.1] — 2026-11-26

### Fixed

- **Redaction froze OpenCode on long sessions.** The `k8s-secret-data-value` pattern (from
  warden) had an unbounded, ambiguous lookbehind (`\s+` crossing lines, unlimited repetition):
  one pass over a ~500 KB context took ~80 s of CPU in Bun/JSC. Since the `context` hook
  re-redacts the whole history on every request, the server stopped answering `/health`, the
  desktop app killed it, and the busy session resumed into the same freeze on every restart.
  The lookbehind is now bounded (`[ \t]` indentation, up to 16 keys between `data:` and the
  value, lines up to 512 chars): ~80 ms on the same text. It also matches keys with `.` and `-`.

## [0.5.0] — 2026-11-25

### Removed

- **`apex_service` (supervised microservices) and daemon autostart.** They made the apex
  daemon much larger without being needed to receive webhooks or publish a port. What was
  removed:
  - the supervisor: restarts with backoff, adopting processes from a previous daemon, logs,
    and the per-service ingest token;
  - autostart: the crontab or Windows logon task, and its launcher script.

  The daemon now does two things: OpenTunnel routes and verified webhooks. To expose its own
  microservice, the agent runs it (skill `apex-callbacks`, `run-anywhere.md`) and publishes
  its port with `apex_tunnel`. After a reboot, the daemon comes back when apex loads in any
  project.

### Changed

- Webhook routes are read straight from the webhook entries instead of being duplicated as
  tunnel entries.
- The daemon's ports are no longer persisted between runs.
- A newer plugin simply stops the old daemon and starts its own.

## [0.4.0] — 2026-11-25

### Added

- **`endpoints` module (on by default): public URLs, verified webhooks and supervised
  microservices.** Four tools:
  - `apex_webhook` creates a webhook URL that verifies GitHub, Stripe or Slack signatures,
    a generic HMAC-SHA256 or a token, then calls `events.ingest` on loopback. Senders never
    get the server password, and the agent writes no relay code.
  - `apex_tunnel` publishes a local port on an OpenTunnel HTTPS URL.
  - `apex_service` runs a microservice the agent wrote. It restarts with backoff, keeps
    logs, can have a public URL, and wakes agents through a local ingest with its own token.
  - `apex_daemon` reports status, turns autostart on or off, and stops the daemon.

  Webhooks, tunnels and services can have a TTL, so they are temporary or permanent.
- **apex daemon.** One process per user keeps these alive, outside the plugin that OpenCode
  unloads after 60 minutes.
  - It runs on OpenCode's own executable in bun mode (`BUN_BE_BUN=1`), so it works on
    Linux with any init system, on macOS and on Windows, without systemd, launchd or the
    opentunnel CLI.
  - A lockfile ensures there is only one.
  - It uses `@opentunnel/client` on the device's `default` tunnel, alongside OpenCode
    remote access, with its own routes.
  - It applies TTLs even with OpenCode closed.
  - A newer daemon adopts the services of the one it replaces instead of restarting them.
  - It exits after 10 minutes with nothing to keep.
- **Optional autostart** after a reboot: a crontab `@reboot` line on Linux, macOS and BSD,
  a logon task on Windows. Off by default.
- **New packaged skill `apex-endpoints`.** `apex-callbacks` now points to `apex_webhook`
  and `apex_service` before hand-written relays and OS units. See
  [docs/ENDPOINTS.md](docs/ENDPOINTS.md).

### Dependencies

- `@opentunnel/client` ^0.7.0. Its peer `effect` is the one `@opencode/plugin` already
  brings.

## [0.3.0] — 2026-11-25

### Deprecated

- **The browser module is deprecated and now off by default.** OpenCode's own
  [browse](https://opencode.ai/product/browse) (an MCP server plus a Chromium extension)
  lets agents use your real browser: your tabs and logins, no remote debugging and no
  consent prompt, handoffs for logins and 2FA, tab recordings. With both on, the agent
  got two browser toolsets that overlapped. The module stays for what browse does not do:
  serving OpenCode's `browser.*` tools from a headless or remote Chromium over CDP, and the
  `browser.*` performance captures. Turn it back on with `"modules": { "browser": true }`;
  it logs a deprecation warning. It may be removed in a later release.

## [0.2.6] — 2026-11-25

### Added

- **`tempAccess` module (on by default): OpenCode's temporary directory without asking.**
  OpenCode tells the model to prefer `<tmpdir>/opencode` (`/tmp/opencode` on Linux) over
  `/tmp`, "pre-created and approved for external access", but no rule approves it, so
  every read or write there asked for `external_directory`. apex now allows those requests
  through a `permission.evaluate` hook. It only turns `ask` into `allow`, only when every
  requested path is inside that directory, and a deny you configure still wins, since
  OpenCode evaluates configured denies first. It runs after the guard and before the
  advisor. Turn it off with `"modules": { "tempAccess": false }`.

## [0.2.5] — 2026-11-24

0.2.4 was never published to npm. Its changes are part of this release.

### Added

- **`apex_callback_endpoint` finds OpenCode's remote access on its own.** When the
  background service has remote access on (`opencode service set remote true`, an
  OpenTunnel tunnel that OpenCode keeps up), `publicUrl` reports its address and the new
  `publicUrlSource` says `service-remote`. Precedence is `apex_set_callback_url` (runtime)
  > `events.server.publicUrl` (config) > remote access. apex reads the same files as
  OpenCode: the route from the service config and the tunnel hostname from OpenTunnel's
  `default` profile. It says that remote access is configured, not that the tunnel is
  connected right now. `opencode serve` run in a terminal never reports it, because only
  the service serves the tunnel.
- `publicRpc`: the `rpc.*` URLs built on `publicUrl`, for senders on other machines.
- The `apex-callbacks` skill makes OpenTunnel the first tunnel to try. It covers
  publishing a relay with `opentunnel route add <port>` and what that relay may trust:
  every request comes from loopback, so it must always check its token or signature. It
  also covers remote access for senders the user controls. Third-party webhooks always
  go to a relay, never to the server URL and password, which give full control of
  OpenCode.

## [0.2.4] — 2026-11-02

### Added

- **The advisor now knows whose process a `kill` targets.** Before asking about a `shell`
  permission that contains `kill`, `pkill`, `killall` or `kill $(pgrep …)`, apex reads
  `/proc` and adds a `{{processes}}` block to the request. For each target it gives the
  owner, the command, who launched it, and whether it is critical. Critical means the
  OpenCode server itself, one of its parents, or PID 1. Who launched it comes from
  `OPENCODE_SESSION_ID`, which OpenCode's `shell` tool exports to every command. The
  possible values are this conversation (any session in the same tree), another
  OpenCode conversation, the user, another user, or unknown. `kill -1`, `kill 0`,
  process groups and patterns that match nothing get an explicit note.

  Before this change the advisor only saw `kill 705875`. With a rule like "deny killing
  processes that are not ours", it denied every plain `kill <PID>`, including processes
  the agent had just started.
- `advisor.processContext` (default `true`) turns it off. It only works on Linux; on other
  systems, or when `/proc` cannot be read, the request is unchanged.

### Changed

- The advisor's cache key includes the process block. An answer for `kill 1234` is not
  reused once PID 1234 belongs to a different process.
- A custom `promptTemplate` without `{{processes}}` gets the block appended at the end.

## [0.2.3] — 2026-10-25

### Changed

- The `apex-callbacks` skill now teaches relays in general, not only watchers and webhooks.
  It covers:
  - any source: messaging, email, SSE/WebSocket streams, queues, webhooks;
  - any language and OS;
  - what relay code can do with OpenCode and MCP tools through `tools.run`, and its limits;
  - reachability: a relay behind NAT can't receive Internet webhooks without an outbound
    mode, a tunnel (Cloudflare, Tailscale, ngrok), reverse SSH or store-and-forward.

  `SKILL.md` stays short. The detail moved to `references/` (relays, reachability,
  run-anywhere, examples), with a Python SSE relay, PowerShell ingest and GitHub signature
  checks in the Node webhook relay. It also documents the subscription filter operators.

- Corrected the dependency explanation. OpenCode ≥ 2.1 serves `effect` and
  `@opencode/plugin` to plugins from its own copy. What has to match the host are the other
  `@opencode/*` packages installed with apex.

## [0.2.2] — 2026-10-23

### Fixed

- The guard's built-in rules for `apex-advisor` were dropped: the validated config always
  carries `guard.agents: {}`, and a shallow merge replaced the defaults. `agents` is now
  merged per agent.
- `{{payload}}` (the whole payload as JSON) was not substituted in prompt templates. The
  default template uses it, so its prompts came out with the literal placeholder.
- `apex_list_subscriptions` now also lists the subscriptions from config (`readonly: true`),
  as its description already said.
- The `apex_subscribe` tool described `agent` as a filter. It is the agent the target session
  is switched to before delivery.
- The `redact.process` RPC ignored `redact.allowlist`.
- `~/` was not expanded in `browser.profile` or in `redact.key: "file:~/…"`.
- Config files with syntax errors were applied partially without any notice. apex now logs
  `config syntax errors in <file> (… @ line N)`.
- The `browser_target` tool description claimed a `profile` needs no remote debugging. It
  does: apex reads that profile's `DevToolsActivePort`.
- The template `opencode-apex.jsonc` was invalid JSONC: a multi-line string was silently
  cut. Its `in` filter example also used a wildcard that `in` doesn't support.

### Changed

- Runtime messages of `tools.run`, server discovery, compatibility warnings and the events
  tool descriptions are now in English.
- The documentation is now in English and written for readers new to OpenCode plugins and RPC.
  It states that apex is **OpenCode V2 only (≥ 2.1)**.
- Added an MIT license, and repository metadata pointing to
  https://github.com/aorizondo/opencode-apex.

## [0.2.1] — 2026-10-23

### Fixed

- The version-mismatch warning recommended `opencode plugin update`. In OpenCode 2.1 that
  command only handles TUI plugins, and for server plugins it answers `Plugin is not
  configured`. The warning now gives the procedure that works: stop OpenCode, delete
  `~/.cache/opencode/npm/opencode-apex@*`, start it again.

## [0.2.0] — 2026-10-23

Automations that survive OpenCode V2 unloading plugins: everything comes in through the
server's RPC.

### Breaking

- **Plain HTTP listener removed** (`events.listener`, port 4599). OpenCode unloads a project's
  plugins after 60 minutes without session activity, and the listener closed with the plugin.
  The key is now ignored with a warning. Callbacks come in through `apex/events.ingest`;
  webhooks come in through a relay (n8n or a small daemon) that calls that RPC.
- `apex_set_callback_url` now sets the **server's public URL**, for senders on other machines
  (a tunnel or reverse proxy to the server's base URL). It used to set the listener's URL.
- `apex.status` returns `endpoint` instead of `callback`.

### Fixed

- **The `apex` RPC was never registered on OpenCode ≥ 2.1.** The definition used `name`, but
  V2 indexes RPCs by `id`, so every call returned `rpc.unavailable`.
- **State shared across projects.** The module is imported once per process, yet the main
  session, the ingest handler and the dedup cache were module-level variables. One project
  could deliver events into another project's session, and unloading one project broke
  ingest for the others. The state is now per project.
- **Binding to another project's session.** OpenCode's event bus is global, so every apex
  instance also bound to new sessions of *other* projects. Events from other projects are
  now ignored.
- **Did not load on OpenCode 2.1.** apex pinned `effect` 4.0.0-rc.112, while
  `@opencode/plugin` 2.1 uses 4.0.1 (`Schema.isStartsWith is not a function`).

### Added

- **`apex/tools.run` RPC.** An external program runs one OpenCode tool (built-in, plugin or
  MCP), with no model involved.
  - Configured in `events.tools`: `allow`, `deny`, the `agent` whose permissions apply, and
    `timeoutMs`.
  - Runs in a hidden per-project runner session (agent `apex-runner`).
- **Server discovery:** the `apex_callback_endpoint` tool and the `server.info` RPC.
  - They return the base URL, the project's RPC URLs, Basic auth and *where* to read the
    password (never the password itself), plus curl examples.
  - The base URL comes from `events.server.url`, then the background service record (matched
    by pid), then `opencode serve --port`.
- **The `apex-callbacks` skill ships with the package** and registers itself. It covers
  stateful watchers, systemd/cron, the webhook relay and n8n, and `tools.run`.
- **Staying compatible with OpenCode releases.**
  - `effect` is no longer a direct dependency: it is an optional peer, satisfied by
    `@opencode/plugin`'s copy.
  - `@opencode/plugin` and `@opencode/plugin-browser` use `^2.1.1`.
  - Load-time warning (`core/compat.ts`) when there are two copies of `effect`, or when
    OpenCode is newer than the installed `@opencode/plugin`.
  - `prepublishOnly` installs the package the way OpenCode does and fails if the
    dependencies drift (see docs/TROUBLESHOOTING.md).
- Tests in `test/events.test.ts`, and the `npm test`, `npm run typecheck` and
  `npm run check:install` scripts.

## [0.1.0]

First published version.
