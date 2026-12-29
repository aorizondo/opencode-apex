/**
 * The window half as a REMOTE plugin (OpenCode Web, or Desktop with a remote server): gui/server-events.ts, and a check of every file of
 * gui/ so that no part subscribes to other servers by itself. Until 2.4.44 five parts of the window did, and none of them loaded there.
 * Run: bun test/gui-server-events.test.ts
 */
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { onLocalEvents, onServerEvents } from "../gui/server-events"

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

/** The host's rule (OpenCode 2.6.7): a plugin loaded from this computer hears any server; a remote one only its own, or it throws. */
const host = (remote: boolean) => {
  const asked: (string | undefined)[] = []
  return {
    asked,
    OnEvent(prefix: string, options?: { server?: string }) {
      asked.push(options?.server)
      if (remote && options?.server !== undefined) throw new Error("Remote plugin cannot subscribe to events from another server")
      return { prefix, server: options?.server ?? "own" }
    },
  }
}

const here = host(false)
check("a plugin of this computer hears every server", onServerEvents(here, "rpc.x.").server === "*")
check("and the local one when it asks for it", onLocalEvents(here, "rpc.x.")?.server === "local")
const remote = host(true)
check("a remote plugin hears its own server instead of failing", onServerEvents(remote, "rpc.x.").server === "own")
check("it asks for all first, then names no server", JSON.stringify(remote.asked) === JSON.stringify(["*", null]))
check("events of the local server: nothing, and no error", onLocalEvents(remote, "rpc.x.") === undefined)

const gui = join(import.meta.dir, "..", "gui")
const direct = readdirSync(gui)
  .filter((file) => file.endsWith(".ts") && file !== "server-events.ts")
  .filter((file) => /\.OnEvent\(/.test(readFileSync(join(gui, file), "utf8")))
check("every part of the window subscribes through gui/server-events.ts", direct.length === 0, direct)

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
