/**
 * The machines panel's model (gui/machines-model.ts): how a list read is read, which actions a phase allows, the pending
 * destroy and its expiry, and late answers that never overwrite newer ones.
 * Run: bun test/machines-panel-model.test.ts
 */
import {
  CONFIRM_TTL_MS,
  LIST_RETRY_MAX,
  MachinesModel,
  allowedActions,
  destroyPress,
  listReadOf,
  pendingNext,
  listRetrySeconds,
  pendingLive,
  pendingOf,
  pendingSecondsLeft,
  sortMachines,
} from "../gui/machines-model.js"
import { EN, ES, rowWordsOf, say } from "../gui/machines-text.js"
import { rowActions, rowLine, questionOpen } from "../gui/machines-model.js"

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

console.log("1. reading the list answer")
{
  check("enabled false is off", listReadOf({ enabled: false }).kind === "off")
  check("no answer is a failed read, not off", listReadOf(undefined).kind === "failed")
  check("a reply without enabled is a failed read", listReadOf({ machines: [] }).kind === "failed")
  check("a text is a failed read", listReadOf("off").kind === "failed")
  const on = listReadOf({
    enabled: true,
    confirmDestroy: true,
    machines: [
      { name: "build1", provider: "ssh-vm", phase: "connected", online: true, workerVersion: "0.2.2", busy: "suspend", lastError: "boom" },
      { provider: "ssh-vm", phase: "connected" },
      { name: "spare", provider: "ssh-vm", phase: "suspended", busy: "reboot" },
      { name: "x", provider: "p", phase: "created", binding: { token: "secret" }, join: "secret" },
    ],
  })
  check("enabled true is on, with confirmDestroy", on.kind === "on" && on.confirmDestroy === true)
  if (on.kind === "on") {
    check("a row without a name is dropped", on.machines.length === 3, on.machines)
    check("a busy value that is not an action is dropped", on.machines.find((row) => row.name === "spare")?.busy === undefined)
    check("the row keeps its version and error", on.machines[0]?.workerVersion === "0.2.2" && on.machines[0]?.lastError === "boom")
    check("an extra field (binding, join) never reaches the row", !JSON.stringify(on).includes("secret"))
  }
  check("missing confirmDestroy is false", listReadOf({ enabled: true, machines: [] }).kind === "on")
}

console.log("2. sorting")
{
  const rows = sortMachines([
    { name: "zeta", provider: "p", phase: "connected" },
    { name: "alpha", provider: "p", phase: "connected" },
    { name: "mid", provider: "p", phase: "connected" },
  ])
  check("sorted by name, A to Z", rows.map((row) => row.name).join(",") === "alpha,mid,zeta")
  check("the input is not reordered", rows.length === 3)
}

console.log("3. which actions a phase allows")
{
  const allowed = (phase: string, busy?: "up" | "suspend" | "update" | "destroy") => allowedActions({ phase, busy })
  check("configured: up only (first start creates it)", allowed("configured").join() === "up")
  check("creating: up only", allowed("creating").join() === "up")
  check("created: up and destroy", allowed("created").join() === "up,destroy")
  check("connected: suspend, update, destroy", allowed("connected").join() === "suspend,update,destroy")
  check("suspended: up and destroy", allowed("suspended").join() === "up,destroy")
  check("unrecorded: destroy only", allowed("unrecorded").join() === "destroy")
  check("an unknown phase offers nothing", allowed("warp").length === 0)
  check("a busy row offers nothing", allowed("connected", "suspend").length === 0)
}

console.log("4. the pending destroy and its expiry")
{
  const pending = pendingOf({ ok: true, pending: { id: "p1", name: "spare", provider: "ssh-vm", expiresAt: 1000 + CONFIRM_TTL_MS } })
  check("a pending answer is read", pending?.id === "p1" && pending.name === "spare")
  check("an answer without a pending is not one", pendingOf({ ok: true, name: "spare" }) === undefined && pendingOf({ ok: false, pending: { id: "p" } }) === undefined)
  check("a pending with missing fields is not one", pendingOf({ ok: true, pending: { id: "p", name: "spare" } }) === undefined)
  if (pending) {
    check("live before the expiry", pendingLive(pending, 1000))
    check("not live at the expiry", !pendingLive(pending, 1000 + CONFIRM_TTL_MS))
    check("seconds left: 120 at the start", pendingSecondsLeft(pending, 1000) === 120)
    check("seconds left never negative", pendingSecondsLeft(pending, 1000 + CONFIRM_TTL_MS + 5000) === 0)
  }
  const model = new MachinesModel()
  model.applyPending(model.startAct(), pending)
  check("an expired pending is dropped by expire()", model.expire(1000 + CONFIRM_TTL_MS) === true && model.pending === undefined)
  model.applyPending(model.startAct(), pending)
  check("a live pending is kept by expire()", model.expire(1000) === false && model.pending?.id === "p1")
}

console.log("5. late list answers never overwrite newer ones")
{
  const model = new MachinesModel()
  const older = model.startRead()
  const newer = model.startRead()
  check("the newer read is applied", model.applyRead(newer, listReadOf({ enabled: true, machines: [{ name: "new", provider: "p", phase: "connected" }] })))
  check("the older read, arriving late, is dropped", !model.applyRead(older, listReadOf({ enabled: true, machines: [{ name: "old", provider: "p", phase: "connected" }] })))
  check("the state is the newer one", model.rows.length === 1 && model.rows[0]?.name === "new", model.rows)
}

