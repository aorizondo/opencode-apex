/**
 * Memory move cut at every step (2.4.42): at each named point and after each single file written, in both directions, and by killing
 * a real process. After every cut: the source is intact, writers still have a valid place, and repeating the move finishes with
 * exactly the content of an uncut move (no duplicates, no temp files, no second merge).
 */
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "apex-crash-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)
const M = await import(`${APEX}/core/memory-move.ts`)
const H = await import(`${APEX}/core/memory-home.ts`)
const W = await import(`${APEX}/core/wiki.ts`)

let failed = 0
let checks = 0
const check = (name: string, ok: boolean, detail = "") => {
  checks++
  if (!ok) {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const sorted = (o: Record<string, unknown>): [string, unknown][] => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a && typeof a === "object" && !Array.isArray(a) ? sorted(a as Record<string, unknown>) : a) === JSON.stringify(b && typeof b === "object" && !Array.isArray(b) ? sorted(b as Record<string, unknown>) : b)
const noPremove = (r: string): boolean => !r.endsWith(".premove")
const premoves = (dir: string): number => Object.keys(F.tree(dir)).filter((r) => r.endsWith(".premove")).length

function world(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`))
  process.env.XDG_STATE_HOME = join(dir, "state")
  process.env.XDG_DATA_HOME = join(dir, "data")
  process.env.XDG_CONFIG_HOME = join(dir, "config")
  const s = F.sides(dir)
  F.seed(s.apex)
  // The destination already has different files, so the cuts also fall inside merges and conflicts.
  F.put(join(s.opencode.wikiDir, "entities", "User.md"), "# User\n\n## facts\n- plays chess ⟨src:user⟩\n\n## prefers\n\n## avoid\n\n## links\n")
  F.put(join(s.opencode.wikiDir, "log", "2026-12.md"), "# Log 2026-12\n\n## 2026-12-03 09:00 · Other lesson\nfrom the other side\nSource: user · prop_dddddddddd\n")
  F.put(join(s.opencode.wikiDir, "entities", "_index.md"), "# Own index\n")
  return { dir, ...s }
}

console.log("\n## Reference: an uncut move")
const ref = world("ref")
let writes = 0
const refOut = await M.moveMemory({ from: ref.apex, to: ref.opencode, dryRun: false, step: (n: number) => { writes = n } })
check("reference ok", refOut.ok, JSON.stringify(refOut))
const refTree = F.tree(ref.opencode.wikiDir, noPremove)
const refSkills = F.tree(ref.opencode.skillsDir)
const refPremoves = premoves(ref.opencode.wikiDir)
console.log(`  (${writes} files written by a full move)`)

const POINTS = ["start", "copied", "locked", "delta", "verified", "flipped", "noted"] as const

async function finish(w: ReturnType<typeof world>, label: string, flippedBefore: boolean) {
  const srcAfterCut = F.tree(w.apex.wikiDir)
  check(`${label}: pointer ${flippedBefore ? "present" : "absent"} after the cut`, flippedBefore === (H.readPointer() !== undefined))
  check(`${label}: no sync lease left behind`, !existsSync(join(w.dir, "state", "opencode", "apex", "memory-sync", "sync.lease")))
  if (!flippedBefore) {
    W.upsertEntity(w.apex.wikiDir, "Between", "facts", "written between the cut and the repeat", new Date(), "agent")
    check(`${label}: writers still work in the old place`, existsSync(join(w.apex.wikiDir, "entities", "Between.md")))
  }
  const out = await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false })
  check(`${label}: the repeat finishes`, out.ok && H.readPointer()?.store === "opencode", JSON.stringify(out.problems))
  const tree = F.tree(w.opencode.wikiDir, noPremove)
  const expected = { ...refTree, ...(flippedBefore ? {} : { "entities/Between.md": F.tree(w.opencode.wikiDir)["entities/Between.md"] }) }
  check(`${label}: destination equals an uncut move${flippedBefore ? "" : " plus what was written meanwhile"}`, eq(tree, expected), Object.keys(tree).filter((k) => tree[k] !== expected[k]).join(","))
  check(`${label}: skills equal`, eq(F.tree(w.opencode.skillsDir), refSkills))
  check(`${label}: merged pages were kept once, not once per attempt`, premoves(w.opencode.wikiDir) === refPremoves, `${premoves(w.opencode.wikiDir)} vs ${refPremoves}`)
  check(`${label}: no temp files`, !Object.keys(F.tree(w.opencode.wikiDir)).some((r) => /\.tmp$/.test(r)))
  check(`${label}: source never lost a file`, Object.entries(srcAfterCut).every(([k, v]) => F.tree(w.apex.wikiDir)[k] === v))
  const again = await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false })
  check(`${label}: a third run is a no-op`, again.ok && again.alreadyThere)
}

console.log("\n## Cut at each named point")
for (const point of POINTS) {
  const w = world(`pt-${point}`)
  let cut = false
  try {
    await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false, hook: (p: string) => { if (p === point) throw new Error(`cut at ${p}`) } })
  } catch {
    cut = true
  }
  check(`${point}: the cut happened`, cut)
  await finish(w, point, point === "flipped" || point === "noted")
}

console.log("\n## Cut after each file written")
for (let n = 1; n <= writes; n++) {
  const w = world(`n${n}`)
  let cut = false
  try {
    await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false, step: (k: number) => { if (k === n) throw new Error(`cut at file ${k}`) } })
  } catch {
    cut = true
  }
  check(`file ${n}: the cut happened`, cut)
  await finish(w, `file ${n}`, false)
}
console.log(`  (${writes} cuts)`)

console.log("\n## Cut on the way back")
for (const point of POINTS) {
  const w = world(`back-${point}`)
  await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false })
  W.upsertEntity(w.opencode.wikiDir, "WhileThere", "facts", "written in opencode", new Date(), "agent")
  let cut = false
  try {
    await M.moveMemory({ from: w.opencode, to: w.apex, dryRun: false, hook: (p: string) => { if (p === point) throw new Error("cut") } })
  } catch {
    cut = true
  }
  check(`back ${point}: cut`, cut)
  const flipped = H.readPointer()?.store === "apex"
  check(`back ${point}: pointer is consistent (flipped only from "flipped" on)`, flipped === (point === "flipped" || point === "noted"))
  W.upsertEntity(w.opencode.wikiDir, "AfterCut", "facts", "written after the cut", new Date(), "agent")
  const target = flipped ? w.apex.wikiDir : w.opencode.wikiDir
  check(`back ${point}: a write through the opencode path lands in the active folder`, existsSync(join(target, "entities", "AfterCut.md")))
  const out = await M.moveMemory({ from: w.opencode, to: w.apex, dryRun: false })
  check(`back ${point}: the repeat finishes`, out.ok && H.readPointer()?.store === "apex", JSON.stringify(out.problems))
  check(`back ${point}: both writes are in apex's folder, once`, existsSync(join(w.apex.wikiDir, "entities", "WhileThere.md")) && existsSync(join(w.apex.wikiDir, "entities", "AfterCut.md")) && !Object.keys(F.tree(w.apex.wikiDir)).some((r) => /\.tmp$/.test(r)))
}

console.log("\n## A real process killed in the middle")
for (const point of ["copied", "locked", "flipped"]) {
  const w = world(`kill-${point}`)
  const script = join(root, `child-${point}.ts`)
  writeFileSync(script, `
const M = await import(${JSON.stringify(`${APEX}/core/memory-move.ts`)})
await M.moveMemory({ from: ${JSON.stringify(w.apex)}, to: ${JSON.stringify(w.opencode)}, dryRun: false, hook: (p) => { if (p === ${JSON.stringify(point)}) process.exit(137) } })
`)
  const child = spawnSync("bun", [script], { env: { ...process.env, XDG_STATE_HOME: join(w.dir, "state"), XDG_DATA_HOME: join(w.dir, "data"), XDG_CONFIG_HOME: join(w.dir, "config") }, encoding: "utf8" })
  check(`kill at ${point}: the process died there`, child.status === 137, `${child.status} ${child.stderr}`)
  const flipped = point === "flipped"
  check(`kill at ${point}: pointer ${flipped ? "present" : "absent"}`, flipped === (H.readPointer() !== undefined))
  const t0 = Date.now()
  const out = await M.moveMemory({ from: w.apex, to: w.opencode, dryRun: false })
  check(`kill at ${point}: the repeat finishes (waited ${Date.now() - t0} ms for a dead process's lock to age out)`, out.ok && H.readPointer()?.store === "opencode", JSON.stringify(out.problems))
  check(`kill at ${point}: destination equals an uncut move`, eq(F.tree(w.opencode.wikiDir, noPremove), refTree) && eq(F.tree(w.opencode.skillsDir), refSkills))
}

console.log(`\n${checks} checks, ${failed} failed`)
rmSync(root, { recursive: true, force: true })
if (failed) process.exit(1)
console.log("all passed")
