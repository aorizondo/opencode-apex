/**
 * Setup view of the machines panel (gui/machines-config-model.ts): parsing of machines.config.get (good, unknown and masked
 * shapes, read-only rules), the client-side checks that mirror the server's refusals, the staging payloads, the editing
 * helpers, the pending review flow (a refusal, a retryable failure, an expiry), and the words of every code in both
 * languages. Run: bun test/machines-config-model.test.ts
 */
import { MACHINES_CONFIG_GET_CODES, MACHINES_CONFIG_STAGE_CODES, MACHINES_CRED_ASK_CODES } from "../rpc-ui.js"
import {
  PROBLEM_CODES,
  REFUSAL_CODES,
  WARNING_CODES,
  addStep,
  applyConfirm,
  confirmOutcomeOf,
  coveredBy,
  credPayload,
  credProblems,
  environmentPayload,
  environmentProblems,
  environmentRemovePayload,
  addArg,
  addVar,
  flowKey,
  moveArg,
  removeArg,
  moveStep,
  needsWildcardConfirm,
  newEnvironment,
  newProvider,
  openReview,
  parseView,
  pressCancel,
  pressConfirm,
  problemKey,
  providerPayload,
  providerProblems,
  providerRemovePayload,
  providerValue,
  providerWriteProblems,
  isDoorCredential,
  isSecretForm,
  literalSecretKeys,
  replacementCancels,
  sameContent,
  stagingBlocked,
  refusalKey,
  refusalLine,
  fieldLabel,
  REASON_CODES,
  SUBJECT_REASONS,
  removeEnvironmentProblems,
  removeProviderProblems,
  removeStep,
  reviewOf,
  secondsLeft,
  selectAll,
  selectVar,
  setArgv,
  setHttp,
  stageOutcomeOf,
  textOfValue,
  valueFromText,
  warningKey,
  warningsOf,
  writesBlocked,
  type EnvDraft,
  type ProviderDraft,
  type StepDraft,
} from "../gui/machines-config-model.js"
import { IDLE, canConfirm, type PendingState } from "../gui/settings-model.js"
import { EN, ES, say } from "../gui/machines-config-text.js"
import { MACHINES_EDIT_REASONS } from "../core/machines-edit.js"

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
/** JSON with sorted keys: two objects with the same content compare equal whatever their key order. */
const canon = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => (item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item))
const codesOf = (problems: { code: string }[]): string[] => problems.map((problem) => problem.code)

const exec = (...argv: string[]): StepDraft => ({ kind: "exec", argv, method: "", url: "", raw: { exec: argv } })
const withCreate = (name: string, steps: StepDraft[]): ProviderDraft => ({ ...newProvider(name), phases: { ...newProvider(name).phases, create: steps } })
const KNOWN = { isNew: false, providers: ["local"] }

