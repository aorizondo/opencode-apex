/**
 * The keyboard shortcut of the voice call (core/call-shortcut.ts, core/call-shortcut-command.ts, 2.4.32): what the launcher and the
 * .desktop file contain, install and remove on a temporary HOME (no D-Bus: a fake runner records the calls), the confirmation,
 * a clash, the manual desktops, and the launcher run for real with sh.
 * Run: bun test/call-shortcut.test.ts
 */
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyPlan, clashOf, describePlan, desktopFile, desktopPath, launcherPath, launcherScript, normalizeKeys, planInstall, qtKey, removeAll, statusLines, type Sys } from "../core/call-shortcut"
import { runShortcutCommand } from "../core/call-shortcut-command"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

const base = process.env.APEX_TEST_TMP ?? tmpdir()
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, "apex-shortcut-"))
const BIN = "/opt/apex/bin/apex-call.mjs"

function machine(name: string, env: Record<string, string> = {}, platform: NodeJS.Platform = "linux", clash?: string) {
  const home = join(root, name)
  mkdirSync(home, { recursive: true })
  const calls: string[] = []
  const sys: Sys = {
    home,
    platform,
    env: { XDG_DATA_HOME: join(home, ".local", "share"), XDG_CURRENT_DESKTOP: "KDE", KDE_SESSION_VERSION: "6", ...env },
    run(command, args) {
      calls.push(`${command} ${args.join(" ")}`)
      if (args.includes("org.kde.KGlobalAccel.isGlobalShortcutAvailable")) return { ok: true, out: clash ? "(false,)\n" : "(true,)\n" }
      if (args.includes("org.kde.KGlobalAccel.getGlobalShortcutsByKey")) return { ok: true, out: "([('Window Close', 'Close Window', 'kwin', 'KWin', 'default', 'Default Context', [1], [1])],)\n" }
      return { ok: true, out: "" }
    },
  }
  return { sys, calls, home }
}

console.log("keys")
{
  check("Meta+Shift+L is Qt's code (Meta 0x10000000 | Shift 0x02000000 | 'L')", qtKey("Meta+Shift+L") === (0x10000000 | 0x02000000 | 0x4c))
  check("F keys and digits", qtKey("Ctrl+Alt+F5") === (0x04000000 | 0x08000000 | 0x01000034) && qtKey("Meta+7") === (0x10000000 | 0x37))
  check("a bare key or an unknown one is refused", qtKey("L") === null && qtKey("Meta+Nope") === null && qtKey("Hyper+L") === null)
  check("normalised: order, case, Super is Meta", normalizeKeys("shift+super+l") === "Meta+Shift+L" && normalizeKeys("ctrl+alt+f5") === "Ctrl+Alt+F5")
}

console.log("file contents")
{
  const sh = launcherScript("")
  check("the launcher is an sh script with the marker, node then bun, and --which", sh.startsWith("#!/bin/sh\n") && sh.includes("apex-call shortcut (opencode-apex 2.4.32)") && sh.includes('exec node "$bin"') && sh.includes('exec bun "$bin"') && sh.includes("--which"))
  check("it looks in OpenCode's npm cache for the newest apex", sh.includes("opencode/npm") && sh.includes("opencode-apex@*/*/node_modules/opencode-apex/bin/apex-call.mjs") && sh.includes("sort -V"))
  check("a local folder is quoted in", launcherScript("/home/me/it's here/apex-call.mjs").includes(`LOCAL='/home/me/it'\\''s here/apex-call.mjs'`))
  const d = desktopFile("/home/me/.local/bin/apex-call-launcher", "Meta+Shift+L")
  check("the .desktop has Exec, the default key, command-shortcut flag, no menu entry", d.includes("Exec=/home/me/.local/bin/apex-call-launcher\n") && d.includes("X-KDE-Shortcuts=Meta+Shift+L\n") && d.includes("X-KDE-GlobalAccel-CommandShortcut=true") && d.includes("NoDisplay=true") && d.includes("Type=Application"))
  check("a path with a space is quoted in Exec", desktopFile("/home/a b/x", "Meta+Shift+L").includes('Exec="/home/a b/x"'))
}

