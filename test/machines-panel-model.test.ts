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
import { EN, ES, codeWordsOf, rowWordsOf, say } from "../gui/machines-text.js"
import { rowActions, rowLine, questionOpen } from "../gui/machines-model.js"

import {
  DOOR_RUNNING,
  VERSION_RE,
  actionNeedsConfirm,
  defaultDraft,
  detailFields,
  doorActionOf,
  doorLine,
  doorNeedsConfirm,
  doorOf,
  doorRefusalOf,
  optionsFor,
  outcomeLine,
  providerOptions,
  rowOf,
  updateAllLines,
  updateAllOf,
  versionCheck,
  withBusy,
  workingWord,
  type DetailDraft,
} from "../gui/machines-model.js"
import { MACHINES_ACT_CODES, MACHINES_DOOR_CODES, MACHINES_LIST_CODES, MACHINES_UPDATE_ALL_CODES, MACHINES_VERSION_RE } from "../rpc-ui.js"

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

console.log("12. the detail's options per phase")
{
  const fields = (phase: string, busy?: "up" | "suspend" | "update" | "destroy") => detailFields({ phase, busy })
  const configured = fields("configured")
  check("configured: the provider choice, no rejoin, no update", configured.provider && !configured.rejoin && !configured.update)
  const created = fields("created")
  check("created: the rejoin, no provider, no update", created.rejoin && !created.provider && !created.update)
  check("configured: no rejoin (the server refuses it there)", !configured.rejoin)
  const connected = fields("connected")
  check("connected: the update (version, force), no provider, no rejoin", connected.update && !connected.provider && !connected.rejoin)
  const suspended = fields("suspended")
  check("suspended: the rejoin, and it can come up", suspended.rejoin && !suspended.provider && !suspended.update)
  check("unrecorded: nothing to choose", !fields("unrecorded").rejoin && !fields("unrecorded").update)
  check("busy: nothing to choose", !fields("connected", "update").update)
  const draft = (over: Partial<DetailDraft> = {}): DetailDraft => ({ provider: "mock-b", rejoin: false, force: false, ...over })
  const sent = (r: ReturnType<typeof optionsFor>) => (r.ok ? JSON.stringify(r.options) : "refused")
  check("up on a configured machine sends its provider", sent(optionsFor("up", { phase: "configured" }, draft(), "")) === '{"provider":"mock-b"}')
  check("up on a created machine sends the rejoin when it is on", sent(optionsFor("up", { phase: "created" }, draft({ rejoin: true }), "")) === '{"rejoin":true}')
  check("up on a created machine sends nothing when the rejoin is off", sent(optionsFor("up", { phase: "created" }, draft(), "")) === "{}")
  check("update sends version and force", sent(optionsFor("update", { phase: "connected" }, draft({ force: true }), "1.2.3")) === '{"version":"1.2.3","force":true}')
  check("update with an empty version sends no version", sent(optionsFor("update", { phase: "connected" }, draft(), "")) === "{}")
  check("update with a bad version is refused", sent(optionsFor("update", { phase: "connected" }, draft(), "1.2")) === "refused")
  check("suspend sends no options", sent(optionsFor("suspend", { phase: "connected" }, draft({ force: true }), "")) === "{}")
  check("the draft starts from the environment's provider", defaultDraft({ name: "x", provider: "mock-b", phase: "configured" }, ["mock-a", "mock-b"]).provider === "mock-b")
  const choice = providerOptions({ provider: "mock-b" }, ["mock-a", "mock-b"])
  check("providers: the reply's list, the environment's one selected", choice.options.join() === "mock-a,mock-b" && choice.selected === "mock-b")
  check("providers: the row's own when the reply lists none", providerOptions({ provider: "p" }, []).options.join() === "p")
  check("providers: the first when the environment's is not listed", providerOptions({ provider: "zz" }, ["a", "b"]).selected === "a")
}

console.log("13. when an action asks first")
{
  check("a creating up asks (it can cost money)", actionNeedsConfirm("up", { phase: "configured" }, {}))
  check("an up on a created machine runs at once", !actionNeedsConfirm("up", { phase: "created" }, {}))
  check("a forced update asks (force stops running work)", actionNeedsConfirm("update", { phase: "connected" }, { force: true }))
  check("an update without force runs at once", !actionNeedsConfirm("update", { phase: "connected" }, { version: "1.2.3" }))
  check("suspend runs at once", !actionNeedsConfirm("suspend", { phase: "connected" }, {}))
}

console.log("14. one detail area at a time")
{
  const model = new MachinesModel()
  const a = { name: "a", provider: "p", phase: "configured" }
  const b = { name: "b", provider: "p", phase: "connected" }
  model.toggleDetail(a)
  check("pressing a row opens its detail", model.detail === "a")
  model.toggleDetail(b)
  check("opening another row closes the first", model.detail === "b")
  model.toggleDetail(b)
  check("pressing the open row again closes it", model.detail === undefined)
  model.toggleDetail(a)
  model.askAct("a", "up", { provider: "p" })
  model.toggleDetail(b)
  check("another detail drops a pending confirm", model.actAsk === undefined)
  check("a question on a row hides its buttons", questionOpen({ actAsk: { name: "a" } }, "a") && !questionOpen({ actAsk: { name: "a" } }, "b"))
}