// --- Parsing ---------------------------------------------------------------------------------------------------------------
console.log("## parsing machines.config.get")
const view = {
  providers: {
    local: {
      create: { exec: ["make", "vm"] },
      connect: [{ exec: ["ssh", "x"] }, { http: { url: "https://h/x", method: "POST" } }],
      destroy: { exec: ["rm"] },
      vars: { region: "eu" },
      onlineTimeoutMs: 1000,
    },
    odd: { create: 42 },
    masked: { create: { http: { url: "https://h", headers: { Authorization: "[masked]" } } } },
    ownp: { create: { exec: ["a"] } },
  },
  environments: { box: { provider: "local", vars: { size: "s" } }, weird: "nope" },
  credMachines: { box: ["TOKEN"], other: "*" },
  credVars: ["TOKEN", "SIZE"],
  credNames: ["gh"],
  recorded: ["box"],
  busy: false,
  personal: ["machines.providers.ownp"],
}
const model = parseView(view)
check("a reply that is not an object parses to nothing", parseView(undefined) === undefined && parseView("x") === undefined)
check("providers are listed by name", model?.providers.map((entry) => entry.name).join(",") === "local,masked,odd,ownp", model?.providers.map((entry) => entry.name))
const local = model?.providers.find((entry) => entry.name === "local")
check("a provider is read-only while another holds a literal secret", local?.readOnly === "locked" && model?.lockedBy.join() === "masked")
check("a single step reads as one, a list as many", local?.draft.shapes.create === "one" && local?.draft.shapes.connect === "many" && local?.draft.shapes.suspend === "none")
check("phases read their steps", local?.draft.phases.connect.length === 2 && local?.draft.phases.connect[1]?.kind === "http" && local?.draft.phases.connect[1]?.url === "https://h/x")
check("variables read as a table", JSON.stringify(local?.draft.vars) === JSON.stringify([{ key: "region", value: "eu" }]))
check("keys the panel does not edit are kept", JSON.stringify(local?.draft.extra) === JSON.stringify({ onlineTimeoutMs: 1000 }))
check("a provider of an unknown shape is read-only, raw kept", model?.providers.find((entry) => entry.name === "odd")?.readOnly === "unknown")
check("a masked provider is read-only", model?.providers.find((entry) => entry.name === "masked")?.readOnly === "masked")
check("a personal provider is read-only", model?.providers.find((entry) => entry.name === "ownp")?.readOnly === "personal")
const box = model?.environments.find((entry) => entry.name === "box")
check("an environment reads its provider and variables", box?.draft.provider === "local" && box?.draft.vars[0]?.key === "size" && box?.readOnly === undefined)
check("an unknown environment is read-only", model?.environments.find((entry) => entry.name === "weird")?.readOnly === "unknown")
check("credentials list every machine once", model?.creds.map((entry) => entry.machine).join(",") === "box,other,weird", model?.creds.map((entry) => entry.machine))
check("a machine's variables read as names, '*' as all", JSON.stringify(model?.creds[0]?.sel) === JSON.stringify({ all: false, vars: ["TOKEN"] }) && model?.creds[1]?.sel.all === true)
check("busy is read", parseView({ busy: true })?.busy === true && writesBlocked(parseView({ busy: true }) as NonNullable<typeof model>) === "busy")
check("a provider round-trips: writing it back gives what was read", canon(providerValue(local?.draft as ProviderDraft)) === canon(view.providers.local))
check("coveredBy matches whole path segments", coveredBy("machines.providers.a", ["machines.providers"]) && !coveredBy("machines.providers.ab", ["machines.providers.a"]))

// --- Client-side checks ----------------------------------------------------------------------------------------------------
console.log("## checks before staging")
check("a name must match the pattern", codesOf(providerProblems(newProvider("Bad_name"), { isNew: true, providers: [] })).includes("name-invalid") && codesOf(providerProblems(newProvider("a"), { isNew: true, providers: [] })).includes("name-invalid"))
check("a new name that exists is taken", codesOf(providerProblems(newProvider("local"), { isNew: true, providers: ["local"] })).includes("name-taken"))
check("an existing name is not taken again", !codesOf(providerProblems(newProvider("local"), KNOWN)).includes("name-taken"))
check("more than 20 steps in a phase is refused", codesOf(providerProblems(withCreate("cloud", Array.from({ length: 21 }, () => exec("x"))), KNOWN)).includes("steps-max"))
check("exactly 20 steps are allowed", !codesOf(providerProblems(withCreate("cloud", Array.from({ length: 20 }, () => exec("x"))), KNOWN)).includes("steps-max"))
check("a blank command is a shape problem", codesOf(providerProblems(addStep(newProvider("cloud"), "create", "exec"), KNOWN)).includes("step-shape"))
check("a blank web request is a shape problem", codesOf(providerProblems(addStep(newProvider("cloud"), "connect", "http"), KNOWN)).includes("step-shape"))
check("an unknown step key is refused", codesOf(providerProblems(withCreate("cloud", [{ kind: "exec", argv: ["x"], method: "", url: "", raw: { exec: ["x"], shell: true } }]), KNOWN)).includes("step-keys"))
const headered = (headers: Record<string, string>): ProviderDraft =>
  withCreate("cloud", [{ kind: "http", argv: [], method: "GET", url: "https://x", raw: { http: { url: "https://x", headers } } }])
