/**
 * ensureDaemon and a daemon older than the plugin. A read (spawn false) keeps the running daemon and returns its client; a
 * start (spawn true) replaces it, as before. The door's status read never shuts a daemon down, and a daemon that does not
 * know the door's route answers "stopped". Fake daemons on loopback in a temp folder; the replacement started is a script
 * that exits at once. Never a real daemon. Run: bun test/daemon-client-version.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { daemonHeldByCall, ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { doorStatus } = await import(`${APEX}/core/machines-door-client.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

const root = mkdtempSync(join(tmpdir(), "apex-daemon-version-"))
// Every path of the daemon lives in the temp folder (APEX_DAEMON_HOME): no test-home guard folder, no real daemon folder.
process.env.APEX_DAEMON_HOME = root
const paths = Object.fromEntries(Object.keys(daemonPaths()).map((key) => [key, join(root, key)])) as ReturnType<typeof daemonPaths>
const exitScript = join(root, "exit.mjs")
writeFileSync(exitScript, "process.exit(0)\n")

/** A daemon of `version` on loopback, its info written where ensureDaemon reads it. Counts the shutdowns it gets. */
const fakeDaemon = (version: string, opts: { door?: boolean; call?: "running" | "waiting" | "ended" } = {}) => {
  const state = { shutdowns: 0, asked: [] as string[], call: opts.call }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/v1/health") return Response.json({ version, pid: process.pid })
      if (pathname === "/v1/shutdown") {
        state.shutdowns += 1
        setTimeout(() => server.stop(true), 20)
        return Response.json({ ok: true })
      }
      if (state.call && pathname.startsWith("/workbench/voice/call/")) {
        const action = pathname.split("/").pop()!
        state.asked.push(action)
        if (action === "vocab") return Response.json({ ok: state.call === "running" })
        return Response.json({ snapshot: { phase: state.call === "ended" ? "ended" : "connecting" }, delegations: [] })
      }
      if (pathname === "/v1/machines-door" && opts.door !== false) return Response.json({ state: "running", port: 1, route: null, restarts: 0, lastError: null })
      return Response.json({ error: "not found" }, { status: 404 })
    },
  })
  writeFileSync(paths.info, JSON.stringify({ pid: process.pid, port: server.port ?? 0, token: "t", version, startedAt: Date.now() }), { mode: 0o600 })
  return { server, state, close: () => server.stop(true) }
}
const alive = async (port: number) => (await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.ok, () => false))

console.log("1. an older daemon and a read (spawn false)")
{
  const older = fakeDaemon("0.7.0")
  const client = await ensureDaemon({ version: "0.8.0", spawn: false, paths })
  check("the older daemon is kept: a client for it comes back", client !== null && client.info.port === older.server.port, client?.info)
  check("no shutdown was sent to it", older.state.shutdowns === 0, older.state)
  check("it still answers", await alive(older.server.port as number))
  older.close()
}

console.log("2. an older daemon and a start (spawn true): replaced as before")
{
  const older = fakeDaemon("0.7.0")
  const error = await ensureDaemon({ version: "0.8.0", spawn: true, paths, script: exitScript, startTimeoutMs: 1000 }).catch((cause: unknown) => cause)
  check("the older daemon got its shutdown", older.state.shutdowns === 1, older.state)
  check("the replacement did not come up (its script exits), so the start reports it", error instanceof Error && /did not start/.test(error.message), error)
  older.close()
}

console.log("2b. an older daemon that holds a voice call, maybe of another OpenCode")
for (const call of ["running", "waiting"] as const) {
  const older = fakeDaemon("0.7.0", { call })
  const client = await ensureDaemon({ version: "0.8.0", spawn: true, paths, script: exitScript, startTimeoutMs: 1000 })
  check(`a call ${call}: it is not cut, the older daemon serves`, older.state.shutdowns === 0 && client?.info.port === older.server.port, older.state)
  check("it says it is held", await daemonHeldByCall("0.8.0", paths))
  check("the requests of a running call are not taken from the window that follows it", call !== "running" || !older.state.asked.includes("state"), older.state.asked)
  older.state.call = "ended"
  check("hung up: no longer", !(await daemonHeldByCall("0.8.0", paths)))
  await ensureDaemon({ version: "0.8.0", spawn: true, paths, script: exitScript, startTimeoutMs: 1000 }).catch(() => undefined)
  check("and it is replaced", older.state.shutdowns === 1, older.state)
  older.close()
}

console.log("3. a running daemon of the same version: a read keeps it, no shutdown")
{
  const same = fakeDaemon("0.8.0")
  const client = await ensureDaemon({ version: "0.8.0", spawn: false, paths })
  check("the same version is returned", client?.info.port === same.server.port && same.state.shutdowns === 0)
  same.close()
}

console.log("4. the door's status read: never a shutdown, and an older daemon without the route answers stopped")
{
  const older = fakeDaemon("0.7.0", { door: false })
  const view = await doorStatus({ version: "0.8.0", paths, credentials: null })
  check("an older daemon without /v1/machines-door: state stopped, no error line", view.state === "stopped" && view.lastError === null, view)
  check("the status read sent no shutdown", older.state.shutdowns === 0, older.state)
  older.close()
}
{
  const older = fakeDaemon("0.7.0")
  const view = await doorStatus({ version: "0.8.0", paths, credentials: null })
  check("an older daemon with the route: its door state comes back, no shutdown", view.state === "running" && older.state.shutdowns === 0, view)
  older.close()
}
{
  rmSync(paths.info, { force: true })
  const view = await doorStatus({ version: "0.8.0", paths, credentials: null })
  check("no daemon: daemon-down, nothing started", view.state === "daemon-down", view)
}

rmSync(root, { recursive: true, force: true })
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
