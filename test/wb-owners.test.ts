/**
 * Ownership of the workbench singletons when several projects are open on one OpenCode server (WORKBENCH.md D7, D10):
 *   - the quiet note lists only this directory's root sessions (core/workbench-rpc.ts quietNote);
 *   - the stuck watcher is one per directory (maintenance.ts engage / releaseMaintenance / registerMaintenance);
 *   - the proposals timer has one owner: the most recent live enabled instance (core/workbench-gate.ts registerWorkbench);
 *   - GUI sinks: memory.updated and proposals.updated to every emitter, maint.alert only to its directory's;
 *   - recording (attempts, recall) stays on while any enabled instance lives (workbenchRecording);
 *   - maint.* reads the watcher of the caller's directory (core/wb-maint-rpc.ts maintHandlers).
 * Fakes only: a fake session list, fake watcher deps and a temp ledger. No server, no network.
 * Run: sh /tmp/opencode/build/t.sh test/wb-owners.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Stream } from "effect"
import { createWatcher, engage, registerMaintenance, releaseMaintenance, type WatcherDeps } from "../maintenance.js"
import { maintHandlers, maintProviderOf, publishMaintAlert } from "../core/wb-maint-rpc.js"
import { publishWorkbench, quietNote, setWorkbenchSinks, type NoteSession } from "../core/workbench-rpc.js"
import { registerWorkbench, reconcileWorkbenchOwner, workbenchOwner, workbenchRecording, type LiveWorkbench } from "../core/workbench-gate.js"
import { resolveOptions } from "../core/stuck-rules.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const DIR_A = "/work/project-a"
const DIR_B = "/work/project-b"

/** Fake watcher deps: no sessions, no server, a temp ledger. The mode is what the provider reports. */
function depsFor(mode: "off" | "shadow" | "unattended"): WatcherDeps {
  return {
    options: resolveOptions({ mode }),
    now: () => Date.now(),
    listSessions: async () => [],
    permissionsOf: async () => [],
    formsOf: async () => [],
    server: async () => undefined,
    nudge: async () => {},
    interrupt: async () => true,
    ledgerDir: mkdtempSync(join(tmpdir(), "apex-wbowners-")),
    schedule: () => () => {},
    log: () => {},
    alert: () => {},
  }
}

// --- 1. quiet note: this directory's root sessions only -------------------------------------
console.log("\n-- quiet note: this directory's root sessions --")
{
  const rows = [
    { id: "a-old", directory: DIR_A, parentID: null, time: { updated: 1 } },
    { id: "b-new", directory: DIR_B, parentID: null, time: { updated: 99 } },
    { id: "a-sub", directory: DIR_A, parentID: "a-old", time: { updated: 90 } },
    { id: "a-new", directory: DIR_A, parentID: null, time: { updated: 50 } },
  ]
  const asked: unknown[] = []
  const sent: Array<Record<string, unknown>> = []

  // A server that honours the filter (directory and roots).
  const honouring: NoteSession = {
    list: async (filter) => {
      asked.push(filter)
      return rows.filter((r) => (filter.directory === undefined || r.directory === filter.directory) && (filter.parentID !== null || !r.parentID))
    },
    synthetic: async (input) => {
      sent.push(input as Record<string, unknown>)
    },
  }
  await quietNote(honouring, DIR_A)("applied unattended")
  check("note: asks the server for this directory and root sessions", (asked[0] as { directory?: string })?.directory === DIR_A && (asked[0] as { parentID?: unknown })?.parentID === null, asked)
  check("note: goes to the newest root session of this directory", sent.length === 1 && sent[0]?.sessionID === "a-new", sent)

  // A server that ignores the filter and returns every project: the client filter still keeps the note at home.
  const ignoring: NoteSession = {
    list: async () => rows,
    synthetic: async (input) => {
      sent.push(input as Record<string, unknown>)
    },
  }
  sent.length = 0
  await quietNote(ignoring, DIR_A)("applied unattended")
  check("note: a server that ignores the filter still lands in this directory", sent.length === 1 && sent[0]?.sessionID === "a-new", sent)

  sent.length = 0
  await quietNote(ignoring, DIR_B)("elsewhere")
  check("note: the other directory gets its own root session", sent.length === 1 && sent[0]?.sessionID === "b-new", sent)

  sent.length = 0
  await quietNote(ignoring, "/work/project-c")("no session here")
  check("note: a directory with no root session gets no note", sent.length === 0, sent)
}