check("a literal Authorization header is refused", codesOf(providerProblems(headered({ Authorization: "Bearer abc" }), KNOWN)).includes("literal-secret"))
check("a header holding a stored credential is fine", !codesOf(providerProblems(headered({ Authorization: "Bearer {{cred.GH}}" }), KNOWN)).includes("literal-secret"))
check("an x-api-key header needs a template too", codesOf(providerProblems(headered({ "x-api-key": "abc" }), KNOWN)).includes("literal-secret") && !codesOf(providerProblems(headered({ "x-api-key": "{{env.KEY}}" }), KNOWN)).includes("literal-secret"))
check("a template root the steps do not know is refused", codesOf(providerProblems(withCreate("cloud", [exec("echo", "{{secret.x}}")]), KNOWN)).includes("template-root"))
check("a known template root is fine", !codesOf(providerProblems(withCreate("cloud", [exec("echo", "{{vars.region}}")]), KNOWN)).includes("template-root"))
check("a text over 4 KB is refused", codesOf(providerProblems(withCreate("cloud", [exec("x".repeat(4097))]), KNOWN)).includes("string-long"))
const withVars = (vars: { key: string; value: unknown }[]): ProviderDraft => ({ ...newProvider("cloud"), vars })
check("a variable needs a name", codesOf(providerProblems(withVars([{ key: " ", value: "a" }]), KNOWN)).includes("var-key"))
check("a variable named twice is refused", codesOf(providerProblems(withVars([{ key: "a", value: "1" }, { key: "a", value: "2" }]), KNOWN)).includes("var-duplicate"))
check("a valid provider has no problem", providerProblems(setArgv(addStep(newProvider("cloud"), "create", "exec"), "create", 0, ["make", "vm"]), { isNew: true, providers: [] }).length === 0)
check("an environment needs a provider that exists", codesOf(environmentProblems({ name: "box", provider: "nope", vars: [], extra: {} }, { isNew: true, providers: ["local"], environments: [], recorded: [] })).includes("provider-missing"))
check("a recorded machine keeps its provider", codesOf(environmentProblems({ name: "box", provider: "other", vars: [], extra: {} }, { isNew: false, providers: ["local", "other"], environments: ["box"], recorded: ["box"], previousProvider: "local" })).includes("provider-changed-recorded"))
check("a provider a recorded machine uses cannot be removed", removeProviderProblems("local", { environments: [{ name: "box", provider: "local" }], recorded: ["box"] }).map((problem) => problem.subject).join() === "box")
check("a provider a machine's setup still names cannot be removed (the server refuses it too)", JSON.stringify(removeProviderProblems("local", { environments: [{ name: "box", provider: "local" }], recorded: [] })) === '[{"code":"provider-named","subject":"box"}]')
check("a provider nothing names can be removed", removeProviderProblems("local", { environments: [{ name: "box", provider: "other" }], recorded: [] }).length === 0)
check("a recorded machine cannot be removed", removeEnvironmentProblems("box", ["box"]).map((problem) => problem.code).join() === "machine-recorded")
check("a variable that is not stored is refused", credProblems({ all: false, vars: ["NOPE"] }, ["TOKEN"]).map((problem) => problem.subject).join() === "NOPE")

// --- Staging payloads -------------------------------------------------------------------------------------------------------
console.log("## staging payloads")
check("a provider is staged with its name and its config value", canon(providerPayload(local?.draft as ProviderDraft)) === canon({ op: "provider.put", name: "local", value: view.providers.local }))
check("a provider removal names the provider", canon(providerRemovePayload("local")) === canon({ op: "provider.remove", name: "local" }))
check("an environment is staged with provider and variables", canon(environmentPayload({ name: "box", provider: "local", vars: [{ key: "size", value: "s" }], extra: {} })) === canon({ op: "environment.put", name: "box", value: { provider: "local", vars: { size: "s" } } }))
check("an environment removal names the machine", canon(environmentRemovePayload("box")) === canon({ op: "environment.remove", name: "box" }))
check("all variables stage as \"*\"", canon(credPayload("box", { all: true, vars: [] })) === canon({ op: "credMachines.put", name: "box", value: "*" }))
check("named variables stage sorted", canon(credPayload("box", { all: false, vars: ["TOKEN", "SIZE"] })) === canon({ op: "credMachines.put", name: "box", value: ["SIZE", "TOKEN"] }))
check("no variable removes the machine's entry", canon(credPayload("box", { all: false, vars: [] })) === canon({ op: "credMachines.remove", name: "box" }))
check("\"*\" needs its own confirmation", needsWildcardConfirm({ all: true, vars: [] }) && !needsWildcardConfirm({ all: false, vars: ["A"] }))

// Legacy form (the same fields at the top level) is still read.
const flat = stageOutcomeOf({ status: "pending", pendingID: "p2", nonce: "n2", expiresAt: 3000, changes: [] })
check("a flat pending reply is still read", flat.kind === "review" && flat.reply.pending !== undefined)
check("the refusal codes of the new config methods have words", REFUSAL_CODES.includes("no-ui") && REFUSAL_CODES.includes("unavailable") && refusalKey("no-ui") === "refusal.no-ui")

