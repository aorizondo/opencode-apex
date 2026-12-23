/**
 * runtimeStatus (daemon/model-runtime.ts) used to walk the runtime's node_modules, thousands of files, on the
 * daemon's main thread on every status call (2.4.3). The size of an installed runtime is now walked once (async
 * from the routes) and remembered; install, prune and remove clear it; a runtime that is not installed, and the
 * models (their bytes grow while downloading), are always read fresh.
 * Run: bun test/runtime-sizes.test.ts
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RUNTIME_PACKAGE, pruneRuntime, removeRuntime, runtimeDirectory, runtimeStatus, treeBytes, treeBytesAsync, warmRuntimeSizes } from "../daemon/model-runtime.js"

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

const base = mkdtempSync(join(tmpdir(), "runtime-sizes-"))
const modules = join(runtimeDirectory(base), "node_modules")
const pkg = join(modules, ...RUNTIME_PACKAGE.split("/"))

console.log("[not installed: always fresh]")
{
  mkdirSync(join(modules, "partial"), { recursive: true })
  writeFileSync(join(modules, "partial", "a.bin"), "x".repeat(100))
  check("counts what is there", runtimeStatus(base).runtimeBytes === 100 && !runtimeStatus(base).installed)
  writeFileSync(join(modules, "partial", "b.bin"), "x".repeat(50))
  check("and follows the growth of an install in progress", runtimeStatus(base).runtimeBytes === 150)
}

console.log("[installed: walked once]")
{
  mkdirSync(join(pkg, "dist", "deep", "deeper"), { recursive: true })
  writeFileSync(join(pkg, "package.json"), "{}")
  writeFileSync(join(pkg, "dist", "deep", "deeper", "f.bin"), "y".repeat(1000))
  const expected = treeBytes(modules)
  check("the async walk equals the sync one", (await treeBytesAsync(modules)) === expected, expected)
  await warmRuntimeSizes(base)
  const first = runtimeStatus(base)
  check("warm: reports the size", first.installed && first.runtimeBytes === expected, first.runtimeBytes)
  // A file added deep inside does not touch node_modules' own mtime: a re-walk would see it, memory does not.
  writeFileSync(join(pkg, "dist", "deep", "deeper", "g.bin"), "z".repeat(777))
  check("a second status does not walk again", runtimeStatus(base).runtimeBytes === expected)
  pruneRuntime(base)
  check("prune clears it: the next status reads the new size", runtimeStatus(base).runtimeBytes === expected + 777, runtimeStatus(base).runtimeBytes)
}

console.log("[remove]")
{
  removeRuntime(base)
  const status = runtimeStatus(base)
  check("after remove: not installed, zero bytes", !status.installed && status.runtimeBytes === 0, status)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