console.log("15. versions")
{
  const versionOf = (text: string): string | undefined | "refused" => {
    const v = versionCheck(text)
    return v.ok ? v.version : "refused"
  }
  check("empty is the recommended version (no version sent)", versionOf("") === undefined)
  check("three numbers are a version", versionOf("1.2.3") === "1.2.3")
  check("spaces around are trimmed", versionOf("  2.0.1 ") === "2.0.1")
  check("two numbers are refused", versionOf("1.2") === "refused")
  check("a v prefix is refused", versionOf("v1.2.3") === "refused")
  check("a suffix is refused", versionOf("1.2.3-rc1") === "refused")
  check("the same pattern as the server's", VERSION_RE.source === MACHINES_VERSION_RE.source)
}

console.log("16. the door line")
{
  const en = (key: string, vars?: Record<string, string | number>) => say("en", key as never, vars)
  const es = (key: string, vars?: Record<string, string | number>) => say("es", key as never, vars)
  const running = doorOf({ ok: true, enabled: true, state: "running", publicUrl: "https://x.example", restarts: 2, open: false })
  check("running: state · address · restarts", running !== undefined && doorLine(running, en) === "running · https://x.example · 2 restarts")
  check("running in Spanish", running !== undefined && doorLine(running, es) === "en marcha · https://x.example · 2 reinicios")
  const stopped = doorOf({ ok: true, enabled: true, state: "stopped" })
  check("stopped with no address: says so", stopped !== undefined && doorLine(stopped, en) === "stopped · no public address")
  check("an unknown state is shown as the server says it", doorOf({ enabled: true, state: "warp" }) !== undefined && doorLine(doorOf({ enabled: true, state: "warp" }) as never, en) === "warp · no public address")
  check("the door is off: no line", doorOf({ ok: true, enabled: false, state: "stopped" }) === undefined)
  check("the stub (not-implemented): no line", doorOf({ error: "not implemented", code: "not-implemented" }) === undefined)
  check("a refusal: no line", doorOf({ ok: false, enabled: true, state: "stopped", code: "daemon" }) === undefined)
  check("no token or join string in the line", doorOf({ ok: true, enabled: true, state: "running", token: "SECRET", join: "SECRET" }) !== undefined && !JSON.stringify(doorOf({ ok: true, enabled: true, state: "running", token: "SECRET", join: "SECRET" })).includes("SECRET"))
  check("start asks, stop does not", doorNeedsConfirm("start") && !doorNeedsConfirm("stop"))
  check("a running door is stopped by its button", doorActionOf({ state: DOOR_RUNNING }) === "stop" && doorActionOf({ state: "stopped" }) === "start")
  check("a door coming up is stopped too; daemon-down is started", doorActionOf({ state: "starting" }) === "stop" && doorActionOf({ state: "daemon-down" }) === "start")
  const doorStates = ["stopped", "starting", "running", "restarting", "failed", "daemon-down"]
  check("every door state of the client has words, none shown raw", doorStates.every((s) => doorLine(doorOf({ enabled: true, state: s }) as never, en).split(" · ")[0] === en(`door.state.${s}`)))
  check("door off is no refusal line", doorRefusalOf({ ok: false, code: "door-off" }) === undefined)
  check("not-implemented is a refusal line", doorRefusalOf({ ok: false, code: "not-implemented" }) === "not-implemented")
  const m = new MachinesModel()
  m.applyDoor({ ok: false, enabled: true, code: "not-implemented" })
  check("the model: the door line is absent and the refusal kept", m.door === undefined && m.doorCode === "not-implemented")
  m.applyRead(m.startRead(), listReadOf({ enabled: false }))
  check("the module off clears the door", m.door === undefined && m.doorCode === "")
}

console.log("17. update all online: the summary")
{
  const en = (key: string, vars?: Record<string, string | number>) => say("en", key as never, vars)
  const es = (key: string, vars?: Record<string, string | number>) => say("es", key as never, vars)
  const reasonEn = (code: string) => codeWordsOf((key, vars) => say("en", key, vars), code)
  const reasonEs = (code: string) => codeWordsOf((key, vars) => say("es", key, vars), code)
  const result = updateAllOf({ ok: true, started: ["a", "b"], skipped: [{ name: "c", code: "busy" }] })
  const lines = updateAllLines(result, en, reasonEn)
  check("started names", lines[0] === "Started: a, b")
  check("a skipped name with its reason in words", lines[1] === "Skipped c: A change is already running on this machine.")
  check("a skipped name in Spanish", updateAllLines(result, es, reasonEs)[1] === "Omitida c: Ya hay un cambio en curso en esta máquina.")
  check("nothing started: says so", updateAllLines(updateAllOf({ ok: true, started: [], skipped: [] }), en, reasonEn).join() === "No machine was started.")
  check("a refusal: its line", updateAllLines(updateAllOf({ error: "x", code: "none-online" }), en, reasonEn).join() === "No machine is online to update.")
  check("a failed call: the rpc line", updateAllLines(updateAllOf(undefined), en, reasonEn).join() === "The apex server did not answer.")
}