// --- Busy, kept, cancel, secrets, door, no changes ---------------------------------------------------------------------------
console.log("## busy, kept replies, cancel, secret forms")
check("every staging control is off while busy", stagingBlocked(parseView({ busy: true })) && stagingBlocked(undefined))
check("staging is on when idle and read", !stagingBlocked(parseView({ busy: false })))
const kept = confirmOutcomeOf({ error: "busy", code: "busy", kept: true })
check("a busy confirm reply says the change is kept", JSON.stringify(kept) === JSON.stringify({ kind: "failed", code: "busy", kept: true }))
const keptState = applyConfirm({ phase: "confirming", pendingID: "p1", expiresAt: 5000 }, kept)
check("kept true keeps the review and its id for another Confirm", keptState.phase === "review" && keptState.pendingID === "p1" && canConfirm(keptState, 1000) && flowKey(keptState, 1000) === "refusal.busy")
const dropped = applyConfirm({ phase: "confirming", pendingID: "p1", expiresAt: 5000 }, confirmOutcomeOf({ error: "in use", code: "conflict", kept: false }))
check("kept false ends the review (the draft stays with the editor)", dropped.phase === "failed" && flowKey(dropped, 1000) === "refusal.conflict")
check("a final refusal of every kept false code has a reason", ["conflict", "in-use", "invalid", "literal-secret", "unknown-provider", "unknown-var", "unavailable"].every((code) => flowKey(applyConfirm({ phase: "confirming", pendingID: "p", expiresAt: 5000 }, confirmOutcomeOf({ error: "x", code, kept: false })), 1000)?.startsWith("refusal.")))
check("an old code keeps its behaviour (nonce is final)", applyConfirm({ phase: "confirming", pendingID: "p", expiresAt: 5000 }, confirmOutcomeOf({ error: "x", code: "nonce" })).phase === "failed")
check("a new stage cancels the review it replaces", replacementCancels({ pendingID: "p1" }) === "p1" && replacementCancels(undefined) === undefined)
check("a literal secret under a key is refused", JSON.stringify(literalSecretKeys({ Authorization: "abc" })) === '["Authorization"]')
check("env:NAME is not a secret form", !isSecretForm("env:NAME") && literalSecretKeys({ "x-api-key": "env:NAME" }).length === 1)
check("file:PATH is not a secret form", !isSecretForm("file:/etc/key") && literalSecretKeys({ token: "file:/x" }).length === 1)
check("a template with text around it is refused", !isSecretForm("abc {{cred.GH}}") && !isSecretForm("{{cred.GH}} extra"))
check("the three template forms are accepted", isSecretForm("{{cred.GH}}") && isSecretForm("{{env.KEY}}") && isSecretForm("{{env.KEY?}}"))
check("a scheme before a template is accepted", isSecretForm("Bearer {{cred.GH}}") && isSecretForm("Basic {{cred.GH}}") && isSecretForm("Token {{env.T}}"))
check("a scheme alone is refused", !isSecretForm("Bearer ") && literalSecretKeys({ Authorization: "Bearer " }).length === 1)
check("a scheme in lower case is accepted, as the server does", isSecretForm("token {{cred.GH}}") && isSecretForm("bearer {{env.T}}") && isSecretForm("BASIC {{cred.GH}}"))
check("an environment name with a space is not a secret form", !isSecretForm("{{env.MY KEY}}"))
check("password, cookie and x-auth keys are secret too", ["password", "cookie", "x-auth"].every((key) => literalSecretKeys({ [key]: "value" }).length === 1))
check("a JSON body is read too", JSON.stringify(literalSecretKeys({ json: { db: { password: "p" }, name: "ok" } })) === '["password"]')
check("a literal secret in an exec step's environment is refused", codesOf(providerProblems(withCreate("cloud", [{ kind: "exec", argv: ["x"], method: "", url: "", raw: { exec: ["x"], env: { API_TOKEN: "abc" } } }]), KNOWN)).includes("literal-secret"))
check("a template in an exec environment is fine", !codesOf(providerProblems(withCreate("cloud", [{ kind: "exec", argv: ["x"], method: "", url: "", raw: { exec: ["x"], env: { API_TOKEN: "{{cred.GH}}" } } }]), KNOWN)).includes("literal-secret"))
check("the door's credential is recognised, others are not", isDoorCredential("apex-machines-door") && !isDoorCredential("gh"))
const sameLocal = providerValue(local?.draft as ProviderDraft)
check("an unchanged draft has nothing to save", sameContent(sameLocal, providerValue(local?.draft as ProviderDraft)))
check("a changed draft has something to save", !sameContent(sameLocal, providerValue({ ...(local?.draft as ProviderDraft), vars: addVar([], "x", "1") })))

