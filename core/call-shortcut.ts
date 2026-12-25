/**
 * Global keyboard shortcut for the voice call (2.4.32; docs/WORKBENCH.md#voice-call). OpenCode has no global shortcuts for plugins
 * (checked in opencode v2.6.6: nothing for them in packages/plugin, desktop or desktop-electron), and apex never listens to the
 * keyboard: the desktop does. This writes what the desktop needs and nothing else:
 *
 *   Linux      ~/.local/bin/apex-call-launcher        a small sh script: finds the current apex when it runs, then `node …/apex-call.mjs`
 *   Linux KDE  <XDG data>/applications/apex-call.desktop   `X-KDE-Shortcuts`, `X-KDE-GlobalAccel-CommandShortcut` (what "Add Command" writes)
 *              and, on Plasma 6, kglobalaccel's D-Bus methods `doRegister` and `setShortcut` (the ones KGlobalAccel itself calls)
 *   other      no desktop file: the manual steps are printed (GNOME, Plasma 5, macOS, Windows)
 *
 * Everything written carries a marker line; `remove` deletes only files that have it and unregisters the key. Pure functions plus
 * thin file calls, with the machine behind `Sys` so tests run on a temporary HOME and never touch D-Bus. Test: test/call-shortcut.test.ts.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const DEFAULT_KEYS = "Meta+Shift+L"
export const LAUNCHER_NAME = "apex-call-launcher"
export const DESKTOP_ID = "apex-call.desktop"
const MARKER = "apex-call shortcut (opencode-apex 2.4.32)"
const KGA = ["--session", "--dest", "org.kde.kglobalaccel", "--object-path", "/kglobalaccel"]

export interface Sys {
  readonly home: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  /** Runs a program. Never throws. */
  readonly run: (command: string, args: readonly string[]) => { ok: boolean; out: string }
}

export type Desktop = "kde6" | "linux" | "mac" | "win"

export function desktopOf(sys: Sys): Desktop {
  if (sys.platform === "darwin") return "mac"
  if (sys.platform === "win32") return "win"
  const kde = (sys.env.XDG_CURRENT_DESKTOP ?? "").split(":").includes("KDE")
  return kde && sys.env.KDE_SESSION_VERSION === "6" ? "kde6" : "linux"
}

export const launcherPath = (sys: Sys): string => join(sys.home, ".local", "bin", LAUNCHER_NAME)
export const desktopPath = (sys: Sys): string => join(sys.env.XDG_DATA_HOME || join(sys.home, ".local", "share"), "applications", DESKTOP_ID)

const sq = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

/** The launcher. `local`: the bin of an apex that lives in a folder (not in OpenCode's cache, whose path changes with each version). */
export function launcherScript(local: string): string {
  return `#!/bin/sh
# ${MARKER}. Written by /apex-call-shortcut install; /apex-call-shortcut remove deletes it.
# Stable path; it finds the current apex each time it runs, so updating the plugin needs no reinstall.
LOCAL=${sq(local)}
find_apex() {
  if [ -n "\${APEX_CALL_BIN:-}" ] && [ -f "$APEX_CALL_BIN" ]; then printf '%s\\n' "$APEX_CALL_BIN"; return 0; fi
  if [ -n "$LOCAL" ] && [ -f "$LOCAL" ]; then printf '%s\\n' "$LOCAL"; return 0; fi
  found=$(command -v apex-call 2>/dev/null) && [ -n "$found" ] && { printf '%s\\n' "$found"; return 0; }
  cache="\${XDG_CACHE_HOME:-$HOME/.cache}/opencode/npm"
  found=$(ls -d "$cache"/opencode-apex@*/*/node_modules/opencode-apex/bin/apex-call.mjs 2>/dev/null | sort -V | tail -n 1)
  [ -n "$found" ] && { printf '%s\\n' "$found"; return 0; }
  return 1
}
fail() {
  echo "apex-call: $1" >&2
  command -v notify-send >/dev/null 2>&1 && notify-send --app-name=apex --urgency=critical "apex call" "$1"
  exit 1
}
bin=$(find_apex) || fail "apex 2.4.32 or later was not found. Start OpenCode once with the apex plugin loaded."
if [ "\${1:-}" = "--which" ]; then printf '%s\\n' "$bin"; exit 0; fi
if command -v node >/dev/null 2>&1; then exec node "$bin" "$@"; fi
if command -v bun >/dev/null 2>&1; then exec bun "$bin" "$@"; fi
# A desktop shortcut does not read the shell's profile, so version managers and Homebrew are not on its PATH.
for js in "$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1)" "$HOME/.volta/bin/node" "$HOME/.local/share/mise/shims/node" \\
  "$HOME/.asdf/shims/node" /usr/local/bin/node /opt/homebrew/bin/node /home/linuxbrew/.linuxbrew/bin/node "$HOME/.bun/bin/bun"; do
  if [ -x "$js" ]; then exec "$js" "$bin" "$@"; fi
done
fail "neither node nor bun is installed."
`
}

