/**
 * Settings pages (WORKBENCH.md W2): the pure logic behind the TUI page (client/tui-settings.tsx) and the model it shares
 * with the Desktop page (gui/settings-model.ts). Covers the list and its filter, the cursor, how a key is edited, typed
 * values, the outcome of a write (done, confirm, failure, restart note), the confirm state machine, and the reference
 * pattern copied from core/. No RPC, no Solid. Run: bun test/wb-settings-tui.test.ts
 */
import { settingsSchemaEntries } from "../core/settings-schema.js"
import { isReferenceText as coreIsReferenceText } from "../core/settings.js"
import {
  canConfirm,
  changeFor,
  editKindOf,
  filterRows,
  IDLE,
  isReferenceText,
  isRetryable,
  keyedChangeFor,
  listItems,
  moveCursor,
  nonceOf,
  outcomeOf,
  reducePending,
  restartNeededFor,
  restartNoteOf,
  rowLine,
  shownValue,
  type ListItem,
  type SettingRow,
} from "../gui/settings-model.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const rows = settingsSchemaEntries() as unknown as SettingRow[]
const find = (predicate: (row: SettingRow) => boolean, what: string): SettingRow => {
  const found = rows.find(predicate)
  if (!found) throw new Error(`no schema row for ${what}`)
  return found
}
/** A row shaped like a schema row, with the fields a test sets. */
const synthetic = (overrides: Partial<SettingRow>): SettingRow => ({ ...rows[0]!, ...overrides }) as SettingRow

const keysOf = (items: readonly ListItem[]) => items.flatMap((item) => (item.kind === "row" ? [item.row.path] : []))

console.log("reference pattern (copy of core/settings-reference.ts)")
{
  const samples = [
    "env:TOKEN",
    "{env:TOKEN}",
    "${TOKEN}",
    "file:/tmp/x",
    "{file:/tmp/x}",
    "Bearer env:TOKEN",
    "Basic {env:PASS}",
    "Token ${T}",
    "literal-secret",
    "env:",
    "Bearer literal",
    "file:",
    "{file:}",
    "${1BAD}",
  ]
  check("gui copy agrees with core on every sample", samples.every((text) => isReferenceText(text) === coreIsReferenceText(text)), samples.filter((text) => isReferenceText(text) !== coreIsReferenceText(text)))
  check("a literal is not a reference", !isReferenceText("hunter2"))
}

console.log("list and filter")
{
  const all = listItems(rows, "")
  const listed = keysOf(all)
  check("every schema key is listed once", listed.length === rows.length && new Set(listed).size === rows.length, { listed: listed.length, rows: rows.length })
  check("the list opens with a group heading", all[0]?.kind === "group")
  check("no heading is followed by another heading", all.every((item, i) => item.kind !== "group" || all[i + 1]?.kind === "row"))
  check("an empty query keeps every row", filterRows(rows, "   ").length === rows.length)

  check("the recall holdout key exists", rows.some((row) => row.path === "advisor.learn.recall.holdoutPct"))
  const recall = filterRows(rows, "RECALL")
  const expectRecall = rows.filter((row) => `${row.path} ${row.description} ${row.section}`.toLowerCase().includes("recall"))
  check("filter is case-insensitive and finds every recall key", recall.length === expectRecall.length && recall.length > 0, { recall: recall.length, expected: expectRecall.length })
  const both = filterRows(rows, "advisor holdout")
  check("every word must match", both.length > 0 && both.every((row) => `${row.path} ${row.description} ${row.section} ${row.type}`.toLowerCase().includes("holdout") || row.path.toLowerCase().includes("holdout")) && both.length < filterRows(rows, "advisor").length)
  check("a query with no match lists nothing", filterRows(rows, "zzz-no-such-key-zzz").length === 0)
  check("filtered list keeps headings only where keys remain", keysOf(listItems(rows, "holdout")).every((path) => path.toLowerCase().includes("holdout") || rows.some((row) => row.path === path && row.description.toLowerCase().includes("holdout"))))
}

console.log("cursor")
{
  const items = listItems(rows, "recall")
  const keys = keysOf(items)
  check("the filtered list has keys", keys.length > 1, keys.length)
  check("the first move lands on a key", moveCursor(items, undefined, 1) === keys[0])
  check("moving up from the first key stays on it", moveCursor(items, keys[0], -1) === keys[0])
  check("moving down from the last key stays on it", moveCursor(items, keys[keys.length - 1], 1) === keys[keys.length - 1])
  check("a step moves one key", moveCursor(items, keys[0], 1) === keys[1])
  check("a key that is no longer listed falls back to the first", moveCursor(items, "no.such.key", 0) === keys[0])
  check("no keys, no cursor", moveCursor([], undefined, 1) === undefined)
}