console.log("6. late action answers")
{
  const model = new MachinesModel()
  const first = model.startAct()
  const second = model.startAct()
  const pending = pendingOf({ ok: true, pending: { id: "p2", name: "spare", provider: "ssh-vm", expiresAt: 5 } })
  check("the newer action's answer is applied", model.applyPending(second, pending))
  check("an older action's answer, late, does not clear it", !model.applyPending(first, undefined) && model.pending?.id === "p2")
}

console.log("7. reads, states and the shown flag")
{
  const model = new MachinesModel()
  check("nothing is shown before any read", model.shown() === false && model.enabled === undefined)
  model.applyRead(model.startRead(), listReadOf({ enabled: true, confirmDestroy: true, machines: [{ name: "build1", provider: "p", phase: "connected" }] }))
  check("on: shown", model.shown() === true && model.confirmDestroy === true)
  model.applyRead(model.startRead(), listReadOf({ enabled: false }))
  check("off: not shown, rows cleared", model.shown() === false && model.rows.length === 0)
  model.applyRead(model.startRead(), listReadOf({ enabled: true, machines: [{ name: "build1", provider: "p", phase: "connected" }] }))
  model.applyRead(model.startRead(), listReadOf(undefined))
  check("a failed read keeps the last state and counts", model.shown() === true && model.rows.length === 1 && model.failures === 1)
  model.applyRead(model.startRead(), listReadOf({ enabled: true, machines: [] }))
  check("a good read clears the failure count", model.failures === 0)
  check("an error line from the server is kept", (model.applyRead(model.startRead(), listReadOf({ enabled: true, machines: [], error: "no manager" })), model.error === "no manager"))
  model.askDestroy("build1", "ssh-vm")
  check("the destroy ask names the row", model.asking?.name === "build1" && model.asking?.provider === "ssh-vm")
  model.cancelAsk()
  check("cancelling the ask clears it", model.asking === undefined)
  model.applyRead(model.startRead(), listReadOf({ enabled: false }))
  check("the module going off clears the ask and the pending destroy", model.asking === undefined && model.pending === undefined)
}

console.log("8. retries")
{
  check("first retry after 1 s, then doubling, capped at 15 s", listRetrySeconds(1) === 1 && listRetrySeconds(2) === 2 && listRetrySeconds(3) === 4 && listRetrySeconds(9) === 15)
  check("the cap of failed reads is 5", LIST_RETRY_MAX === 5)
}

console.log("9. one question for a destroy")
{
  check("setting on: Destroy sends the act at once (the pending row is the question)", destroyPress({ confirmDestroy: true, asked: false }) === "act")
  check("setting off: Destroy asks inline first", destroyPress({ confirmDestroy: false, asked: false }) === "ask")
  check("setting off: the inline Destroy then sends the act", destroyPress({ confirmDestroy: false, asked: true }) === "act")
  check("setting on, answer pending: the pending row shows the question", pendingNext(false) === "show")
  check("answered inline, the server still answers pending: confirm at once, no second question", pendingNext(true) === "confirm")
  const model = new MachinesModel()
  const seq = model.startAct()
  const pending = pendingOf({ ok: true, pending: { id: "p9", name: "spare", provider: "ssh-vm", expiresAt: 2000 } })
  model.applyPending(seq, pending)
  check("a pending row stays while it is live", model.expire(1999) === false && model.pending !== undefined)
  check("its 2 minutes passed: the row is dropped", model.expire(2000) === true && model.pending === undefined)
  check("seconds left count down to 0", pending !== undefined && pendingSecondsLeft(pending, 1500) === 1)
}

console.log("10. the row line: the version only when the server sent one")
{
  const words = { phase: (p: string) => `phase:${p}`, online: (o: boolean | undefined) => (o === undefined ? "unknown-online" : o ? "online" : "offline"), worker: (v: string) => `worker ${v}` }
  const online = { name: "build1", provider: "ssh-vm", phase: "connected", online: true, workerVersion: "0.2.2" }
  const offline = { name: "spare", provider: "ssh-vm", phase: "suspended", online: false }
  const never = { name: "fresh", provider: "mock", phase: "configured", online: false }
  check("online with a version: the version part is last", rowLine(online, words) === "phase:connected · ssh-vm · online · worker 0.2.2")
  check("not online, no version: no version part at all", rowLine(offline, words) === "phase:suspended · ssh-vm · offline")
  check("never started: no version part", rowLine(never, words) === "phase:configured · mock · offline")
  check("the version part is never 'unknown'", !rowLine(offline, words).includes("unknown") && !rowLine(never, words).includes("unknown"))
  check("the catalogue words: online reads en línea, with worker label", rowWordsOf(say.bind(null, "es")) !== undefined && rowLine(online, rowWordsOf((key, vars) => say("es", key, vars))) === "conectada · ssh-vm · en línea · worker 0.2.2")
  check("the catalogue words: not online, no version, English", rowLine(offline, rowWordsOf((key, vars) => say("en", key, vars))) === "suspended · ssh-vm · offline")
  check("the catalogue has no 'unknown' key left", !("unknown" in EN) && !("unknown" in ES))
}

console.log("11. the question replaces the machine's own buttons")
{
  const row = { phase: "connected" }
  check("no question: the phase's actions", rowActions(row, false).join() === "suspend,update,destroy")
  check("a question open: no action button at all", rowActions(row, true).length === 0)
  check("the question is for its machine only", questionOpen({ asking: { name: "build1" } }, "build1") && !questionOpen({ asking: { name: "build1" } }, "spare"))
  check("a pending row is a question too", questionOpen({ pending: { name: "spare" } }, "spare"))
  check("nothing open: no question", !questionOpen({}, "spare"))
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