console.log("install and remove on a temporary HOME (KDE Plasma 6)")
{
  const m = machine("kde")
  const plan = planInstall(m.sys, "meta+shift+l", BIN)
  if (typeof plan === "string") throw new Error(plan)
  check("the plan names both files and the D-Bus calls", plan.desktop === "kde6" && plan.files.length === 2 && plan.files[0]!.path === join(m.home, ".local/bin/apex-call-launcher") && plan.files[1]!.path === join(m.home, ".local/share/applications/apex-call.desktop") && describePlan(plan).includes("doRegister") && describePlan(plan).includes("Meta+Shift+L"), describePlan(plan))
  check("nothing is written by planning", !existsSync(launcherPath(m.sys)) && !existsSync(desktopPath(m.sys)))
  check("planning only reads D-Bus (isGlobalShortcutAvailable), it changes nothing", m.calls.length === 1 && m.calls[0]!.includes("isGlobalShortcutAvailable"), m.calls)
  m.calls.length = 0
  const done = applyPlan(m.sys, plan)
  check("both files are written, the launcher executable", existsSync(desktopPath(m.sys)) && (statSync(launcherPath(m.sys)).mode & 0o111) !== 0 && readFileSync(launcherPath(m.sys), "utf8").includes("LOCAL='/opt/apex/bin/apex-call.mjs'"), done)
  check("the key is registered through kglobalaccel's doRegister then setShortcut, and the cache refreshed", m.calls.some((c) => c.startsWith("kbuildsycoca6")) && m.calls.some((c) => c.includes("KGlobalAccel.doRegister") && c.includes("apex-call.desktop")) && m.calls.some((c) => c.includes("KGlobalAccel.setShortcut") && c.includes(String(qtKey("Meta+Shift+L")))), m.calls)
  check("nothing else under the home was touched (no kglobalshortcutsrc, no config dir)", !existsSync(join(m.home, ".config")))
  const status = statusLines(m.sys).join("\n")
  check("status shows the launcher, the desktop file and the key", status.includes("launcher:") && status.includes("keys Meta+Shift+L") && status.includes("free or ours"), status)
  m.calls.length = 0
  const gone = removeAll(m.sys)
  check("remove deletes both files and unregisters the key", !existsSync(launcherPath(m.sys)) && !existsSync(desktopPath(m.sys)) && m.calls.some((c) => c.includes("KGlobalAccel.unregister") && c.includes("apex-call.desktop")) && gone.length >= 3, { gone, calls: m.calls })
  check("remove twice says there is nothing", removeAll(machine("none", { XDG_CURRENT_DESKTOP: "GNOME" }).sys).join() === "nothing to remove")
  // A file at that path that apex did not write stays.
  const f = machine("foreign")
  mkdirSync(join(f.home, ".local/bin"), { recursive: true })
  writeFileSync(launcherPath(f.sys), "#!/bin/sh\necho mine\n")
  const kept = removeAll(f.sys)
  check("a file apex did not write is kept", existsSync(launcherPath(f.sys)) && kept.some((l) => l.startsWith("kept ")), kept)
}

console.log("the command: confirmation, clash, other desktops")
{
  const m = machine("cmd")
  const shown: string[] = []
  let asked = 0
  const deps = (yes: boolean) => ({ sys: m.sys, bin: BIN, show: async (t: string) => void shown.push(t), confirm: async () => (asked++, yes) })
  const no = await runShortcutCommand(deps(false), "install")
  check("not confirmed: nothing is written, the plan was shown first", no.includes("nothing written") && !existsSync(launcherPath(m.sys)) && shown.length === 1 && shown[0]!.includes("Files written") && shown[0]!.includes("apex-call-launcher"), { no, shown })
  const yes = await runShortcutCommand(deps(true), "install Ctrl+Alt+K")
  check("confirmed, with other keys: written", yes.includes("wrote ") && readFileSync(desktopPath(m.sys), "utf8").includes("X-KDE-Shortcuts=Ctrl+Alt+K") && asked === 2, yes)
  check("the default keys are Meta+Shift+L", (await runShortcutCommand(deps(true), "install")).includes("Meta+Shift+L") && readFileSync(desktopPath(m.sys), "utf8").includes("X-KDE-Shortcuts=Meta+Shift+L"))
  check("bad keys: explained, nothing asked", (await runShortcutCommand(deps(true), "install banana")).includes("not a key combination") && asked === 3)
  const removed = await runShortcutCommand(deps(true), "remove")
  check("remove through the command", removed.includes("removed ") && !existsSync(desktopPath(m.sys)))
  check("no or unknown verb: the usage", (await runShortcutCommand(deps(true), "")).includes("usage:") && (await runShortcutCommand(deps(true), "remove now")).includes("usage:"))
  const taken = machine("taken", {}, "linux", "yes")
  const clash = await runShortcutCommand({ sys: taken.sys, bin: BIN, confirm: async () => true }, "install")
  check("a key that is already used: refused, names who has it, nothing written", clash.includes("already used by Close Window") && !existsSync(launcherPath(taken.sys)), clash)
  check("clashOf alone", clashOf(taken.sys, "Meta+Shift+L") === "Close Window (KWin)" && clashOf(machine("free").sys, "Meta+Shift+L") === null)
  const gnome = machine("gnome", { XDG_CURRENT_DESKTOP: "GNOME", KDE_SESSION_VERSION: "" })
  const g = await runShortcutCommand({ sys: gnome.sys, bin: BIN, confirm: async () => true }, "install")
  check("GNOME: launcher only, no .desktop, no D-Bus change, the exact manual steps", existsSync(launcherPath(gnome.sys)) && !existsSync(desktopPath(gnome.sys)) && g.includes("Custom Shortcuts") && g.includes(launcherPath(gnome.sys)) && gnome.calls.length === 0, { g, calls: gnome.calls })
  const mac = machine("mac", {}, "darwin")
  const a = await runShortcutCommand({ sys: mac.sys, bin: BIN, confirm: async () => true }, "install")
  check("macOS: nothing written, the steps with the real command", a.includes("Run Shell Script") && a.includes(`node ${BIN}`) && !existsSync(join(mac.home, ".local")), a)
  const win = machine("win", {}, "win32")
  const w = await runShortcutCommand({ sys: win.sys, bin: "C:\\apex\\bin\\apex-call.mjs", confirm: async () => true }, "install")
  check("Windows: nothing written, the steps", w.includes("Shortcut key") && w.includes("Ctrl+Alt+L") && !existsSync(join(win.home, ".local")), w)
  const p5 = machine("plasma5", { KDE_SESSION_VERSION: "5" })
  check("Plasma 5 is not driven: manual", (await runShortcutCommand({ sys: p5.sys, bin: BIN, confirm: async () => true }, "install")).includes("Custom Shortcuts") && p5.calls.length === 0)
}