// --- Provider lock: one literal secret makes every provider read-only ---------------------------------------------------------
console.log("## provider lock")
const clean = parseView({ providers: { local: view.providers.local }, environments: { box: { provider: "local" } } })
check("no literal secret: providers stay writable", clean?.lockedBy.length === 0 && clean?.providers[0]?.readOnly === undefined && providerWriteProblems(clean as NonNullable<typeof clean>).length === 0)
const oneMasked = parseView({ providers: { local: view.providers.local, a: { create: { http: { url: "https://h", headers: { Authorization: "[masked]" } } } } }, environments: { box: { provider: "local" } } }) as NonNullable<typeof model>
check("a masked provider locks every provider", oneMasked.lockedBy.join() === "a" && oneMasked.providers.every((entry) => entry.readOnly !== undefined))
check("the write refusal names the provider holding the secret", JSON.stringify(providerWriteProblems(oneMasked)) === JSON.stringify([{ code: "providers-locked", subject: "a" }]))
check("environments stay editable while providers are locked", oneMasked.environments[0]?.readOnly === undefined && environmentProblems(oneMasked.environments[0]?.draft as EnvDraft, { isNew: false, providers: ["local"], environments: ["box"], recorded: [] }).length === 0)
check("a provider with its own reason keeps it", oneMasked.providers.find((entry) => entry.name === "a")?.readOnly === "masked")
const twoMasked = parseView({ providers: { b: { create: { http: { url: "https://h", headers: { Token: "[masked]" } } } }, c: { destroy: { http: { url: "https://h", headers: { Key: "[masked]" } } } } } }) as NonNullable<typeof model>
check("several literal secrets are all named", twoMasked.lockedBy.join() === "b,c" && providerWriteProblems(twoMasked)[0]?.subject === "b, c")
const personalMasked = parseView({ providers: { p: { create: { http: { url: "https://h", headers: { Key: "[masked]" } } } } }, personal: ["machines.providers.p"] }) as NonNullable<typeof model>
check("a personal masked provider still locks the others", personalMasked.providers[0]?.readOnly === "personal" && personalMasked.lockedBy.join() === "p")

// --- Arguments ----------------------------------------------------------------------------------------------------------------
console.log("## arguments")
const spaced = exec("sh", "-c", "hcloud server create --name x --type cx22")
check("an argument with spaces stays one argument", spaced.argv.length === 3 && spaced.argv[2] === "hcloud server create --name x --type cx22")
check("a command with spaces is no problem", codesOf(providerProblems(withCreate("cloud", [spaced]), KNOWN)).length === 0)
check("a command with spaces writes back as it was read", canon(providerValue(withCreate("cloud", [spaced]))) === canon({ create: { exec: ["sh", "-c", "hcloud server create --name x --type cx22"] } }))
const parsedSpaced = parseView({ providers: { cloud: { create: { exec: ["sh", "-c", " a  b "] } } } })
check("a parsed command is written back unchanged", canon(providerValue(parsedSpaced?.providers[0]?.draft as ProviderDraft)) === canon({ create: { exec: ["sh", "-c", " a  b "] } }))
check("an empty argument is refused", codesOf(providerProblems(withCreate("cloud", [exec("make", "")]), KNOWN)).includes("arg-empty"))
check("an empty program is refused", codesOf(providerProblems(withCreate("cloud", [exec("")]), KNOWN)).includes("arg-empty"))
check("an argument is added at the end, blank", JSON.stringify(addArg(withCreate("cloud", [exec("make")]), "create", 0).phases.create[0]?.argv) === '["make",""]')
check("an argument is removed by its place", JSON.stringify(removeArg(withCreate("cloud", [exec("a", "b", "c")]), "create", 0, 1).phases.create[0]?.argv) === '["a","c"]')
check("an argument moves up and down", JSON.stringify(moveArg(withCreate("cloud", [exec("a", "b", "c")]), "create", 0, 2, -1).phases.create[0]?.argv) === '["a","c","b"]' && moveArg(withCreate("cloud", [exec("a")]), "create", 0, 0, -1).phases.create[0]?.argv.join() === "a")

