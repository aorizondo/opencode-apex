# Live output of shell commands

Since 2.4.11. Follow what a shell command prints while it runs, for your session and its subagents, in one place:
a **Live output** panel in Desktop, `/apex-live-output` in the TUI. Plus an opt-in setting that makes programs
print sooner (`shell.unbuffer`).

Needs `modules.ui` (the `apex-ui` RPC lives there). It does **not** need `workbench.enabled`.

## What OpenCode already shows

Checked in OpenCode's source (tag v2.6.6) and on a live 2.6.7 server; the windows themselves were not looked at by the
author of this feature (see "Not checked" below).

| Where | What it shows while a command runs |
| --- | --- |
| Desktop | The command's row in the timeline opens by itself while it runs and streams the output into a console card. |
| TUI | The command's row in the transcript reads the output every second while it runs. The subagent popup opens a shell output dialog (paging, live follow, copy). |
| OpenCode Web | Not looked at. |

Those views belong to **one transcript row** each. A command a subagent started is in the child session's transcript, not
yours; a command that scrolled away is not in front of you. OpenCode has no list of "what is running now in this
session tree". That list, and following one entry of it, is what apex adds. apex does not redraw the rows OpenCode has.

## Use it

- **Desktop:** the "apex: open live output" command, or the **Live output** panel from the panel launcher.
  Pick a command in the list at the top (yours, or `explore · running 12s · $ make` for a subagent's). The output follows
  by itself and stops following when you scroll up. **Copy** puts the command and its output on the clipboard.
- **TUI:** `/apex-live-output` opens a panel beside the session (the same command closes it). `←`/`→` pick a command,
  `c` copies, `r` reloads the list, `f` fullscreen, `Esc` closes. The output sticks to the bottom until you scroll up.
- **Open by itself:** `shell.liveOutput.autoOpen: true` (default `false`) opens the panel on the new command when a
  command starts in the session you are looking at (or one of its subagents). Nothing opens unless you ask for it.

The list holds the commands that run now and those that ended in the last 15 minutes (at most 40), with the agent that ran
them, state, exit code and size. It refreshes when a command starts or ends. The output is read once a second while the
command runs **and the panel is open**; a hidden or closed panel stops asking within a few seconds.

Opening a very long log starts near its end (the last 64 KB, from the start of a line) and says how much it skipped.

## What you see is cleaned

- Terminal escapes are removed (colours, cursor moves, window titles, other control characters). Nothing raw reaches a UI.
- A line a program rewrites with carriage returns (a progress bar) shows its last state, not every frame.
- A line is shown when it is complete. The line being written is held back (so nothing is cut in the middle of a word, a
  character or a secret), except that a progress frame ended with `\r` shows as the "current line". A prompt without a
  newline (`Password: `) therefore appears when the command ends or the line is finished.
- A long unfinished line (over 16 KB) is released in pieces; a PEM key block (`-----BEGIN …`) is held until its end.

## Secrets and paths

- Output and command lines go through apex's redactor before they leave the server, with the same strict engine apex
  uses for text it injects into the model's context. It runs even with `modules.redact` off (the redact module still loads
  its engine). With no engine at all (apex's redact module never loaded) **nothing is returned**: the reply is
  `{ code: "no-redactor" }` and the view says so. This is stricter than `plan.view` (which shows `[redacted]`) and
  `ui.ts` titles (which fall back to the raw text).
- Only complete lines are redacted and sent, so a secret cannot straddle two reads. One limit: a single line longer than
  16 KB is released in pieces, cut after a comma, a semicolon or a space. Only a value with none of them for 8 KB can be cut
  in two, and then its halves are redacted apart.
- The client never sends a path. It names a command by its id (`sh_…`), and apex only knows the ids OpenCode reported
  for **this project's** sessions. The file path comes from OpenCode's own `shell.created` event and is checked again on
  every read: OpenCode's output file name, inside `<XDG_DATA_HOME or ~/.local/share>/opencode/shell/<project>/`, the real
  path inside the real shell directory, not a link (opened with `O_NOFOLLOW`), a regular file. The command's session must
  be in the same session tree as the one asking, and its project folder must be the project of that session.

## Reference: the RPC

`apex-ui` (`POST <server>/api/rpc/apex-ui/<method>?location[directory]=<dir>`, body `{"input": …}`), always available
with `modules.ui`:

| Method | Input | Reply |
| --- | --- | --- |
| `shell.list` | `{ sessionID }` | `{ rootID, now, commands: [{ id, command, sessionID, agent, own, status, started, ended?, exit?, bytes }] }` |
| `shell.read` | `{ sessionID, id, offset? }` | `{ text, partial, next, size, from, skipped, done, status, exit? }` |

`shell.read`: with no `offset` it starts near the end. `text` is complete lines to append, `partial` is the unfinished
progress line (it replaces the previous one), continue from `next`. At most 64 KB are read per call; a reader more than
256 KB behind jumps to the tail (`skipped` says by how much). `done` is true when the command ended and everything was
delivered. A read that returns `next` equal to the offset while `size` is larger means a line is still being written:
wait, do not read again at once.

Event `shell.live` `{ rootID, sessionID, id, change: "started" | "ended", autoOpen }`: ids only, to every subscriber.

Where the commands come from: OpenCode's `shell.created` / `shell.exited` / `shell.deleted` events (a push: nothing polls
while nobody looks), plus `GET /api/shell` when the list is asked (commands that began before apex loaded). The job list
(`/api/experimental/job`) does not do: a foreground command is not a job. Commands that ended before apex loaded are not
listed.

## Make programs print sooner: `shell.unbuffer`

OpenCode captures a command's output through a file, not a terminal. Many programs buffer their output when stdout is not a
terminal, so lines arrive late and in a block (a Python script printing once a second showed its first line when it ended).

`shell.unbuffer: true` (default `false`) adds these variables to every shell command OpenCode starts, with the `shell`
hook `create.before`:

| Variable | Why |
| --- | --- |
| `PYTHONUNBUFFERED=1` | Python (and pip, pytest, ansible…) flushes on each write. |
| `GIT_FLUSH=1` | git flushes its output after each write (documented in git(1)). |

A variable that is already set (by you, the session or another hook) is never changed, and a command's own inline
assignment (`PYTHONUNBUFFERED=0 python x.py`) wins as usual. Left out on purpose: `FORCE_COLOR` and anything that changes
what is printed, `NODE_OPTIONS`, `RUBYOPT`, `LD_PRELOAD` and `stdbuf` wrappers.

Not covered: C programs that buffer in libc (`grep`, `sed`, `awk`, most coreutils). Run them by hand as
`stdbuf -oL grep …` (GNU coreutils; Linux) or use their own flag (`grep --line-buffered`, `sed -u`, `awk -W interactive`).
Node, Go, Rust and Java already write as they go. On Linux you can also watch a buffering process write with
`strace -f -e trace=write -p <pid>` to see when it really writes; apex does nothing with pipe internals.

## Not checked

The Desktop panel (`gui/live-output.ts`) and the TUI panel (`client/tui-live-output.tsx`) were typechecked and their pure
part is tested, and the server half was proven on a live isolated server, but no one has looked at them in a real window.
To check by eye, see the list in [CHANGELOG.md](../CHANGELOG.md) under 2.4.11.