console.log("the launcher, run for real")
{
  const h = join(root, "run")
  const cache = join(h, ".cache", "opencode", "npm")
  const put = (version: string, stamp: string) => {
    const dir = join(cache, `opencode-apex@${version}`, stamp, "node_modules", "opencode-apex", "bin")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "apex-call.mjs"), `console.log("v${version}", process.argv.slice(2).join(","))\n`)
    return join(dir, "apex-call.mjs")
  }
  put("2.4.9", "1"); const newest = put("2.4.32", "2"); put("2.4.10", "3")
  const sh = join(h, "launcher")
  mkdirSync(h, { recursive: true })
  // CI has node outside /usr/bin: a folder with only that one link stands for "node is on PATH".
  const jsDir = join(h, "js")
  mkdirSync(jsDir, { recursive: true })
  symlinkSync(Bun.which("node") ?? process.execPath, join(jsDir, "node"))
  const write = (local: string) => (writeFileSync(sh, launcherScript(local)), chmodSync(sh, 0o755))
  const go = (args: string[], env: Record<string, string> = {}) => spawnSync("sh", [sh, ...args], { encoding: "utf8", env: { PATH: `${jsDir}:/usr/bin:/bin`, HOME: h, ...env } })
  write("")
  check("with nothing else it picks the newest apex in the cache by version, not by name", go(["--which"]).stdout.trim() === newest, go(["--which"]))
  const run = go(["--lang", "es"])
  check("and runs it with node, passing the arguments through", run.status === 0 && run.stdout.trim() === "v2.4.32 --lang,es", run)
  // Only the few programs the script needs, and no node on PATH: like a desktop shortcut on a machine with nvm.
  const bare = join(h, "bare")
  const nvm = join(h, ".nvm", "versions", "node", "v24.1.0", "bin")
  mkdirSync(bare); mkdirSync(nvm, { recursive: true })
  for (const name of ["ls", "sort", "tail"]) symlinkSync(Bun.which(name)!, join(bare, name))
  symlinkSync(Bun.which("node") ?? process.execPath, join(nvm, "node"))
  const viaNvm = spawnSync("/bin/sh", [sh, "x"], { encoding: "utf8", env: { PATH: bare, HOME: h } })
  check("node only in nvm, not on PATH: found", viaNvm.stdout.trim() === "v2.4.32 x", viaNvm)
  const local = join(h, "mine.mjs")
  writeFileSync(local, 'console.log("local")\n')
  write(local)
  check("a local folder install wins over the cache", go([]).stdout.trim() === "local")
  check("APEX_CALL_BIN wins over everything", go([], { APEX_CALL_BIN: newest }).stdout.startsWith("v2.4.32"))
  write(join(h, "gone.mjs"))
  check("a local path that is gone falls back to the cache", go(["--which"]).stdout.trim() === newest)
  rmSync(cache, { recursive: true })
  const none = go([], { PATH: "/usr/bin:/bin" })
  check("no apex anywhere: exit 1 and a readable message", none.status === 1 && none.stderr.includes("apex 2.4.32 or later was not found"), none)
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
