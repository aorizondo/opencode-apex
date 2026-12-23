/**
 * A test script without APEX_DAEMON_HOME never gets the user's real daemon directory (daemon/shared.ts).
 * Run: bun test/daemon-home-guard.test.ts
 */
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { daemonHome } from "../daemon/shared.js"

let failed = 0
const check = (name: string, ok: boolean) => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}`)
  if (!ok) failed++
}
const saved = process.env.APEX_DAEMON_HOME
delete process.env.APEX_DAEMON_HOME
const home = daemonHome()
const mine = home.startsWith(tmpdir()) && home.includes("apex-test-daemon-")
check("no APEX_DAEMON_HOME in a test script: a private temp dir, not the real one", mine)
check("stable inside the process", daemonHome() === home)
check("an explicit env is untouched (pure function)", daemonHome({ XDG_STATE_HOME: "/x" }, "/h") === "/x/opencode-apex" && daemonHome({ APEX_DAEMON_HOME: "/y" }) === "/y")
process.env.APEX_DAEMON_HOME = "/z"
check("APEX_DAEMON_HOME still wins", daemonHome() === "/z")
if (saved !== undefined) process.env.APEX_DAEMON_HOME = saved
else delete process.env.APEX_DAEMON_HOME
if (mine) rmSync(home, { recursive: true, force: true })
console.log(failed === 0 ? "\n4 ✓ · 0 ✗" : `\n${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
