#!/usr/bin/env node
// apex-call (2.4.32): starts or hangs up the voice call of the running OpenCode server (RPC `call.toggle` of apex-ui).
// Plain Node, no dependencies, no TypeScript: it must start in a few milliseconds from a desktop shortcut.
//
//   apex-call [--lang es]          toggle: no call → start one for the last active session; a call → hang it up
//
// It finds the server like core/server-endpoint.ts: the record `opencode serve --service` keeps in
// `<state>/opencode/service*.json` ({ url, pid, password }). It never starts OpenCode and never prints the password.
// Silent on success. On error: a desktop notification (notify-send / osascript / PowerShell) and a line on stderr.
// Exit codes: 0 done (or ignored press while a call is starting) · 1 the call could not start/stop (reason shown)
// · 2 no OpenCode server reachable · 3 apex did not understand call.toggle · 64 bad arguments.

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import http from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const TIMEOUT_MS = 40_000

/** Service records of this machine whose process is alive, newest first. */
export function serverRecords(env = process.env, home = homedir()) {
  const state = join(env.XDG_STATE_HOME || join(home, ".local", "state"), "opencode")
  let names = []
  try {
    names = readdirSync(state).filter((name) => /^service(-[\w.-]+)?\.json$/.test(name))
  } catch {
    return []
  }
  const found = []
  for (const name of names) {
    try {
      const file = join(state, name)
      const record = JSON.parse(readFileSync(file, "utf8"))
      if (typeof record.url !== "string" || typeof record.password !== "string" || record.password === "") continue
      if (typeof record.pid === "number") {
        try {
          process.kill(record.pid, 0)
        } catch (error) {
          if (error.code !== "EPERM") continue
        }
      }
      found.push({ url: record.url, password: record.password, at: statSync(file).mtimeMs })
    } catch {
      // unreadable or half written: not ours
    }
  }
  return found.sort((a, b) => b.at - a.at)
}

/** POST of the RPC. Resolves `{ status, body }`, or null when nothing answers. The password only goes in the header. */
async function post(record, directory, body) {
  // https only when the record says so, and child_process only on an error: both cost start time.
  const client = record.url.startsWith("https:") ? (await import("node:https")).default : http
  return new Promise((done) => {
    let url
    try {
      url = new URL(`${record.url.replace(/\/+$/, "")}/api/rpc/apex-ui/call.toggle?location%5Bdirectory%5D=${encodeURIComponent(directory)}`)
    } catch {
      return done(null)
    }
    const request = client.request(
      url,
      { method: "POST", timeout: TIMEOUT_MS, headers: { authorization: `Basic ${Buffer.from(`opencode:${record.password}`).toString("base64")}`, "content-type": "application/json" } },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let parsed = text
          try {
            parsed = JSON.parse(text)
          } catch {
            // not JSON: kept as text
          }
          done({ status: res.statusCode ?? 0, body: parsed })
        })
      },
    )
    request.on("timeout", () => request.destroy())
    request.on("error", () => done(null))
    request.end(JSON.stringify({ input: body }))
  })
}

/** The reply of the method, whichever way the server wraps it. */
const outputOf = (body) => (body && typeof body === "object" ? ("output" in body ? body.output : body.data && typeof body.data === "object" && "output" in body.data ? body.data.output : body) : undefined)

/** A desktop notification, best effort and fire and forget. */
export async function notify(message, env = process.env, platform = process.platform) {
  const title = "apex call"
  const { spawn } = await import("node:child_process")
  const quiet = (command, args) => {
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: true })
      child.on("error", () => {})
      child.unref()
      return true
    } catch {
      return false
    }
  }
  if (platform === "darwin") return quiet("osascript", ["-e", "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run", message, title])
  if (platform === "win32") {
    const script = "param($t,$m);Add-Type -AssemblyName System.Windows.Forms;$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Warning;$n.Visible=$true;$n.ShowBalloonTip(8000,$t,$m,'Warning');Start-Sleep 9;$n.Dispose()"
    return quiet("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `& {${script}} '${title}' '${message.replace(/'/g, "''")}'`])
  }
  return quiet("notify-send", ["--app-name=apex", "--urgency=critical", "--expire-time=10000", title, message])
}

export async function main(argv = process.argv.slice(2), env = process.env, io = { err: (line) => process.stderr.write(`${line}\n`), notify }) {
  let lang = ""
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--lang" && argv[i + 1]) lang = argv[++i]
    else {
      io.err("usage: apex-call [--lang <code>]")
      return 64
    }
  }
  const fail = async (code, message) => {
    io.err(`apex-call: ${message}`)
    await io.notify(message, env)
    return code
  }
  const records = serverRecords(env)
  if (records.length === 0) return await fail(2, "OpenCode is not running (no server found). Start OpenCode first.")
  // The locale the window would send; the call's language follows it (`en` when unknown).
  const guess = (env.LC_ALL || env.LC_MESSAGES || env.LANG || "en").split(/[._]/)[0]
  const input = { lang: lang || (guess && guess !== "C" && guess !== "POSIX" ? guess : "en") }
  const directory = env.APEX_CALL_DIRECTORY || homedir()
  for (const record of records) {
    const reply = await post(record, directory, input)
    if (!reply) continue
    const out = outputOf(reply.body)
    if (reply.status >= 300 || !out || typeof out !== "object") return await fail(3, "apex did not answer call.toggle: update the apex plugin (2.4.32 or later) and check that it is loaded.")
    if (out.ok === true) return 0
    // A second press while the first one is still starting a call: nothing to say.
    if (out.code === "starting") return 0
    if (typeof out.error === "string") return await fail(1, out.error.slice(0, 300))
    return await fail(3, "apex did not answer call.toggle: update the apex plugin (2.4.32 or later) and check that it is loaded.")
  }
  return await fail(2, "OpenCode did not answer. Is it running?")
}

// Run directly or through a symlink (node_modules/.bin, ~/.local/bin), not when imported by a test.
let direct = false
try {
  direct = !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
} catch {
  // no such path: imported
}
if (direct) process.exitCode = await main()