console.log("list lines")
{
  const restart = find((row) => row.requiresRestart === true, "a restart key")
  check("a restart key says so in its line", rowLine(restart).includes("restart"), rowLine(restart))
  check("a line carries the path and the shown value", rowLine(find((row) => !row.secret, "a plain key")).includes("= "))
  check("a read-only key says so", rowLine(synthetic({ readOnly: true, readOnlyReason: "managed config is read-only", origin: "managed config" })).includes("read-only"))
  const leaked = "SECRET_SHOULD_NOT_SHOW_1234"
  const secret = find((row) => row.secret && row.type !== "record", "a secret key")
  const line = rowLine({ ...secret, value: { kind: "literal", value: leaked } } as unknown as SettingRow)
  check("a literal secret never reaches the line", !line.includes(leaked), line)
  check("a secret shows its summary", shownValue({ ...secret, value: { kind: "reference", reference: "env:NAME_ONLY" } }).includes("env:NAME_ONLY"))
}

console.log("how a key is edited")
{
  const boolean = find((row) => row.type === "boolean" && !row.readOnly && !row.secret, "a boolean key")
  const kind = editKindOf(boolean, "global")
  check("a boolean is a choice on / off / default", kind.kind === "choice" && JSON.stringify(kind.options) === JSON.stringify([{ title: "on", value: true }, { title: "off", value: false }, { title: "default", value: null }]))

  const enumRow = find((row) => row.type === "enum" && !row.readOnly && !row.secret, "an enum key")
  const enumKind = editKindOf(enumRow, "global")
  check("an enum is a choice of its values and default", enumKind.kind === "choice" && enumKind.options.length === (enumRow.values?.length ?? 0) + 1)

  const number = synthetic({ type: "number", min: 1, max: 5, default: 2, value: 2, secret: false, readOnly: false, sensitive: false })
  const numberKind = editKindOf(number, "global")
  check("a number is a text draft with its bounds", numberKind.kind === "text" && numberKind.placeholder === "min 1, max 5" && numberKind.value === "2")

  const secretRow = find((row) => row.secret && row.type !== "record", "a secret key")
  const secretKind = editKindOf({ ...secretRow, readOnly: false, sensitive: true, readOnlyReason: undefined }, "global")
  check("a secret opens empty and takes references", secretKind.kind === "text" && secretKind.value === "" && secretKind.placeholder.includes("env:NAME"))

  const keyed = find((row) => row.secret && row.type === "record", "a keyed secret")
  check("a keyed secret edits its entries", editKindOf({ ...keyed, readOnly: false, readOnlyReason: undefined }, "global").kind === "keyed")

  const readOnly = editKindOf(synthetic({ readOnly: true, readOnlyReason: "managed config is read-only" }), "global")
  check("a read-only key says why and offers no edit", readOnly.kind === "readonly" && readOnly.reason === "managed config is read-only")

  const sensitive = find((row) => row.sensitive && !row.secret, "a sensitive key")
  const inProject = editKindOf({ ...sensitive, readOnly: false, readOnlyReason: undefined }, "project")
  check("a sensitive key is read-only in project scope", inProject.kind === "readonly" && inProject.reason === "sensitive: global scope only")
}

console.log("typed values")
{
  const base = synthetic({ readOnly: false, sensitive: false, secret: false })
  const num = { ...base, type: "number" as const, min: 1, max: 5, default: 2 }
  const ok3 = changeFor(num, "3")
  check("a number in bounds becomes a number", ok3.ok && ok3.change.value === 3)
  const high = changeFor(num, "9")
  check("a number above the maximum is refused", !high.ok && high.message === "maximum 5")
  const low = changeFor(num, "0")
  check("a number below the minimum is refused", !low.ok && low.message === "minimum 1")
  check("text that is not a number is refused", !changeFor(num, "two").ok)
  const cleared = changeFor(num, "")
  check("empty text resets the key (value null)", cleared.ok && cleared.change.value === null)

  const enumRow = { ...base, type: "enum" as const, values: ["alpha", "beta"], default: "alpha" }
  check("an enum takes one of its values", changeFor(enumRow, "beta").ok && changeFor(enumRow, "gamma").ok === false)
  check("an enum refusal lists the values", (() => {
    const refused = changeFor(enumRow, "gamma")
    return !refused.ok && refused.message === "one of alpha, beta"
  })())

  const list = { ...base, type: "array" as const, default: [] }
  const listed = changeFor(list, "one, two ,")
  check("a list splits on commas", listed.ok && JSON.stringify(listed.change.value) === JSON.stringify(["one", "two"]))
  check("a broken JSON list is refused", !changeFor(list, "[1,").ok)

  const secret = { ...base, type: "string" as const, secret: true, sensitive: true }
  const reference = changeFor(secret, "env:APEX_TEST_TOKEN")
  check("a secret takes a reference", reference.ok && reference.change.value === "env:APEX_TEST_TOKEN")
  const literal = changeFor(secret, "hunter2-LITERAL")
  check("a secret literal is refused", !literal.ok && literal.message.includes("references only"))
  check("a refused literal is never echoed", !literal.ok && !literal.message.includes("hunter2-LITERAL"))
  const removedSecret = changeFor(secret, "")
  check("an empty secret removes it", removedSecret.ok && removedSecret.change.value === null)

  const entry = keyedChangeFor("browser.headers", ["Authorization"], "env:API_KEY")
  check("a keyed entry takes a reference under its key", entry.ok && entry.change.path === "browser.headers" && JSON.stringify(entry.change.key) === '["Authorization"]' && entry.change.value === "env:API_KEY")
  const removed = keyedChangeFor("browser.headers", ["Authorization"], "")
  check("an empty keyed entry removes it", removed.ok && removed.change.value === null)
  check("a keyed literal is refused", !keyedChangeFor("browser.headers", ["Authorization"], "sk-live-LITERAL").ok)
  check("a keyed entry needs a name", !keyedChangeFor("browser.headers", [" "], "env:API_KEY").ok)
}

