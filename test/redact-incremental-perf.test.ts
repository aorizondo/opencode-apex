/**
 * Performance of the per-session watermark on a synthetic ~8 MB session (core/redact-incremental.ts).
 * Asserts: a step after the first pass takes under 50 ms; no single block of the event loop during the background pass is
 * over ~50 ms (a message scanned whole is the unit, so this holds for messages of ordinary size). Prints the real numbers.
 * Run: bun test/redact-incremental-perf.test.ts
 */
import { compileRedactConfig, createDefaultRedactConfig } from "../redact.js"
import { createRedactEngine } from "../core/redact.js"
import { createCredStore } from "../core/cred.js"
import { createIncrementalRedactor } from "../core/redact-incremental.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}
const log = console.log
const quiet = <T>(run: () => T): T => {
  const info = console.info
  console.info = () => undefined
  try {
    return run()
  } finally {
    console.info = info
  }
}

const KEY = Buffer.alloc(32, 11)
const store = createCredStore({ key: KEY, minLength: 6 })
for (let i = 0; i < 40; i++) store.setEntry({ name: `entry-${i}`, username: "u", password: `Zq${i}-invented-secret-value-${i * 7919}`, fields: {}, protectedFields: [] })
const { patterns } = quiet(() => compileRedactConfig({ ...createDefaultRedactConfig(), key: "hex:" + "0b".repeat(32) }))

// ~8 MB: 1500 groups of a user message, an assistant message and a tool result.
const filler = (n: number, seed: number) => {
  let out = ""
  let x = seed
  while (out.length < n) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    out += `line ${x % 100000} of some ordinary tool output with paths /srv/app/src/module_${x % 97}.ts and words\n`
  }
  return out.slice(0, n)
}
const history: any[] = []
let seq = 0
const mid = () => `msg_${String(++seq).padStart(7, "0")}`
for (let g = 0; g < 1500; g++) {
  history.push({ id: mid(), role: "user", content: filler(300, g) })
  history.push({ id: mid(), role: "assistant", content: [{ type: "text", text: filler(1000, g + 1) }, { type: "tool-call", name: "shell", input: { command: "ls" } }] })
  history.push({ role: "tool", content: [{ type: "tool-result", result: g % 150 === 0 ? `${filler(3000, g)} token Zq3-invented-secret-value-${3 * 7919} end` : filler(4200, g + 2) }] })
}
const bytes = JSON.stringify(history).length
log(`session: ${history.length} messages, ${(bytes / 1e6).toFixed(1)} MB of JSON, ${patterns.length} generic + ${store.patterns().length} exact patterns`)

// No engine cache: the passes really scan, as after a restart or with a session over the 16 MB cache.
const engine = createRedactEngine({ patterns: () => [...patterns, ...store.patterns()], allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })
const saved = new Map<string, unknown>()
const inc = createIncrementalRedactor({
  engine,
  exactPatterns: () => store.patterns(),
  genericSignature: "perf",
  key: KEY,
  store: { load: async (id) => saved.get(id) as never, save: (id, s) => void saved.set(id, s) },
})

// Longest stretch the event loop did not run: a 1 ms timer that records how late it fires.
function watchLoop() {
  let last = performance.now()
  let max = 0
  const timer = setInterval(() => {
    const now = performance.now()
    max = Math.max(max, now - last - 1)
    last = now
  }, 1)
  return () => {
    clearInterval(timer)
    return Math.max(max, performance.now() - last - 1)
  }
}

console.log("first request: the existing protection (whole history through the engine, as in 2.4.13)")
let t0 = performance.now()
const first = await inc.step("perf", history)
const firstMs = performance.now() - t0
log(`  cold full step (blocking, existing behaviour): ${firstMs.toFixed(0)} ms`)
check("it protects: the planted secret is masked", !JSON.stringify(first.messages).includes("Zq3-invented-secret-value-"))

console.log("background pass")
const stop = watchLoop()
t0 = performance.now()
await inc.settled("perf")
const passMs = performance.now() - t0
const maxBlock = stop()
log(`  background pass: ${passMs.toFixed(0)} ms wall, longest event-loop block ${maxBlock.toFixed(1)} ms`)
check("the pass finished and made a mark", inc.stateOf("perf")!.complete && inc.stateOf("perf")!.dirty.length === 10, inc.stateOf("perf"))
check("no single block of the event loop over ~50 ms during the pass", maxBlock < 50, maxBlock)

console.log("steps after the first pass")
const times: number[] = []
let messages = history
for (let i = 0; i < 20; i++) {
  messages = [...messages, { id: mid(), role: "user", content: filler(300, 9000 + i) }, { id: mid(), role: "assistant", content: [{ type: "text", text: filler(1000, 9100 + i) }] }]
  const start = performance.now()
  const out = await inc.step("perf", messages)
  times.push(performance.now() - start)
  if (i === 0) check("incremental, history settled", out.mode === "incremental" && out.settled > 4000, { mode: out.mode, settled: out.settled })
}
const sorted = [...times].sort((a, b) => a - b)
log(`  step after the first pass: median ${sorted[10]!.toFixed(1)} ms, max ${sorted[19]!.toFixed(1)} ms (20 steps, one new turn each)`)
// The median, not the worst sample: one pause of a loaded machine is not a regression (a full rescan takes seconds).
check("a step after the first pass is under 50 ms", sorted[10]! < 50 && sorted[19]! < 500, sorted)

console.log("for comparison: 2.4.13's cached path on the same history")
{
  const cached = createRedactEngine({ patterns: () => [...patterns, ...store.patterns()], allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict", cache: true })
  cached.redactValue(messages, "warm")
  const runs: number[] = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    cached.redactValue(messages.map((m) => ({ ...(m as object) })), "again")
    runs.push(performance.now() - start)
  }
  log(`  warm cached step (history hashed again on every send): median ${runs.sort((a, b) => a - b)[2]!.toFixed(1)} ms; cold after a restart or a new secret: see "cold full step" above`)
}

console.log("a new secret")
store.setEntry({ name: "late", username: "u", password: "Late-invented-secret-5555", fields: {}, protectedFields: [] })
const planted = messages.map((m, i) => (i === 100 ? { ...m, content: [{ type: "tool-result", result: "buried Late-invented-secret-5555" }] } : m))
const stop2 = watchLoop()
t0 = performance.now()
const afterNew = await inc.step("perf", planted)
const newMs = performance.now() - t0
const newBlock = stop2()
log(`  one pass with only that secret: ${newMs.toFixed(0)} ms, longest event-loop block ${newBlock.toFixed(1)} ms`)
check("it is found and masked before the step is sent", !JSON.stringify(afterNew.messages).includes("Late-invented-secret-5555"))
const again = performance.now()
await inc.step("perf", planted)
log(`  the next step: ${(performance.now() - again).toFixed(1)} ms`)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