// --- Editing ----------------------------------------------------------------------------------------------------------------
console.log("## editing")
let grown = newProvider("cloud")
for (let index = 0; index < 25; index++) grown = addStep(grown, "create", "exec")
check("a phase stops at 20 steps", grown.phases.create.length === 20)
const two = withCreate("cloud", [exec("a"), exec("b")])
check("a step moves up and down, and stops at the ends", moveStep(two, "create", 0, -1) === two && moveStep(two, "create", 0, 1).phases.create[0]?.argv[0] === "b")
check("a step can be removed", removeStep(two, "create", 0).phases.create.length === 1)
check("a web request takes method and address", setHttp(addStep(newProvider("c"), "connect", "http"), "connect", 0, "POST", "https://h").phases.connect[0]?.url === "https://h")
check("an untouched non-string value keeps its own value", valueFromText(5, "5") === 5 && valueFromText("a", "b") === "b" && textOfValue({ x: 1 }) === '{"x":1}')
check("a variable selection adds and removes names", JSON.stringify(selectVar({ all: false, vars: [] }, "B", true).vars) === '["B"]' && selectVar({ all: false, vars: ["B"] }, "B", false).vars.length === 0)
check("all variables replace the names, and back", selectAll({ all: false, vars: ["A"] }, true).all === true && selectAll({ all: true, vars: [] }, false).vars.length === 0)

