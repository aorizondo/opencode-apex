# Live output of shell commands

Follow what a shell command prints while it runs, in one place, for your session and its subagents. Desktop has a **Live output** panel; the TUI has `/apex-live-output`. A second setting makes programs print sooner (`shell.unbuffer`).

## Turn it on or off

Off by default. Nothing to install. Turn it on with `"modules": { "ui": true }`.

| What | Key | Default |
| --- | --- | --- |
| The panel and its RPC | `modules.ui` | off |
| The panel is added by itself when a command starts (in the background) | `shell.liveOutput.autoOpen` | `false` |
| While the panel is on screen, the newest command is the one it shows | `shell.liveOutput.follow` | `true` |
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

- **Desktop:** with `autoOpen` the panel comes up once per session. With the side region closed it opens on screen (in a narrow window, in the background, so the view does not switch). With the region open and another panel on screen, it is added as a background tab if it is not listed yet. It never takes the keyboard, never replaces another panel, and is not added again for that session after you close it. Otherwise run the command "apex: open live output", or open **Live output** from the panel launcher. Pick a command in the list at the top (yours, or a subagent's, such as `explore · running 12s · $ make`). With **Follow newest** on (the default), a command that starts becomes the one shown; picking an older command pauses it, and scrolling up pauses it until you are back at the bottom. The button in the panel stops a running follow, and when it is paused or off it resumes at the newest running command. The button's choice is stored in the window, not in `opencode.json`; a change of `shell.liveOutput.follow` in the settings wins over it. **Copy** puts the command and its output on the clipboard.
- **TUI:** type `/apex-live-output` (the same command closes the panel). `←`/`→` (or `h`/`l`) pick a command, `c` copies, `r` reloads the list, `t` turns Follow newest on or off, `f` is fullscreen, `Esc` closes. With `autoOpen` the panel is added only when no other panel is open, without taking the focus; the TUI cannot add a tab in the background, so it does not replace another panel.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `shell.liveOutput.autoOpen` | `false` | Add the panel on a new command in the session on screen (or one of its subagents), without taking the focus or the selection. |
| `shell.liveOutput.follow` | `true` | While the panel is on screen, a command that starts becomes the one it shows. Off: the command you picked stays. |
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
- The Desktop and TUI panels are typechecked and their logic is tested (`test/wb-live-output-model.test.ts`), but nobody has checked them by eye in a real window. The Desktop focus fault (the panel took the keyboard and switched the command on every start) was reported by a person in 2.4.42; the fix is not yet checked on screen.
- Desktop scroll pausing uses the scroll position of the output (`onScroll`, `fy` and `maxY`); if the host does not report it in a window, following simply does not pause on scroll. The TUI does not pause on scroll (its `stickyScroll` only keeps the bottom).
- The auto-open in Desktop opens the panel with `Layout.OpenPanel` and no `background` when the side region was closed (the panel is then the one on screen), and with `background: true` in a narrow window or when another panel is open (the host documents `background` as "opens the tab without selecting it"). Whether the keyboard stays in the composer is the host's behaviour and is not checked.

## Reference: the RPC

`apex-ui` (`POST <server>/api/rpc/apex-ui/<method>?location[directory]=<dir>`, body `{"input": …}`), available with `modules.ui`:

| Method | Input | Reply |
| --- | --- | --- |
| `shell.list` | `{ sessionID }` | `{ rootID, now, follow, commands: [{ id, command, sessionID, agent, own, status, started, ended?, exit?, bytes }] }` |
| `shell.read` | `{ sessionID, id, offset? }` | `{ text, partial, next, size, from, skipped, done, status, exit? }` |

`shell.read`: with no `offset` it starts near the end. `text` is complete lines to append, `partial` is the unfinished progress line (it replaces the previous one), continue from `next`. `done` is true when the command ended and everything was delivered. If `next` equals the offset while `size` is larger, a line is still being written: wait.

Event `shell.live` `{ rootID, sessionID, id, change: "started" | "ended", autoOpen, follow }`: ids only. `follow` is `shell.liveOutput.follow`.

The list comes from OpenCode's `shell.created`, `shell.exited` and `shell.deleted` events (nothing polls while nobody looks) plus `GET /api/shell` when the list is asked.