/** The .desktop file KDE reads (`X-KDE-Shortcuts` is the default key; the key is registered right away through D-Bus too). */
export function desktopFile(launcher: string, keys: string): string {
  const exec = /[\s"'\\$`]/.test(launcher) ? `"${launcher.replace(/(["`$\\])/g, "\\$1")}"` : launcher
  return `[Desktop Entry]
Type=Application
Name=apex call
Comment=Start or hang up the apex voice call
Exec=${exec}
Icon=call-start
Terminal=false
NoDisplay=true
Categories=Utility;
X-Apex-Call=${MARKER}
X-KDE-Shortcuts=${keys}
X-KDE-GlobalAccel-CommandShortcut=true
`
}

/** `Meta+Shift+L` as Qt's key code (what kglobalaccel takes), or null for a key this does not know. */
export function qtKey(keys: string): number | null {
  const parts = keys.split("+").map((p) => p.trim())
  const key = parts.pop() ?? ""
  const mods: Record<string, number> = { meta: 0x10000000, super: 0x10000000, win: 0x10000000, shift: 0x02000000, ctrl: 0x04000000, control: 0x04000000, alt: 0x08000000 }
  let code = 0
  for (const part of parts) {
    const bit = mods[part.toLowerCase()]
    if (bit === undefined) return null
    code |= bit
  }
  if (code === 0) return null
  if (/^[a-z]$/i.test(key)) return code | key.toUpperCase().charCodeAt(0)
  if (/^[0-9]$/.test(key)) return code | key.charCodeAt(0)
  const f = /^f([1-9]|1[0-2])$/i.exec(key)
  return f ? code | (0x01000030 + Number(f[1]) - 1) : null
}

/** `meta+shift+l` → `Meta+Shift+L`; null when it is not a combination with a modifier and a known key. */
export function normalizeKeys(text: string): string | null {
  if (qtKey(text) === null) return null
  const parts = text.split("+").map((p) => p.trim())
  const key = parts.pop()!
  const word: Record<string, string> = { meta: "Meta", super: "Meta", win: "Meta", shift: "Shift", ctrl: "Ctrl", control: "Ctrl", alt: "Alt" }
  const mods = ["Meta", "Ctrl", "Alt", "Shift"].filter((m) => parts.some((p) => word[p.toLowerCase()] === m))
  return [...mods, key.toUpperCase()].join("+")
}

const actionId = (): string => `['${DESKTOP_ID}','_launch','apex call','Start or hang up the apex voice call']`
const gdbus = (sys: Sys, method: string, ...args: string[]) => sys.run("gdbus", ["call", ...KGA, "--method", `org.kde.KGlobalAccel.${method}`, ...args])

/** Who has the key already (read only: `isGlobalShortcutAvailable`, `getGlobalShortcutsByKey`). Null: free, or it cannot be asked. */
export function clashOf(sys: Sys, keys: string): string | null {
  const code = qtKey(keys)
  if (code === null) return null
  const free = gdbus(sys, "isGlobalShortcutAvailable", String(code), DESKTOP_ID)
  if (!free.ok || /true/.test(free.out)) return null
  const who = gdbus(sys, "getGlobalShortcutsByKey", String(code))
  const names = [...who.out.matchAll(/'([^']*)'/g)].map((m) => m[1]!)
  // KGlobalShortcutInfo as (ssssssaiai): action id, action name, component id, component name, context…
  return names.length >= 4 ? `${names[1]} (${names[3]})` : "another global shortcut"
}

export interface ShortcutPlan {
  readonly desktop: Desktop
  readonly keys: string
  /** What will be written. */
  readonly files: ReadonlyArray<{ path: string; content: string; mode: number }>
  /** D-Bus calls and programs that will run, as the person reads them. */
  readonly calls: readonly string[]
  /** What the person must do by hand (nothing is written for these desktops except the launcher). */
  readonly manual: readonly string[]
  readonly clash: string | null
}

/** Manual steps for the desktops this does not drive. `command`: what to run. */
function manualSteps(desktop: Desktop, command: string, keys: string): string[] {
  if (desktop === "mac") return [`Shortcuts app → New Shortcut → "Run Shell Script": \`${command}\` → Details → Add Keyboard Shortcut → ${keys} (macOS has no way to set it from a file).`, "If the apex plugin lives in OpenCode's cache the folder name changes with each version: use `apex-call` from a global npm install, or update the path."]
  if (desktop === "win") return [`Right-click the desktop → New → Shortcut → target: \`${command}\` → name it "apex call".`, `Right-click it → Properties → Shortcut key → press Ctrl+Alt+${keys.split("+").pop()} (Windows only takes Ctrl+Alt+<key> there; Win+<key> cannot be set).`]
  return [`GNOME: Settings → Keyboard → View and Customize Shortcuts → Custom Shortcuts → "+" → Name "apex call", Command \`${command}\`, press ${keys}.`, "Other desktops: bind that command to a key in their keyboard settings."]
}

export function planInstall(sys: Sys, keysText: string, bin: string): ShortcutPlan | string {
  const keys = normalizeKeys(keysText)
  if (keys === null) return `"${keysText}" is not a key combination I know: use modifiers (Meta, Ctrl, Alt, Shift) and a letter, digit or F1-F12, e.g. ${DEFAULT_KEYS}.`
  const desktop = desktopOf(sys)
  // A path inside OpenCode's npm cache changes with each version: the launcher looks there by itself.
  const local = /[\\/]opencode[\\/]npm[\\/]/.test(bin) ? "" : bin
  if (desktop === "mac" || desktop === "win") return { desktop, keys, files: [], calls: [], manual: manualSteps(desktop, `node ${bin}`, keys), clash: null }
  const launcher = launcherPath(sys)
  const files = [{ path: launcher, content: launcherScript(local), mode: 0o755 }]
  if (desktop === "linux") return { desktop, keys, files, calls: [], manual: manualSteps(desktop, launcher, keys), clash: null }
  const code = qtKey(keys)!
  return {
    desktop,
    keys,
    files: [...files, { path: desktopPath(sys), content: desktopFile(launcher, keys), mode: 0o644 }],
    calls: ["kbuildsycoca6 (refresh the applications cache)", `kglobalaccel D-Bus: doRegister ${DESKTOP_ID}/_launch, then setShortcut → ${keys} (Qt key code ${code})`],
    manual: [],
    clash: clashOf(sys, keys),
  }
}

/** What the person reads before confirming. */
export function describePlan(plan: ShortcutPlan): string {
  const out = [`Shortcut ${plan.keys} → start the voice call for your last active session, or hang it up if one is running.`]
  if (plan.files.length === 0) out.push("Nothing is written on this system.")
  else out.push("Files written:", ...plan.files.map((f) => `  ${f.path} (${f.mode === 0o755 ? "executable" : "text"})`))
  if (plan.calls.length > 0) out.push("Then runs:", ...plan.calls.map((c) => `  ${c}`))
  if (plan.clash) out.push(`⚠ ${plan.keys} is already used by ${plan.clash}: choose other keys (/apex-call-shortcut install <keys>).`)
  if (plan.manual.length > 0) out.push("By hand:", ...plan.manual.map((m) => `  ${m}`))
  out.push("apex never listens to the keyboard: the desktop does. `/apex-call-shortcut remove` undoes all of it.")
  return out.join("\n")
}

export function applyPlan(sys: Sys, plan: ShortcutPlan): string[] {
  const out: string[] = []
  for (const file of plan.files) {
    mkdirSync(dirname(file.path), { recursive: true })
    writeFileSync(file.path, file.content, { mode: file.mode })
    chmodSync(file.path, file.mode)
    out.push(`wrote ${file.path}`)
  }
  if (plan.desktop === "kde6") {
    sys.run("kbuildsycoca6", [])
    const code = qtKey(plan.keys)!
    const reg = gdbus(sys, "doRegister", actionId())
    const set = reg.ok ? gdbus(sys, "setShortcut", actionId(), `[${code}]`, "2") : reg
    out.push(set.ok ? `registered ${plan.keys} with kglobalaccel` : `could not register the key with kglobalaccel (${set.out.trim().slice(0, 120) || "no answer"}): open System Settings → Keyboard → Shortcuts, "Add New → Command…", pick ${launcherPath(sys)} and press ${plan.keys}`)
  } else if (plan.manual.length > 0) out.push("now bind the launcher by hand:", ...plan.manual)
  return out
}

/** Marker check: only files this wrote are ever deleted. */
const ours = (path: string): boolean => {
  try {
    return readFileSync(path, "utf8").includes(MARKER)
  } catch {
    return false
  }
}

export function removeAll(sys: Sys): string[] {
  const out: string[] = []
  if (desktopOf(sys) === "kde6") {
    const done = gdbus(sys, "unregister", DESKTOP_ID, "_launch")
    if (done.ok) out.push("unregistered the key from kglobalaccel")
  }
  for (const path of [desktopPath(sys), launcherPath(sys)]) {
    if (!existsSync(path)) continue
    if (!ours(path)) out.push(`kept ${path} (not written by apex)`)
    else {
      rmSync(path)
      out.push(`removed ${path}`)
    }
  }
  if (desktopOf(sys) === "kde6") sys.run("kbuildsycoca6", [])
  return out.length > 0 ? out : ["nothing to remove"]
}

export function statusLines(sys: Sys): string[] {
  const out: string[] = []
  const launcher = launcherPath(sys)
  const desktop = desktopPath(sys)
  out.push(`desktop: ${desktopOf(sys)}`)
  out.push(existsSync(launcher) ? `launcher: ${launcher}${ours(launcher) ? "" : " (NOT written by apex)"}` : "launcher: not installed")
  if (existsSync(launcher) && ours(launcher)) {
    const which = sys.run(launcher, ["--which"])
    out.push(which.ok ? `  apex-call it runs now: ${which.out.trim()}` : "  ⚠ it finds no apex-call (start OpenCode once with apex loaded)")
  }
  if (desktopOf(sys) === "kde6") {
    const text = existsSync(desktop) ? readFileSync(desktop, "utf8") : ""
    const keys = /^X-KDE-Shortcuts=(.*)$/m.exec(text)?.[1]
    out.push(keys ? `desktop file: ${desktop} · keys ${keys}` : "desktop file: not installed")
    if (keys) {
      const clash = clashOf(sys, keys)
      out.push(clash ? `⚠ ${keys} is taken by ${clash}` : `${keys} is free or ours`)
    }
  }
  return out
}