// --- 2. stuck watcher: one per directory ----------------------------------------------------
console.log("\n-- stuck watcher: one per directory --")
{
  const wa = createWatcher(depsFor("unattended"))
  const wb = createWatcher(depsFor("shadow"))
  const releaseA = engage(wa, DIR_A)
  const releaseB = engage(wb, DIR_B)
  check("two directories: each has its own provider", maintProviderOf(DIR_A) === wa.provider && maintProviderOf(DIR_B) === wb.provider)

  check("maint.stuck reads the caller's watcher (A)", (await maintHandlers(DIR_A)["maint.stuck"]!({}))["mode"] === "unattended")
  check("maint.stuck reads the caller's watcher (B)", (await maintHandlers(DIR_B)["maint.stuck"]!({}))["mode"] === "shadow")
  check("maint.stuck of a directory with no watcher says off", (await maintHandlers("/work/none")["maint.stuck"]!({}))["mode"] === "off")

  releaseA()
  check("A releases: B's watcher keeps running", maintProviderOf(DIR_B) === wb.provider && maintProviderOf(DIR_A) === undefined)
  check("A released: maint.stuck of A says off, B still answers", (await maintHandlers(DIR_A)["maint.stuck"]!({}))["mode"] === "off" && (await maintHandlers(DIR_B)["maint.stuck"]!({}))["mode"] === "shadow")

  // A second watcher for the same directory replaces the first (hot reload); the old release does not remove the new one.
  const wa2 = createWatcher(depsFor("shadow"))
  const releaseA2 = engage(wa2, DIR_A)
  releaseA()
  check("same directory: a stale release does not remove the new watcher", maintProviderOf(DIR_A) === wa2.provider)
  releaseA2()
  releaseB()
  check("released: no providers left", maintProviderOf(DIR_A) === undefined && maintProviderOf(DIR_B) === undefined)
}

// --- 3. registerMaintenance: a switch off or mode off releases only its own directory --------
console.log("\n-- registerMaintenance: releases only its own directory --")
{
  const ctxFor = (directory: string) => ({ location: { directory }, event: { subscribe: () => Stream.empty } })
  const releaseA = engage(createWatcher(depsFor("unattended")), DIR_A)
  const releaseB = engage(createWatcher(depsFor("shadow")), DIR_B)

  // A's switch goes off: only A's watcher is released.
  await Effect.runPromise(registerMaintenance(ctxFor(DIR_A) as never, { stuck: { mode: "unattended" } } as never, () => false).pipe(Effect.scoped))
  check("switch off in A: A's watcher released", maintProviderOf(DIR_A) === undefined)
  check("switch off in A: B's watcher still running", maintProviderOf(DIR_B) !== undefined)

  // B's config says mode off (switch on): B is released, nothing is started for B.
  await Effect.runPromise(registerMaintenance(ctxFor(DIR_B) as never, { stuck: { mode: "off" } } as never, () => true).pipe(Effect.scoped))
  check("mode off in B: B's watcher released", maintProviderOf(DIR_B) === undefined)

  // releaseMaintenance with a key touches that key only.
  const again = engage(createWatcher(depsFor("shadow")), DIR_A)
  releaseMaintenance(DIR_B)
  check("releaseMaintenance(B) leaves A running", maintProviderOf(DIR_A) !== undefined)
  again()
  releaseA()
  releaseB()
}

