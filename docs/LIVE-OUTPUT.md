# Live output of shell commands

Follow what a shell command prints while it runs, in one place, for your session and its subagents. Desktop has a **Live output** panel; the TUI has `/apex-live-output`. A second setting makes programs print sooner (`shell.unbuffer`).

## Turn it on or off

Off by default. Nothing to install. Turn it on with `"modules": { "ui": true }`.

| What | Key | Default |
| --- | --- | --- |
| The panel and its RPC | `modules.ui` | off |
| The panel opens by itself when a command starts | `shell.liveOutput.autoOpen` | `false` |
| Programs flush their output sooner | `shell.unbuffer` | `false` |

The panel does not need `workbench.enabled`, but it does need `modules.ui`. Set the keys in the apex options of `opencode.json` or on the Desktop settings page (Live output group). A repository file may set them too: they weaken nothing.

## Example

Turn the panel on, open it by itself when a command starts, and make programs print sooner:

```jsonc
{
  "modules": { "ui": true },
  "shell": { "liveOutput": { "autoOpen": true }, "unbuffer": true }
}
```

In a session that runs a long command:

- **Desktop:** the panel opens by itself with `autoOpen`; otherwise run the command "apex: open live output", or open **Live output** from the panel launcher. Pick a command in the list at the top (yours, or a subagent's, such as `explore · running 12s · $ make`). The output follows by itself and stops when you scroll up. **Copy** puts the command and its output on the clipboard.
- **TUI:** type `/apex-live-output` (the same command closes the panel). `←`/`→` (or `h`/`l`) pick a command, `c` copies, `r` reloads the list, `f` is fullscreen, `Esc` closes.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `shell.liveOutput.autoOpen` | `false` | Open the panel on a new command in the session on screen (or one of its subagents). |
| `shell.unbuffer` | `false` | Add `PYTHONUNBUFFERED=1` and `GIT_FLUSH=1` to every shell command OpenCode starts. |

All keys: [CONFIG.md](CONFIG.md#all-settings).

## Limits

- apex adds a list of what runs now in the whole session tree, and following one entry of it. It does not redraw the rows OpenCode already shows in its own transcript.
- The list holds commands that run now and those that ended in the last 15 minutes, at most 40, with agent, state, exit code and size. Commands that ended before apex loaded are not listed.
- The output is read once a second, only while the command runs **and the panel is open**. Opening a very long log starts at its last 64 KB and says how much it skipped. A reader more than 256 KB behind jumps to the end.
- The view is cleaned: terminal escapes are removed, and a line rewritten with carriage returns (a progress bar) shows its last state. A line is shown when it is complete, so a prompt without a newline (`Password: `) appears when the command ends. A line over 16 KB is released in pieces; a PEM key block is held until its end.
- Only complete lines leave the server, and all of them go through apex's strict redactor, even with `modules.redact` off. If no redactor exists at all, nothing is returned (`code: "no-redactor"`).
- The client never sends a path. It names a command by id (`sh_…`), and apex only knows commands OpenCode reported for this project's sessions. Each read checks the output file again (inside OpenCode's `shell` data folder, a regular file, no link, same session tree).
- `shell.unbuffer` never changes a variable that is already set, and a command's own inline assignment wins. It does not help C programs that buffer in libc (`grep`, `sed`, `awk`, most coreutils): run them as `stdbuf -oL grep …`, or use their flag (`grep --line-buffered`, `sed -u`). Node, Go, Rust and Java already write as they go.
- The Desktop and TUI panels are typechecked and their logic is tested, but nobody has checked them by eye in a real window.

## Reference: the RPC

`apex-ui` (`POST <server>/api/rpc/apex-ui/<method>?location[directory]=<dir>`, body `{"input": …}`), available with `modules.ui`:

| Method | Input | Reply |
| --- | --- | --- |
| `shell.list` | `{ sessionID }` | `{ rootID, now, commands: [{ id, command, sessionID, agent, own, status, started, ended?, exit?, bytes }] }` |
| `shell.read` | `{ sessionID, id, offset? }` | `{ text, partial, next, size, from, skipped, done, status, exit? }` |

`shell.read`: with no `offset` it starts near the end. `text` is complete lines to append, `partial` is the unfinished progress line (it replaces the previous one), continue from `next`. `done` is true when the command ended and everything was delivered. If `next` equals the offset while `size` is larger, a line is still being written: wait.

Event `shell.live` `{ rootID, sessionID, id, change: "started" | "ended", autoOpen }`: ids only.

The list comes from OpenCode's `shell.created`, `shell.exited` and `shell.deleted` events (nothing polls while nobody looks) plus `GET /api/shell` when the list is asked.
