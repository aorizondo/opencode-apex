# Browser module (deprecated)

> [!WARNING]
> **Deprecated, and off by default.** OpenCode's own [browse](https://opencode.ai/product/browse) replaces this module: use it to let agents work in **your own browser**, with its tabs and logins. This module is kept only for what `browse` does not do: serving OpenCode's `browser.*` tools from a **headless or remote Chromium over CDP** (a server, CI, a tunnel), and the trace, CPU and heap captures. It may be removed in a later release.

OpenCode's browser tools (open a tab, snapshot, click, fill a form, read the console…) need a browser attached to the session, and only the desktop app attaches one. On a server or in the TUI every browser tool fails with `[browser.disconnected] No desktop browser is connected to this session.` This module attaches a Chromium you choose (Chrome, Chromium, Edge, Brave) over the Chrome DevTools Protocol (CDP). It does not wrap or rename any OpenCode tool: apex only provides the browser behind them.

## Turn it on or off

Off by default. Turn it on with `"modules": { "browser": true }`. The module's connection settings (`browser.cdpUrl`, `browser.headers`, `browser.caFile`, `browser.insecureSkipVerify`) and `modules.browser` count only from your global config.

Loading the plugin never opens a connection. A session gets a browser only after the agent calls `browser_target`, or you type `/browser-target`.

## Example

1. Start a Chromium with remote debugging and its **own** profile directory:

   ```sh
   google-chrome --remote-debugging-port=9333 --user-data-dir="$HOME/.cache/apex-chrome"
   ```

   Port 9333 rather than 9222: a stale `DevToolsActivePort` file from your everyday Chrome often still claims 9222.

2. Turn the module on and point it at that port:

   ```jsonc
   {
     "modules": { "browser": true },
     "browser": { "mode": "external", "cdpUrl": "9333" }
   }
   ```

3. In a session, ask for the browser once: the agent calls `browser_target({ mode: "external" })`, or you type `/browser-target external`. From then on that session's browser tools run against your Chromium.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `browser.mode` | `auto` | `in-app`: never attach, release any attachment, the desktop app serves. `external`: attach when asked. `auto`: nothing until asked, then the same as `external`. |
| `browser.cdpUrl` | `auto` | `auto`, a port (`9222`), `http://host:port`, or `ws://` / `wss://` URL. |
| `browser.profile` | empty | A Chromium user-data directory (`~/` allowed). Wins over `cdpUrl`. |
| `browser.connectTimeoutMs` | `90000` | How long one connection attempt may take. |
| `browser.reconnectSeconds` | `15` | Wait before re-attaching after being replaced (0 = at once). |
| `browser.headers` | `{}` | Extra headers for a `wss://` endpoint behind a proxy. |
| `browser.caFile` | empty | CA certificate for that proxy. |
| `browser.insecureSkipVerify` | `false` | Skip certificate checks. Quick tests only. |

All keys: [CONFIG.md](CONFIG.md#all-settings).

You can switch at any time, without reloading. The tool and the command win over the config value until the plugin reloads:

```text
browser_target({ mode: "external", cdpUrl: "wss://tunnel.example/devtools" })
/browser-target external 9333
/browser-target external wss://tunnel.example/devtools
/browser-target external ~/.config/google-chrome
```

In the command, a destination starting with `/` or `~` is a profile directory; anything else is a URL or port. Leaving it out keeps the current one.

### How `cdpUrl` is resolved

| Value | What happens |
| --- | --- |
| `ws://…` / `wss://…` | Used as is (a remote browser behind a tunnel or proxy). |
| `profile` set | Reads that profile's `DevToolsActivePort` file (written by Chrome while remote debugging is on). |
| `auto` | Reads `DevToolsActivePort` from known Linux profiles under `~/.config` (Chrome, Chromium, Edge, Brave, BrowserOS, the OpenCode desktop app), preferring port 9222. |
| a port or `http://host:port` | Finds the profile that declares that port, or asks `http://host:port/json/version`. |

Several candidates are tried in order and the first that answers wins.

## Limits

- **One attachment per session.** A new attachment replaces the previous one, so apex and the desktop app never serve the same session at once. Asking again in an attached session does nothing. After being replaced, apex re-attaches after `reconnectSeconds` unless the mode is `in-app`.
- **Changing the destination drops every attachment.** The session that changed it re-attaches at once; the others must call `browser_target` again.
- **37 of the 45 browser operations work.** The other 8 return an `unsupported` error: `preview` (needs the desktop Review pane), `trace.analyze`, `cpu.analyze`, `heap.summary`, `heap.query`, `heap.object`, `heap.compare` (apex returns the capture file, not an analysis), and `lighthouse` (needs a Lighthouse runtime).
- **Results are capped** at 512,000 characters of JSON. A bigger one fails with a message saying what to reduce.
- **Chrome's two debugging modes.** The `--remote-debugging-port` flag is ignored on Chrome's default profile (since Chrome 136): use a separate `--user-data-dir`. The toggle at `chrome://inspect/#remote-debugging` answers 404 on `/json/version` by design and shows a consent prompt **per connection**, so apex opens one connection and keeps it open.
- **Never expose a CDP port.** It is an unauthenticated WebSocket: anyone who reaches it controls the browser. For a remote browser, put a tunnel or reverse proxy in front (`ssh -L`, Tailscale, cloudflared, nginx), use its `wss://` URL, and add `headers` for its auth:

  ```jsonc
  {
    "browser": {
      "cdpUrl": "wss://tunnel.example/devtools",
      "headers": { "Authorization": "Bearer ${CDP_TOKEN}" },
      "caFile": "/path/to/ca.pem"
    }
  }
  ```

- **The desktop app's own profile** can be used only with the app closed: while it runs it holds the directory's lock, and two processes on one profile corrupt its cookie database. Prefer a dedicated profile.