// --- Staged reply and review flow -------------------------------------------------------------------------------------------
console.log("## pending flow")
const refused = stageOutcomeOf({ error: "in use", code: "in-use" })
check("a refusal keeps its code", refused.kind === "refused" && refused.code === "in-use")
check("a failed call answers without a review", stageOutcomeOf({ code: "rpc" }).kind === "refused" && stageOutcomeOf(undefined).kind === "unreadable")
check("an unregistered RPC is told apart", stageOutcomeOf({ code: "rpc.unavailable" }).kind === "unavailable")
// A refusal that names its field and reason: the line says which value and why, in both languages.
const atField = stageOutcomeOf({ error: "create step 2: an exec step has an unknown key: shell", code: "invalid", field: ["create", 1, "shell"], reason: "unknown-key" })
check("a refusal keeps its field and reason", atField.kind === "refused" && JSON.stringify(atField.field) === '["create",1,"shell"]' && atField.reason === "unknown-key", atField)
const enSay = (key: any, vars?: any) => say("en", key, vars)
const esSay = (key: any, vars?: any) => say("es", key, vars)
if (atField.kind === "refused") {
  const en = refusalLine(atField, enSay)
  const es = refusalLine(atField, esSay)
  check("the refusal line names the phase, the step and the key (English)", en === "Not saved: Create, step 2 › shell. This key is not one apex reads here.", en)
  check("the refusal line names the phase, the step and the key (Spanish)", es === "No se guardó: Crear, paso 2 › shell. Esta clave no es de las que apex lee aquí.", es)
}
const varLine = refusalLine({ code: "invalid", field: ["vars", "region"], reason: "string-long" }, enSay)
check("a variable's refusal names the variable", varLine.includes("variable region") && varLine.includes("4 KB"), varLine)
check("an http header's field skips the http word", fieldLabel(["destroy", 0, "http", "headers", "Authorization"], enSay) === "Destroy, step 1 › headers › Authorization", fieldLabel(["destroy", 0, "http", "headers", "Authorization"], enSay))
check("a command's program and argument are named", fieldLabel(["create", 0, "exec", 0], enSay) === "Create, step 1 › Program" && fieldLabel(["create", 0, "exec", 2], enSay) === "Create, step 1 › argument 2")
check("a template refusal quotes the template", refusalLine({ code: "invalid", field: ["create", 0, "exec", 1], reason: "template-root", subject: "secret.x" }, enSay).includes("{{secret.x}}"))
check("a reason with no field still says why", refusalLine({ code: "literal-secret", reason: "locked", subject: "p2" }, enSay) === "Not saved. The provider p2 holds a secret in plain text: move it to a stored credential in the config file first.")
check("a bare refusal falls back to the code's text", refusalLine({ code: "invalid" }, enSay) === EN["refusal.invalid"] && refusalLine({ code: "invalid", reason: "never-heard" }, enSay) === EN["refusal.invalid"])
check("a malformed field is dropped", (() => {
  const odd = stageOutcomeOf({ error: "x", code: "invalid", field: [{}], reason: 3 })
  return odd.kind === "refused" && odd.field === undefined && odd.reason === undefined
})())
check("the panel's reasons are the server's", [...REASON_CODES].sort().join() === [...MACHINES_EDIT_REASONS].sort().join())
check("an optional template ({{join?}}) has a known root", !codesOf(providerProblems(withCreate("cloud", [exec("x", "{{join?}}")]), KNOWN)).includes("template-root"))
for (const log of ["/tmp/{{binding.x}}.log", "/tmp/{{cred.X}}.log", "/tmp/{{env.X}}.log", "/tmp/{{join}}.log", "/tmp/{{join?}}.log"]) {
  check(`a command's log ${log} is refused before staging`, codesOf(providerProblems(withCreate("cloud", [{ kind: "exec", argv: ["x"], method: "", url: "", raw: { exec: ["x"], log } }]), KNOWN)).includes("log-template"))
}
check("a command's log with {{name}} is fine", !codesOf(providerProblems(withCreate("cloud", [{ kind: "exec", argv: ["x"], method: "", url: "", raw: { exec: ["x"], log: "/tmp/x-{{name}}.log" } }]), KNOWN)).includes("log-template"))
check("a reason whose subject was left out reads without it", (() => {
  const en = refusalLine({ code: "invalid", field: ["create", 0, "exec", 1], reason: "template-root" }, enSay)
  const es = refusalLine({ code: "unknown-provider", field: ["provider"], reason: "unknown-provider" }, esSay)
  return en === "Not saved: Create, step 1 › argument 1. A template there is not one the steps know." && es === "No se guardó: proveedor. Ningún proveedor tiene ese nombre." && !en.includes("{")
})())
// The in-use refusals say what uses it and what to do, the same words as the panel's own check before staging.
for (const [reason, problem] of [["provider-named", "provider-named"], ["provider-recorded", "provider-in-use"], ["machine-recorded", "machine-recorded"]] as const) {
  for (const [lang, sayIn] of [["en", enSay], ["es", esSay]] as const) {
    const line = refusalLine({ code: "in-use", reason, subject: "demo1" }, sayIn)
    const own = sayIn(`problem.${problem}`, { subject: "demo1" })
    check(`in-use ${reason} (${lang}): names demo1 and reads as the panel's own check`, line.includes("demo1") && line.endsWith(own) && line !== own, { line, own })
    const bare = refusalLine({ code: "in-use", reason }, sayIn)
    check(`in-use ${reason} without a subject (${lang}) reads without it`, !bare.includes("{") && !bare.includes("demo1"), bare)
  }
}
check("provider-named reads true in English", refusalLine({ code: "in-use", reason: "provider-named", subject: "demo1" }, enSay) === "Not saved. The machine demo1 is set up with this provider. Give it another provider, or remove it from the Machines list first.")
check("provider-named reads true in Spanish", refusalLine({ code: "in-use", reason: "provider-named", subject: "demo1" }, esSay) === "No se guardó. La máquina demo1 está configurada con este proveedor. Dale otro proveedor o quítala antes de la lista Máquinas.")
check("a recorded machine's provider change reads as the panel's own check", refusalLine({ code: "in-use", field: ["provider"], reason: "in-use" }, enSay).endsWith(EN["problem.provider-changed-recorded"]) && refusalLine({ code: "in-use", field: ["provider"], reason: "in-use" }, esSay).endsWith(ES["problem.provider-changed-recorded"]))
check("a log refusal names the field in both languages", refusalLine({ code: "invalid", field: ["connect", 0, "log"], reason: "log-template" }, enSay).startsWith("Not saved: Connect, step 1 › log.") && refusalLine({ code: "invalid", field: ["connect", 0, "log"], reason: "log-template" }, esSay).startsWith("No se guardó: Conectar, paso 1 › log."))
check("an http step's timeoutMs is a known key", !codesOf(providerProblems(withCreate("cloud", [{ kind: "http", argv: [], method: "", url: "https://a.test", raw: { http: { url: "https://a.test", timeoutMs: 5000, expect: [200] } } }]), KNOWN)).includes("step-keys"))
// The server's reply is nested: pending holds the review, warnings sit beside it.
const staged = stageOutcomeOf({
  status: "pending",
  accepted: false,
  applies: "reload",
  pending: {
    pendingID: "p1",
    nonce: "n1",
    expiresAt: 2000,
    changes: [{ path: "machines.providers.x", from: null, to: { exec: ["x"] }, sensitive: false, applies: "reload" }],
  },
  warnings: [{ code: "wildcard" }, { code: "cred-missing", subject: "gh" }],
})
check("a nested pending reply is a review, its warnings beside it", staged.kind === "review" && staged.warnings.length === 2 && staged.warnings[1]?.subject === "gh")
const review = staged.kind === "review" ? reviewOf(staged.reply) : undefined
check("the review keeps the id and the nonce, and lists the change", review?.pendingID === "p1" && review.nonce === "n1" && review.lines.length === 1 && review.paths[0] === "machines.providers.x")
check("a reply without a nonce is no review", reviewOf({ pending: { pendingID: "p1", expiresAt: 1, changes: [] } }) === undefined)
check("warnings with no code are dropped", warningsOf([{ subject: "x" }, { code: "wildcard" }]).length === 1 && warningsOf(undefined).length === 0)

