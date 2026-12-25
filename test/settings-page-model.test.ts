/**
 * Settings page view-model (gui/settings-model.ts): groups cover every schema row once, search entries use
 * the row path as id, origin badges, overrides and migrate scope, read-only rules, reference validation, draft
 * parsing, secret summaries, the pending/confirm state machine (no nonce in its state), the one-time banner, and
 * credential/callback rows that never carry a value. Run: bun test/settings-page-model.test.ts
 */
import { settingsSchemaEntries } from "../core/settings-schema.js"
import { isReferenceText } from "../core/settings.js"
import {
  appliesNote,
  badgeFor,
  callbackCreateInput,
  callbackNameProblem,
  callbackRows,
  canConfirm,
  classifyReference,
  controlOf,
  credRows,
  diffLines,
  draftOf,
  entryChange,
  errorOf,
  groupOf,
  groupSettings,
  IDLE,
  isRpcUnavailable,
  MODULE_UI_NOTICE,
  isKeyedSecret,
  isRetryable,
  migrateBannerVisible,
  migrateScopeFor,
  overrideNote,
  parseDraft,
  pendingOf,
  reducePending,
  readOnlyOf,
  searchEntries,
  secretEntries,
  secretSummary,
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
const row = (path: string): SettingRow => {
  const found = rows.find((item) => item.path === path)
  if (!found) throw new Error(`no schema row ${path}`)
  return found
}

console.log("groups and search")
{
  const groups = groupSettings(rows)
  const grouped = groups.flatMap((group) => group.rows.map((item) => item.path))
  check("every schema row is in exactly one group", grouped.length === rows.length && new Set(grouped).size === rows.length, {
    grouped: grouped.length,
    rows: rows.length,
  })
  check("groups come in GROUPS order without empty groups", groups.every((group) => group.rows.length > 0) && groups[0]?.id === "overview")
  check("modules rows are the overview", groupOf(row("modules.redact")) === "overview")
  check("plan rows are plan", groupOf(row("plan.minSteps")) === "plan")
  check("swarm tiers are swarm", groupOf(row("swarm.tiers.deep")) === "swarm")
  check("advisor.model is an agent model", groupOf(row("advisor.model")) === "agents")
  check("advisor.learn keys are memory", groupOf(row("advisor.learn.enabled")) === "memory")
  check("cred keys are secrets", groupOf(row("cred.kdbx.password")) === "secrets")
  check("events keys are automations", groupOf(row("events.server.url")) === "automations")
  check("voice keys are voice", groupOf(row("voice.call.prompt")) === "voice")
  check("a retired key is in the retired group", groupOf(row("cred.mobile.allowTyped")) === "advanced")

  const search = searchEntries(rows)
  check("one search entry per row, id = path", search.length === rows.length && search.every((entry, index) => entry.id === rows[index]!.path))
  check("search ids are unique", new Set(search.map((entry) => entry.id)).size === search.length)
  check("search entry has a description when the schema has one", search.some((entry) => entry.description !== undefined))
}

console.log("origin badges and overrides")
{
  check("default badge", badgeFor("default").label === "default" && badgeFor(undefined).tone === "default")
  check("global opencode.json badge", badgeFor("opencode.json (global)").label === "global")
  check("project opencode.json badge", badgeFor("project opencode.json").label === "project")
  check("OPENCODE_CONFIG badge", badgeFor("OPENCODE_CONFIG").label === "OPENCODE_CONFIG")
  check("inline badge for OPENCODE_CONFIG_CONTENT", badgeFor("OPENCODE_CONFIG_CONTENT").label === "inline")
  check("managed badge", badgeFor("managed config").tone === "managed")
  check("deprecated badge", badgeFor("opencode-apex.jsonc (deprecated)").tone === "deprecated")
  check("unknown origin is shown as it is", badgeFor("something else").label === "something else")
  check("no override note without overriddenBy", overrideNote({}) === undefined)
  check("override note names the winning file", overrideNote({ overriddenBy: "/p/.opencode/opencode-apex.jsonc" }) === "overridden by /p/.opencode/opencode-apex.jsonc (deprecated)")
  const deprecated = { global: "/g/opencode-apex.jsonc", local: "/p/.opencode/opencode-apex.jsonc" }
  check("migrate scope: local file goes to project", migrateScopeFor({ overriddenBy: deprecated.local }, deprecated) === "project")
  check("migrate scope: global file goes to global", migrateScopeFor({ overriddenBy: deprecated.global }, deprecated) === "global")
}

console.log("read-only, controls and drafts")
{
  check("schema sensitive key is read-only in project scope", readOnlyOf(row("redact.key"), "project").readOnly === true)
  const sensitive = readOnlyOf({ sensitive: true }, "project")
  check("sensitive key in project scope has a reason", sensitive.readOnly && sensitive.reason === "sensitive: global scope only")
  check("sensitive key in global scope is editable", readOnlyOf({ sensitive: true }, "global").readOnly === false)
  check("backend read-only wins with its reason", readOnlyOf({ readOnly: true, readOnlyReason: "managed config is read-only", sensitive: false }, "global").reason === "managed config is read-only")
  check("boolean uses a switch", controlOf(row("modules.redact")) === "switch")
  check("enum uses a select", controlOf(row("redact.mode")) === "select")
  check("string uses a text input", controlOf(row("redact.prefix")) === "text")
  check("secret uses a reference input", controlOf(row("redact.key")) === "reference")
  check("array uses a list input", controlOf(row("redact.patterns")) === "list")
  check("secret draft never shows a value", draftOf({ secret: true, value: { set: true, kind: "literal" }, default: null }) === "")
  check("array draft is comma separated", draftOf({ secret: false, value: ["a", "b"], default: [] }) === "a, b")
  check("default draft when the value is missing", draftOf({ secret: false, value: undefined, default: 3 }) === "3")
}

console.log("reference validation")
{
  for (const ok of ["env:TOKEN", "{env:TOKEN}", "${TOKEN}", "file:/run/secrets/x", "{file:/run/secrets/x}", "Bearer ${TOKEN}", "Basic {env:PASS}"]) {
    check(`reference accepted: ${ok}`, classifyReference(ok).kind === "reference")
  }
  check("empty clears", classifyReference("  ").kind === "clear")
  for (const bad of ["hunter2", "Bearer abc123", "env:", "{env:TOKEN"]) {
    check(`literal refused: ${bad}`, classifyReference(bad).kind === "invalid")
  }
  const refused = parseDraft(row("redact.key"), "literal-key-material")
  check("parseDraft refuses a literal for a secret key", refused.ok === false)
  const cleared = parseDraft(row("redact.key"), "")
  check("parseDraft turns an empty secret into null (clear)", cleared.ok && cleared.value === null)
  check("refused messages carry no value", refused.ok === false && !refused.message.includes("literal-key-material"))
}

console.log("reference pattern is the backend's own (core/settings-reference.ts)")
{
  const samples = [
    "env:TOKEN", "{env:TOKEN}", "${TOKEN}", "file:/run/secrets/x", "{file:/run/secrets/x}",
    "Bearer ${TOKEN}", "Basic {env:PASS}", "Token env:T", "Bearer file:/run/t", "Basic file:/a b",
    "Digest ${X}", "bearer ${X}", "env:TOKEN extra", "${A}${B}", "{env:}", "file:", "Bearer", "hunter2", "Bearer abc123", "{file:/a}{file:/b}",
  ]
  const differing = samples.filter((text) => (classifyReference(text).kind === "reference") !== isReferenceText(text))
  check("client and backend agree on every sample", differing.length === 0, differing)
  check("Bearer, Basic and Token forms are references", ["Bearer ${T}", "Basic {env:P}", "Token env:T"].every((text) => classifyReference(text).kind === "reference"))
  check("an unknown scheme is refused", classifyReference("Digest ${X}").kind === "invalid")
}

console.log("per-value edits of keyed secrets")
{
  const summary = {
    set: true,
    kind: "literal",
    entries: [
      { path: "srv.headers.Authorization", key: ["srv", "headers", "Authorization"], kind: "reference", reference: "Bearer ${T}" },
      { path: "srv.environment.API_KEY", key: ["srv", "environment", "API_KEY"], kind: "literal" },
    ],
  }
  const entries = secretEntries(summary)
  check("entries carry the key list, kind and reference (never a value)", entries.length === 2 && entries[0]?.key.join("/") === "srv/headers/Authorization" && entries[0]?.reference === "Bearer ${T}" && entries[1]?.kind === "literal" && entries[1]?.reference === undefined)
  check("an old-style summary entry without `key` falls back to the path", secretEntries({ entries: [{ path: "Authorization", kind: "reference" }] })[0]?.key[0] === "Authorization")
  check("a scalar summary has no entries", secretEntries({ set: true, kind: "reference", reference: "env:X" }).length === 0 && secretEntries(undefined).length === 0)
  check("headers and mcp are keyed secrets, redact.key is not", isKeyedSecret(row("browser.headers")) && isKeyedSecret(row("extras.mcp")) && !isKeyedSecret(row("redact.key")))
  const change = entryChange("browser.headers", ["Authorization"], "Bearer ${T}")
  check("a reference becomes a keyed change", change?.path === "browser.headers" && change.key[0] === "Authorization" && change.value === "Bearer ${T}")
  check("empty text clears that one value (null)", entryChange("browser.headers", ["Authorization"], "  ")?.value === null)
  check("a literal makes no change", entryChange("browser.headers", ["Authorization"], "Bearer abc123") === undefined)
}

console.log("draft parsing")
{
  const number = row("plan.minSteps")
  check("number parses", parseDraft(number, "6").ok && (parseDraft(number, "6") as { value: unknown }).value === 6)
  check("number rejects text", parseDraft(number, "six").ok === false)
  const bounded = { type: "number" as const, min: 1, max: 10, secret: false }
  check("number below min is refused", parseDraft(bounded, "0").ok === false)
  check("number above max is refused", parseDraft(bounded, "11").ok === false)
  check("empty number resets to default (null)", (parseDraft(number, "") as { value: unknown }).value === null)
  const enumRow = { type: "enum" as const, values: ["strict", "warn"], secret: false }
  check("enum accepts a listed value", parseDraft(enumRow, "warn").ok)
  check("enum refuses an unlisted value", parseDraft(enumRow, "loud").ok === false)
  const list = { type: "array" as const, secret: false }
  check("array splits on commas", (parseDraft(list, "a, b ,,c") as { value: unknown }).value !== undefined && JSON.stringify((parseDraft(list, "a, b ,,c") as { value: unknown }).value) === '["a","b","c"]')
  check("array accepts JSON", JSON.stringify((parseDraft(list, '["x"]') as { value: unknown }).value) === '["x"]')
  check("array refuses JSON that is not an array", parseDraft(list, '{"a":1}').ok === false)
  const record = { type: "record" as const, secret: false }
  check("record refuses an array", parseDraft(record, "[1]").ok === false)
  check("record refuses broken JSON", parseDraft(record, "{").ok === false)
}

console.log("secret summaries and applies")
{
  check("unset secret", secretSummary({ set: false, kind: "unset" }) === "not set")
  check("reference secret shows its reference", secretSummary({ set: true, kind: "reference", reference: "env:TOKEN" }) === "reference: env:TOKEN")
  check("literal secret never shows a value", !secretSummary({ set: true, kind: "literal" }).includes("hunter2"))
  check("object secret lists paths only", secretSummary({ set: true, kind: "reference", entries: [{ path: "Authorization", kind: "reference", reference: "Bearer ${T}" }] }).startsWith("Authorization: "))
  check("applies reload note", appliesNote("reload") === "applies by itself" && appliesNote("command") === "run opencode reload")
  check("applies restart note", appliesNote("restart") === "restart the OpenCode service")
  check("no applies note when unknown", appliesNote(undefined) === "")
}

console.log("pending and confirm")
{
  check("error reply is read", errorOf({ error: "invalid", code: "invalid" })?.code === "invalid")
  check("conflict is flagged", errorOf({ error: "changed", code: "conflict" })?.conflict === true)
  check("accepted reply is not an error", errorOf({ status: "accepted" }) === undefined)
  const reply = { status: "pending", pending: { pendingID: "p1", nonce: "SECRET-NONCE", expiresAt: 5000, changes: [{ path: "guard.mode", from: "enforce", to: "report", sensitive: true, applies: "reload" }] } }
  const review = pendingOf(reply)
  check("pending review carries the pending ID", review?.pendingID === "p1" && review.expiresAt === 5000)
  check("pending review never carries the nonce", review !== undefined && !JSON.stringify(review).includes("SECRET-NONCE"))
  check("diff line shows from and to", diffLines(review?.changes ?? [])[0] === "guard.mode: enforce → report")

  let state = reducePending(IDLE, { type: "pending", pendingID: "p1", expiresAt: 5000 })
  check("pending moves idle to review", state.phase === "review")
  check("state keeps no nonce", !JSON.stringify(state).includes("nonce"))
  check("confirm allowed before expiry", canConfirm(state, 4000))
  check("confirm refused after expiry", !canConfirm(state, 5000))
  state = reducePending(state, { type: "confirm" })
  check("confirm moves review to confirming", state.phase === "confirming")
  check("a second confirm does nothing", reducePending(state, { type: "confirm" }) === state)
  check("a new pending never moves a confirming change", reducePending(state, { type: "pending", pendingID: "p2", expiresAt: 9000 }) === state)
  state = reducePending(state, { type: "confirmed" })
  check("confirmed moves to accepted", state.phase === "accepted")

  const cancelled = reducePending(reducePending(IDLE, { type: "pending", pendingID: "p3", expiresAt: 1 }), { type: "cancel" })
  check("cancel moves review to cancelled", cancelled.phase === "cancelled")
  const failed = reducePending(reducePending(reducePending(IDLE, { type: "pending", pendingID: "p4", expiresAt: 1 }), { type: "confirm" }), { type: "failed", code: "expired" })
  check("failed keeps the code, not the nonce", failed.phase === "failed" && failed.code === "expired")
  check("dismiss returns to idle", reducePending(failed, { type: "dismiss" }).phase === "idle")

  // Retry: a failure after which the backend still holds the change goes back to review, with the same ID and expiry.
  const confirming = reducePending(reducePending(IDLE, { type: "pending", pendingID: "p5", expiresAt: 9000 }), { type: "confirm" })
  for (const code of ["conflict", "locked", "rpc", "unparsable", "no-entry"]) {
    const back = reducePending(confirming, { type: "failed", code })
    check(`retryable failure (${code}) returns to review with the same change`, isRetryable(code) && back.phase === "review" && back.pendingID === "p5" && back.expiresAt === 9000 && canConfirm(back, 1000), back)
  }
  const again = reducePending(reducePending(confirming, { type: "failed", code: "conflict" }), { type: "confirm" })
  check("after a retryable failure Confirm works again (confirming)", again.phase === "confirming")
  for (const code of ["unknown", "expired", "nonce", "create-entry"]) {
    const final = reducePending(confirming, { type: "failed", code })
    check(`final failure (${code}) stays failed and cannot be confirmed`, !isRetryable(code) && final.phase === "failed" && !canConfirm(final, 1000))
  }
  check("cancel from idle does nothing", reducePending(IDLE, { type: "cancel" }).phase === "idle")
}

console.log("apex-ui RPC not registered (modules.ui off)")
{
  check("rpc.unavailable (RPC not registered) is detected", isRpcUnavailable({ error: "RPC is unavailable: apex-ui", code: "rpc.unavailable" }))
  check("rpc.method_not_found is detected", isRpcUnavailable({ error: "Unknown RPC method: apex-ui.settings.get", code: "rpc.method_not_found" }))
  check("other errors are not", !isRpcUnavailable({ error: "x", code: "rpc" }) && !isRpcUnavailable({ error: "x", code: "conflict" }) && !isRpcUnavailable({ status: "accepted" }) && !isRpcUnavailable(undefined) && !isRpcUnavailable(null))
  check("the notice names modules.ui, opencode.json and the restart", MODULE_UI_NOTICE.includes("modules.ui") && MODULE_UI_NOTICE.includes("opencode.json") && MODULE_UI_NOTICE.includes("reload"))
}

console.log("banner, credentials and callbacks")
{
  check("banner hidden without deprecated files", !migrateBannerVisible({ global: null, local: null }, false))
  check("banner shown for a global deprecated file", migrateBannerVisible({ global: "/g/x.jsonc", local: null }, false))
  check("banner hidden once dismissed", !migrateBannerVisible({ global: "/g/x.jsonc", local: null }, true))
  check("banner hidden before settings.get answers", !migrateBannerVisible(undefined, false))

  const cred = credRows([
    { name: "github", kind: "token", username: "me", host: "api.github.com", url: "https://api.github.com/", hasPassword: true, value: "ghp_SHOULD_NOT_APPEAR", password: "hunter2" },
    { hasPassword: false },
  ])
  const dump = JSON.stringify(cred)
  check("credential rows keep metadata", cred.length === 1 && cred[0]?.host === "api.github.com" && cred[0]?.hasPassword === true)
  check("credential rows never carry a value or password", !dump.includes("ghp_SHOULD_NOT_APPEAR") && !dump.includes("hunter2") && !dump.includes("password\""))

  const callbacks = callbackRows([{ id: "cb1", name: "hooks", verify: "hmac", url: "https://x/cb1", pending: 2, createdAt: 1, secret: "CB_SECRET_VALUE" }])
  check("callback rows keep metadata", callbacks.length === 1 && callbacks[0]?.pending === 2)
  check("callback rows never carry the secret", !JSON.stringify(callbacks).includes("CB_SECRET_VALUE"))
  check("callback name is required", callbackNameProblem("   ") === "name is required" && callbackNameProblem("hooks") === undefined)
  check("callback create input is name only", JSON.stringify(callbackCreateInput(" hooks ")) === '{"name":"hooks"}')
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