console.log("outcome of a write")
{
  const restartRow = find((row) => row.requiresRestart === true, "a restart key")
  const plainRow = find((row) => row.requiresRestart !== true, "a key without restart")

  const conflict = outcomeOf({ error: "the file changed on disk", code: "conflict" }, false)
  check("a failure keeps its code", conflict.kind === "error" && conflict.code === "conflict" && conflict.message === "the file changed on disk")
  check("a conflict is retryable, an expiry is not", isRetryable("conflict") && !isRetryable("expired"))

  const NONCE = "NONCE-VALUE-DO-NOT-LEAK"
  const pending = outcomeOf(
    {
      status: "pending",
      pending: {
        pendingID: "pend-1",
        nonce: NONCE,
        expiresAt: Date.now() + 60_000,
        changes: [{ path: "cred.kdbx.password", from: "default", to: "env:KDBX_PASSWORD", sensitive: true, applies: "reload" }],
      },
    },
    false,
  )
  check("a sensitive change asks for confirmation", pending.kind === "review" && pending.pendingID === "pend-1")
  check("the confirm lines name the key", pending.kind === "review" && pending.lines.length === 1 && pending.lines[0]!.startsWith("cred.kdbx.password"))
  check("the outcome never carries the nonce", !JSON.stringify(pending).includes(NONCE))
  check("the nonce is read from the reply", nonceOf({ pending: { nonce: NONCE } }) === NONCE && nonceOf({ status: "accepted" }) === undefined)

  const reloaded = outcomeOf({ status: "accepted", applies: "reload" }, false)
  check("a reload-only write says so", reloaded.kind === "done" && reloaded.message === "saved · applies by itself", reloaded)
  const restarted = outcomeOf({ status: "accepted", applies: "reload" }, true)
  check("the schema's restart need beats the reply", restarted.kind === "done" && restarted.message.includes("restart the OpenCode service"), restarted)
  const applied = outcomeOf({ status: "accepted", applies: "restart" }, false)
  check("a reply that says restart is a restart note", applied.kind === "done" && applied.message.includes("restart the OpenCode service"), applied)
  const plain = outcomeOf({ status: "accepted" }, false)
  check("a reply without applies is just saved", plain.kind === "done" && plain.message === "saved", plain)

  check("restartNoteOf names both states", restartNoteOf("reload") === "applies by itself" && restartNoteOf(undefined, true) === "restart the OpenCode service" && restartNoteOf(undefined) === "")
  check("a restart key is found by its path", restartNeededFor(rows, [restartRow.path]) === true && restartNeededFor(rows, [plainRow.path]) === false)
}

console.log("confirm path")
{
  const now = 1_000_000
  let state = reducePending(IDLE, { type: "pending", pendingID: "p1", expiresAt: now + 60_000 })
  check("a pending change opens the review", state.phase === "review" && state.pendingID === "p1")
  check("confirm is offered before expiry", canConfirm(state, now))
  check("confirm is not offered after expiry", !canConfirm(state, now + 60_001))
  state = reducePending(state, { type: "confirm" })
  check("confirm moves to confirming", state.phase === "confirming")
  state = reducePending(state, { type: "confirmed" })
  check("a confirmed change is accepted", state.phase === "accepted")

  const retry = reducePending(reducePending(IDLE, { type: "pending", pendingID: "p2", expiresAt: now + 60_000 }), { type: "confirm" })
  const back = reducePending(retry, { type: "failed", code: "conflict" })
  check("a retryable failure returns to review with the same change", back.phase === "review" && back.pendingID === "p2" && back.code === "conflict")
  const expired = reducePending(retry, { type: "failed", code: "expired" })
  check("an expired change is final", expired.phase === "failed" && expired.code === "expired")

  const cancelled = reducePending(reducePending(IDLE, { type: "pending", pendingID: "p3", expiresAt: now + 60_000 }), { type: "cancel" })
  check("cancel closes the review", cancelled.phase === "cancelled")
  check("a new pending change does not move a confirming one", reducePending(retry, { type: "pending", pendingID: "p9", expiresAt: now }).phase === "confirming")
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
