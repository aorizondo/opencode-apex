/**
 * Memory move with several processes at once (2.4.42): writers hammering the old folder while it moves, two movers at the same
 * time (same direction and opposite), a move beside a sync-lease holder. Nothing lost, nothing duplicated, nothing written in the
 * old folder after the switch.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "apex-procs-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

function world(name: string, extra = 0) {
  const dir = mkdtempSync(join(root, `${name}-`))
  const env = { ...process.env, XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data"), XDG_CONFIG_HOME: join(dir, "config") }
  const s = F.sides(dir)
  Object.assign(process.env, { XDG_STATE_HOME: env.XDG_STATE_HOME, XDG_DATA_HOME: env.XDG_DATA_HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME })
  F.seed(s.apex, extra)
  return { dir, env, ...s }
}

function proc(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("bun", [script, ...args], { env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    child.on("close", (code) => resolve({ code, out }))
  })
}

const writerScript = join(root, "writer.ts")
writeFileSync(writerScript, `
import { appendFileSync } from "node:fs"
const [dir, id, n, log] = process.argv.slice(2)
const W = await import(${JSON.stringify(`${APEX}/core/wiki.ts`)})
const O = await import(${JSON.stringify(`${APEX}/core/memory-orders.ts`)})
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
for (let i = 0; i < Number(n); i++) {
  const marker = id + "-" + i
  try {
    if (i % 3 === 0) W.upsertEntity(dir, "Writer" + (i % 5), "facts", "bullet " + marker, new Date(), "agent")
    else if (i % 3 === 1) W.appendLog(dir, "Entry " + marker + "\\nbody", new Date(2026, 11, 20, 10, i % 60), "agent · prop_" + String(i).padStart(10, "0"))
    else O.addOrder(dir, { scope: "global", topic: "writer-order", instruction: "order " + marker })
    appendFileSync(log, marker + "\\n")
  } catch (error) {
    appendFileSync(log, "FAIL " + marker + " " + String(error).slice(0, 120) + "\\n")
  }
  sleep(3)
}
`)
const moverScript = join(root, "mover.ts")
writeFileSync(moverScript, `
const [fromJson, toJson, slow, wait] = process.argv.slice(2)
const M = await import(${JSON.stringify(`${APEX}/core/memory-move.ts`)})
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const out = await M.moveMemory({ from: JSON.parse(fromJson), to: JSON.parse(toJson), dryRun: false, waitMs: Number(wait), step: slow === "slow" ? () => sleep(15) : undefined })
console.log(JSON.stringify({ ok: out.ok, already: out.alreadyThere, problems: out.problems, counts: out.counts }))
`)

const textsOf = (dir: string): string => {
  let all = ""
  for (const sub of ["entities", "log"]) {
    for (const name of readdirSync(join(dir, sub))) if (name.endsWith(".md")) all += readFileSync(join(dir, sub, name), "utf8")
  }
  if (existsSync(join(dir, "orders.json"))) all += readFileSync(join(dir, "orders.json"), "utf8")
  return all
}
const count = (text: string, marker: string): number => (text.match(new RegExp(`${marker}(?![0-9])`, "g")) ?? []).length

console.log("\n## Writers on the old folder while it moves")
{
  const w = world("writers", 200)
  const logs = [0, 1, 2].map((i) => join(w.dir, `w${i}.log`))
  const writers = logs.map((log, i) => proc(writerScript, [w.apex.wikiDir, `p${i}`, "150", log], w.env))
  await new Promise((r) => setTimeout(r, 250))
  const moved = await proc(moverScript, [JSON.stringify(w.apex), JSON.stringify(w.opencode), "slow", "30000"], w.env)
  const result = JSON.parse(moved.out.trim().split("\n").pop() ?? "{}")
  check("the move finished ok while writers were running", result.ok === true, moved.out)
  const oldAtSwitch = F.tree(w.apex.wikiDir)
  const done = await Promise.all(writers)
  check("every writer ended cleanly", done.every((d) => d.code === 0), done.map((d) => d.out).join("|"))
  const lines = logs.flatMap((l) => readFileSync(l, "utf8").split("\n").filter(Boolean))
  const fails = lines.filter((l) => l.startsWith("FAIL"))
  const okMarkers = lines.filter((l) => !l.startsWith("FAIL"))
  check("no write failed (a writer that met the switch followed the memory)", fails.length === 0, fails.slice(0, 3).join(" | "))
  const text = textsOf(w.opencode.wikiDir)
  const missing = okMarkers.filter((m) => count(text, m) === 0)
  const twice = okMarkers.filter((m) => count(text, m) > 1)
  check(`all ${okMarkers.length} acknowledged writes are in the new folder`, missing.length === 0, missing.slice(0, 5).join(","))
  check("none of them is there twice", twice.length === 0, twice.slice(0, 5).join(","))
  const oldText = textsOf(w.apex.wikiDir)
  const strayInOld = okMarkers.filter((m) => count(oldText, m) > 0 && !(m in {}) )
  // Writes acknowledged before the switch are in both (the old folder is the backup); the old folder must not have grown after it.
  const oldNow = F.tree(w.apex.wikiDir)
  check("the old folder did not change after the switch", JSON.stringify(Object.entries(oldNow).sort()) === JSON.stringify(Object.entries(oldAtSwitch).sort()), Object.keys(oldNow).filter((k) => oldNow[k] !== oldAtSwitch[k]).join(","))
  void strayInOld
}

console.log("\n## Two movers at once, same direction")
{
  const w = world("two-same", 100)
  const a = proc(moverScript, [JSON.stringify(w.apex), JSON.stringify(w.opencode), "slow", "30000"], w.env)
  const b = proc(moverScript, [JSON.stringify(w.apex), JSON.stringify(w.opencode), "slow", "30000"], w.env)
  const [ra, rb] = (await Promise.all([a, b])).map((r) => JSON.parse(r.out.trim().split("\n").pop() ?? "{}"))
  check("both end ok, one of them found it already done", ra.ok && rb.ok && (ra.already || rb.already), JSON.stringify([ra, rb]))
  const H = await import(`${APEX}/core/memory-home.ts`)
  process.env.XDG_STATE_HOME = w.env.XDG_STATE_HOME
  check("one switch only (epoch 1)", H.readPointer()?.epoch === 1 && H.readPointer()?.store === "opencode")
  check("destination equals the source, byte for byte", JSON.stringify(Object.entries(F.tree(w.opencode.wikiDir)).sort()) === JSON.stringify(Object.entries(F.tree(w.apex.wikiDir)).sort()))
}

console.log("\n## Two movers at once, opposite directions")
{
  const w = world("two-opposite", 60)
  const a = proc(moverScript, [JSON.stringify(w.apex), JSON.stringify(w.opencode), "slow", "30000"], w.env)
  const b = proc(moverScript, [JSON.stringify(w.opencode), JSON.stringify(w.apex), "slow", "30000"], w.env)
  const results = (await Promise.all([a, b])).map((r) => JSON.parse(r.out.trim().split("\n").pop() ?? "{}"))
  check("both end ok and in a consistent state", results.every((r) => r.ok), JSON.stringify(results))
  const H = await import(`${APEX}/core/memory-home.ts`)
  process.env.XDG_STATE_HOME = w.env.XDG_STATE_HOME
  const p = H.readPointer()
  const active = p?.store === "opencode" ? w.opencode : w.apex
  check("the pointer names one active folder and it holds everything", p !== undefined && existsSync(join(active.wikiDir, "entities", "User.md")) && existsSync(join(active.wikiDir, "entities", "Topic00059.md")) && Object.keys(F.tree(active.wikiDir)).length >= 70, `${p?.store} ${Object.keys(F.tree(active.wikiDir)).length}`)
  check("no temp files anywhere", ![w.apex.wikiDir, w.opencode.wikiDir].some((d) => Object.keys(F.tree(d)).some((r) => r.endsWith(".tmp"))))
}

console.log("\n## A move waits for a running sync cycle (the lease), and says so when it cannot")
{
  const w = world("lease")
  const C = await import(`${APEX}/core/memory-sync-cycle.ts`)
  const M = await import(`${APEX}/core/memory-move.ts`)
  process.env.XDG_STATE_HOME = w.env.XDG_STATE_HOME
  const lease = C.acquireLease(C.memorySyncDirectory(), Date.now())
  check("the test holds the sync lease", lease !== undefined)
  const t0 = Date.now()
  const blocked = await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false, waitMs: 600 })
  check("the move gives up with a clear message and changes nothing", !blocked.ok && blocked.problems[0].includes("sync") && Date.now() - t0 >= 500 && !existsSync(w.opencode.wikiDir))
  const { rmSync: rm } = await import("node:fs")
  rm(join(C.memorySyncDirectory(), "sync.lease"), { force: true })
  const later = await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false, waitMs: 600 })
  check("once the lease is free it goes through", later.ok)
}

rmSync(root, { recursive: true, force: true })
if (failed) process.exit(1)
console.log("\nall passed")