const open: PendingState = openReview(IDLE, review ?? { pendingID: "p1", nonce: "n1", expiresAt: 2000, lines: [], paths: [] })
check("a review opens in review, before its expiry", open.phase === "review" && flowKey(open, 1000) === undefined)
check("a review past its expiry says so", flowKey(open, 2500) === "flow.expired")
const confirming = pressConfirm(open, 1000)
check("Confirm moves the review to confirming", confirming.phase === "confirming" && flowKey(confirming, 1000) === "flow.confirming")
const retried = applyConfirm(confirming, confirmOutcomeOf({ error: "busy", code: "conflict" }))
check("a retryable failure keeps the review open and says why", retried.phase === "review" && flowKey(retried, 1000) === "refusal.conflict")
const refusedConfirm = applyConfirm(confirming, confirmOutcomeOf({ error: "bad nonce", code: "nonce" }))
check("a final failure ends the review", refusedConfirm.phase === "failed" && flowKey(refusedConfirm, 1000) === "flow.failed")
const expired = pressConfirm(open, 2500)
check("Confirm after the expiry fails the review as expired", expired.phase === "failed" && expired.code === "expired" && flowKey(expired, 2500) === "flow.expired")
check("an accepted confirm says saved", flowKey(applyConfirm(confirming, confirmOutcomeOf({ status: "ok" })), 1000) === "flow.saved")
check("Cancel says cancelled", pressCancel(open).phase === "cancelled" && flowKey(pressCancel(open), 1000) === "flow.cancelled")
check("seconds left never go negative", secondsLeft(2000, 1000) === 1 && secondsLeft(1000, 2000) === 0)
check("an idle flow says nothing", flowKey(IDLE, 1000) === undefined)

// --- Words -------------------------------------------------------------------------------------------------------------------
console.log("## words in both languages")
const coded = [
  ...REFUSAL_CODES.map((code) => refusalKey(code)),
  refusalKey("never-heard-of-it"),
  ...WARNING_CODES.map((code) => warningKey(code)),
  warningKey("never-heard-of-it"),
  ...PROBLEM_CODES.map((code) => problemKey(code)),
  ...REASON_CODES.map((code) => `reason.${code}`),
  ...SUBJECT_REASONS.map((code) => `reason.${code}.none`),
  "refusal.at",
  "refusal.because",
  "field.step",
  "field.arg",
  "field.provider",
  "flow.expired",
  "flow.retry",
  "flow.confirming",
  "flow.saved",
  "flow.cancelled",
  "flow.failed",
  "stepsCount.one",
  "stepsCount.other",
  "phase.create",
  "phase.connect",
  "phase.suspend",
  "phase.destroy",
  "phaseHelp.create",
  "phaseHelp.connect",
  "phaseHelp.suspend",
  "phaseHelp.destroy",
  "stepKind.exec",
  "stepKind.http",
]
const missing = coded.filter((key) => !(key in EN) || !(key in ES))
check("every code has a text in both languages", missing.length === 0, missing)
const contract = [...MACHINES_CONFIG_GET_CODES, ...MACHINES_CONFIG_STAGE_CODES, ...MACHINES_CRED_ASK_CODES]
const notListed = contract.filter((code) => !(REFUSAL_CODES as readonly string[]).includes(code))
check("every refusal of rpc-ui.ts is in the view's list", notListed.length === 0, notListed)
check("both catalogues have the same keys", Object.keys(EN).sort().join() === Object.keys(ES).sort().join())
check("Spanish is not English for any code", coded.every((key) => ES[key as keyof typeof ES] !== EN[key as keyof typeof EN]), coded.filter((key) => ES[key as keyof typeof ES] === EN[key as keyof typeof EN]))
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? "").sort()
check("placeholders agree in both languages", Object.keys(EN).every((key) => placeholders(EN[key as keyof typeof EN]).join() === placeholders(ES[key as keyof typeof ES]).join()))
check("the language is chosen by the locale", say("es", "confirm") === ES.confirm && say("en-US", "confirm") === EN.confirm)

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
