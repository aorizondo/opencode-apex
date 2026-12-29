/**
 * The recorder and the player of a call end with the program that started them (daemon/call.ts, startProgram and endProgram). The fakes are
 * the worst case: a shell loop that never ends by itself and does not stop when its pipe is closed, so only a kill ends it. Their pids go to
 * files. The parent of a call runs in a process of its own, so a SIGKILL of it is a real crash (the daemon, or the call helper, killed in the
 * middle of a call). Nothing real is opened: no microphone, no sound server, no real parecord, pacat or pactl (the echo cancellation is faked).
 * Run: bun test/call-child-lifetime.test.ts
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createCallManager, pulseAudio } from "../daemon/call"
import { endLeftover, isAlive as alive, processesWith } from "./helpers/leftover"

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
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await wait(25)
  }
  return cond()
}

const root = mkdtempSync(join(tmpdir(), "apex-life-"))
const bin = join(root, "bin")
mkdirSync(bin)
const script = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}
// Writes to its stdout and never ends by itself: a closed pipe does not stop it, only a kill does.
script("parecord", `echo $$ >> "${root}/parecord.pids"\nwhile :; do head -c 1920 /dev/zero; sleep 0.04; done`)
script("pacat", `echo $$ >> "${root}/pacat.pids"\nwhile :; do sleep 0.05; done`)
script("pactl", "exit 1")
process.env.PATH = `${bin}:${process.env.PATH}`

const pidsOf = (name: string): number[] => (existsSync(join(root, `${name}.pids`)) ? readFileSync(join(root, `${name}.pids`), "utf8").split("\n").map(Number).filter((n) => n > 0) : [])
// The parent of a call, in a process of its own: a microphone, and a voice when asked.
const parentFile = join(root, "parent.ts")
writeFileSync(
  parentFile,
  `import { pulseAudio } from ${JSON.stringify(fileURLToPath(new URL("../daemon/call.ts", import.meta.url)))}
const audio = pulseAudio(undefined, () => null, () => null)
audio.startCapture(() => {})
if (process.argv[2] === "play") audio.play(new Uint8Array(4800))
console.log("ready")
setInterval(() => {}, 1000)
`,
)

console.log("the daemon or the helper is killed (SIGKILL) in the middle of a call")
for (const mode of ["capture", "play"] as const) {
  const recBefore = pidsOf("parecord").length
  const playBefore = pidsOf("pacat").length
  const parent = spawn(process.execPath, [parentFile, mode], { stdio: ["ignore", "pipe", "pipe"] })
  let out = ""
  parent.stdout.on("data", (d) => (out += d))
  const started = await until(() => out.includes("ready") && pidsOf("parecord").length > recBefore && (mode === "capture" || pidsOf("pacat").length > playBefore))
  const recorders = pidsOf("parecord").slice(recBefore)
  const players = pidsOf("pacat").slice(playBefore)
  parent.kill("SIGKILL")
  const gone = await until(() => recorders.every((p) => !alive(p)) && players.every((p) => !alive(p)), 3000)
  check(`${mode}: it started, with its recorder${mode === "play" ? " and player" : ""}`, started && recorders.length > 0 && (mode === "capture" || players.length > 0), { out, recorders, players })
  check(`${mode}: the parent killed, the recorder${mode === "play" ? " and the player" : ""} end with it`, gone, { recorders: recorders.map((p) => [p, alive(p)]), players: players.map((p) => [p, alive(p)]) })
}

console.log("a call that is stopped in the normal way")
{
  const recBefore = pidsOf("parecord").length
  const playBefore = pidsOf("pacat").length
  const audio = pulseAudio(undefined, () => null, () => null)
  audio.startCapture(() => {})
  audio.play(new Uint8Array(4800))
  await until(() => pidsOf("parecord").length > recBefore && pidsOf("pacat").length > playBefore)
  const recorders = pidsOf("parecord").slice(recBefore)
  const players = pidsOf("pacat").slice(playBefore)
  audio.stop()
  check("stop ends the recorder and the player at once", (await until(() => recorders.every((p) => !alive(p)) && players.every((p) => !alive(p)), 1000)) && recorders.length > 0, { recorders, players })
  const again = pulseAudio(undefined, () => null, () => null)
  const before = pidsOf("parecord").length
  again.startCapture(() => {})
  await until(() => pidsOf("parecord").length >= before + 1)
  again.startCapture(() => {}, "my-mic")
  await until(() => pidsOf("parecord").length >= before + 2)
  const [first, second] = pidsOf("parecord").slice(before)
  check("a new capture ends the one before it", (await until(() => !alive(first!), 1000)) && alive(second!), { first, second })
  again.stop()
}

console.log("a call that ends with an error in the middle of starting")
{
  const recBefore = pidsOf("parecord").length
  const manager = createCallManager({
    config: async () => ({ enabled: true, model: "p/m" }) as never,
    resolve: () => ({ ok: true, target: { ref: "p/m", name: "Fake", protocol: "openai-realtime", model: "m", url: "ws://127.0.0.1:1/x" } }) as never,
    audio: () => pulseAudio(undefined, () => null, () => null),
    // The voice server refuses at once, after the microphone has opened.
    socket: (_target, handlers) => {
      setTimeout(() => handlers.close({ code: 1006 }), 300)
      return { send() {}, close() {} }
    },
    now: Date.now,
  })
  const reply = await manager.start({ lang: "en" })
  const opened = await until(() => pidsOf("parecord").length > recBefore)
  const recorders = pidsOf("parecord").slice(recBefore)
  check("it started the microphone before the server answered", reply !== undefined && opened, reply)
  check("the call ended by itself", await until(() => !manager.active(), 3000))
  check("and the recorder went with it", (await until(() => recorders.every((p) => !alive(p)), 2000)) && recorders.length > 0, { recorders })
}

console.log("the echo cancellation a killed call left behind")
{
  const calls: string[] = []
  const fakeRun = (args: readonly string[]) => {
    calls.push(args.join(" "))
    return args[0] === "list" ? "9\tmodule-echo-cancel\tsource_name=apex_call_mic" : ""
  }
  // A source set by hand: the call does not load its own, but the one a killed call left is removed.
  const audio = pulseAudio(undefined, () => {
    throw new Error("the call's own echo cancellation must not load for a source set by hand")
  }, fakeRun)
  audio.startCapture(() => {}, "my-mic")
  audio.stop()
  check("removed at the next start, only ours", calls.includes("unload-module 9") && calls.length >= 2, calls)
}

console.log("nothing is left")
{
  const leftovers = [...pidsOf("parecord"), ...pidsOf("pacat")]
  const done = await until(() => leftovers.every((p) => !alive(p)), 2000)
  const stray = endLeftover(root)
  check("no fake recorder or player is alive, and no process of this run", done && stray === 0 && processesWith(root).length === 0, { leftovers: leftovers.filter(alive), stray })
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