// --- 4. proposals timer: one owner, hand-over on release ------------------------------------
console.log("\n-- proposals timer: owner hand-over --")
{
  const log: string[] = []
  const instance = (name: string, on: { value: boolean }): LiveWorkbench => ({
    enabled: () => on.value,
    start: () => {
      log.push(`${name}+`)
      return () => log.push(`${name}-`)
    },
  })
  const onA = { value: true }
  const onB = { value: true }
  const onC = { value: false }
  const relA = registerWorkbench(instance("a", onA))
  check("one instance on: it owns the timer", log.join(",") === "a+" && workbenchOwner() !== undefined)
  const relB = registerWorkbench(instance("b", onB))
  check("the most recent enabled instance takes the timer", log.join(",") === "a+,a-,b+", log)
  const relC = registerWorkbench(instance("c", onC))
  check("an instance with the switch off does not take the timer", log.join(",") === "a+,a-,b+", log)
  relB()
  check("owner releases: the next enabled instance starts", log.join(",") === "a+,a-,b+,b-,a+", log)
  relC()
  relA()
  check("none enabled left: the timer is stopped and nothing is owned", log.join(",") === "a+,a-,b+,b-,a+,a-" && workbenchOwner() === undefined, log)

  // A switch change with no registration: the owner is rechecked.
  const relD = registerWorkbench(instance("d", onA))
  onA.value = false
  reconcileWorkbenchOwner()
  check("switch off without a release: reconcile stops the owner", log.slice(-1)[0] === "d-" && workbenchOwner() === undefined, log)
  relD()
  check("released instance is not started again", log.slice(-1)[0] === "d-" && workbenchOwner() === undefined, log)
}

// --- 5. GUI sinks: fan-out and per-directory alerts -------------------------------------------
console.log("\n-- GUI sinks --")
{
  const seenA: string[] = []
  const seenB: string[] = []
  const clearA = setWorkbenchSinks((name) => seenA.push(name), DIR_A)
  const clearB = setWorkbenchSinks((name) => seenB.push(name), DIR_B)

  publishWorkbench("proposals.updated", { id: "p1" })
  check("proposals.updated goes to every registered emitter", seenA.includes("proposals.updated") && seenB.includes("proposals.updated"), { seenA, seenB })
  publishWorkbench("memory.updated", { id: "m1" })
  check("memory.updated goes to every registered emitter", seenA.includes("memory.updated") && seenB.includes("memory.updated"), { seenA, seenB })

  seenA.length = 0
  seenB.length = 0
  publishMaintAlert({ rung: 6, sessionID: "s1" }, DIR_A)
  check("maint.alert goes only to its directory's emitter (A)", seenA.join(",") === "maint.alert" && seenB.length === 0, { seenA, seenB })
  publishMaintAlert({ rung: 6, sessionID: "s2" }, DIR_B)
  check("maint.alert goes only to its directory's emitter (B)", seenB.join(",") === "maint.alert" && seenA.join(",") === "maint.alert", { seenA, seenB })

  clearA()
  seenA.length = 0
  seenB.length = 0
  publishWorkbench("proposals.updated", { id: "p2" })
  check("A closes: B still receives events, A does not", seenB.includes("proposals.updated") && !seenA.includes("proposals.updated"), { seenA, seenB })
  clearB()
  seenB.length = 0
  publishMaintAlert({ rung: 6 }, DIR_B)
  check("no emitter left: a maint.alert reaches nothing", seenB.length === 0, seenB)
}

// --- 6. recording: on while any enabled instance lives ---------------------------------------
console.log("\n-- recording --")
{
  check("no live instance: recording off", workbenchRecording() === false)
  const onA = { value: true }
  const onB = { value: true }
  const entry = (on: { value: boolean }): LiveWorkbench => ({ enabled: () => on.value })
  const relA = registerWorkbench(entry(onA))
  const relB = registerWorkbench(entry(onB))
  check("two enabled instances: recording on", workbenchRecording() === true)
  relA()
  check("one closes, the other lives: recording stays on", workbenchRecording() === true)
  relB()
  check("the last closes: recording off", workbenchRecording() === false)
  const relOff = registerWorkbench(entry({ value: false }))
  check("a switch-off instance does not turn recording on", workbenchRecording() === false)
  relOff()
}

// --- 7. the finalizer path: registerMaintenance with no context fields still answers ------------
console.log("\n-- disabled registration touches nothing else --")
{
  releaseMaintenance("")
  await Effect.runPromise(registerMaintenance({} as never, { stuck: { mode: "off" } } as never, () => false).pipe(Effect.scoped))
  check("disabled with an empty context: no watcher, no throw", maintProviderOf("") === undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