console.log("18. the last outcome, the receives and the providers of a read")
{
  check("no outcome: no line", outcomeLine(undefined, (key, vars) => say("en", key as never, vars)) === undefined)
  const en = (key: string, vars?: Record<string, string | number>) => say("en", key as never, vars)
  check("an outcome with its version", outcomeLine({ action: "update", state: "ok", version: "0.2.2" }, en) === "Last action: Update worker, ok · worker 0.2.2")
  check("a failed outcome without a version", outcomeLine({ action: "up", state: "failed" }, en) === "Last action: Up, failed")
  const row = rowOf({ name: "a", provider: "p", phase: "created", lastOutcome: { action: "update", state: "ok", version: "0.2.2" }, receives: ["TOKEN_A", 3, ""] })
  check("the row keeps its outcome and the variable names", row?.lastOutcome?.version === "0.2.2" && row?.receives?.join() === "TOKEN_A")
  check("an outcome with an unknown action is dropped", rowOf({ name: "a", provider: "p", phase: "created", lastOutcome: { action: "reboot", state: "ok" } })?.lastOutcome === undefined)
  const read = listReadOf({ enabled: true, providers: ["mock-a", 1, ""], machines: [] })
  check("a read keeps the providers the reply lists", read.kind === "on" && read.providers.join() === "mock-a")
}

console.log("19. every refusal code has a text in both languages")
{
  const codes = [...new Set([...MACHINES_LIST_CODES, ...MACHINES_ACT_CODES, ...MACHINES_UPDATE_ALL_CODES, ...MACHINES_DOOR_CODES])]
  const missing = codes.filter((code) => !((`code.${code}` as never) in EN) || !((`code.${code}` as never) in ES) || (ES as Record<string, string>)[`code.${code}`] === "")
  check(`all ${codes.length} codes have EN and ES text`, missing.length === 0, missing)
  const en = (key: string, vars?: Record<string, string | number>) => say("en", key as never, vars)
  check("an unknown code falls back to the generic line that names it", codeWordsOf((key, vars) => say("en", key, vars), "warp-drive") === "The apex server refused it: warp-drive.")
  check("an unknown code in Spanish names it too", codeWordsOf((key, vars) => say("es", key, vars), "warp-drive") === "El servidor de apex lo rechazó: warp-drive.")
  check("a known code: its own text", codeWordsOf((key, vars) => say("en", key, vars), "not-implemented") === "Not available in this version of apex yet.")
  check("the outcome words exist in both", en("outcome.ok") === "ok" && say("es", "outcome.ok" as never) === "correcta")
}
console.log("20. the optimistic mark, the working word, the outcome that stays")
{
  const en = (key: string, vars?: Record<string, string | number>) => say("en", key as never, vars)
  const m = new MachinesModel()
  const base = { name: "a", provider: "p", phase: "suspended" }
  m.applyRead(m.startRead(), listReadOf({ enabled: true, machines: [base] }))
  const r0 = m.rows[0]!
  m.mark("a", "up")
  check("a click marks its row in the same draw", m.busyOf(r0) === "up")
  check("a marked row offers no buttons", rowActions(withBusy(r0, m.busyOf(r0)), false).length === 0)
  m.unmark("a")
  check("a refusal clears the mark: the buttons come back", m.busyOf(r0) === undefined && rowActions(withBusy(r0, undefined), false).join() === "up,destroy")
  m.mark("a", "up")
  m.applyRead(m.startRead(), listReadOf({ enabled: true, machines: [{ ...base, busy: "suspend" }] }))
  check("the server's busy action replaces the mark", m.busyOf(m.rows[0]!) === "suspend")
  check("a start that creates says creating", workingWord("up", "configured") === "working.create" && workingWord("up", "creating") === "working.create")
  check("a start of a suspended machine says starting", workingWord("up", "suspended") === "working.up")
  check("the working words exist in both languages", ["working.create", "working.up", "working.suspend", "working.update", "working.destroy", "forceHelp", "allWorking", "door.starting", "door.stopping"].every((k) => k in EN && k in ES))
  const outcome = { name: "a", provider: "p", phase: "connected", lastOutcome: { action: "up", state: "ok" } }
  const m2 = new MachinesModel()
  m2.applyRead(m2.startRead(), listReadOf({ enabled: true, machines: [outcome] }))
  m2.toggleDetail(m2.rows[0]!)
  m2.applyRead(m2.startRead(), listReadOf({ enabled: true, machines: [outcome] }))
  check("a list refresh that carries the outcome keeps it on the row", m2.rows[0]?.lastOutcome?.action === "up")
  check("the open detail stays open across a refresh", m2.detail === "a")
  check("the outcome line reads", outcomeLine(m2.rows[0]?.lastOutcome, en) === "Last action: Up, ok")
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
