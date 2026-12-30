/**
 * The machines settings rules (core/machines-edit.ts): every refusal and every warning, the masking of the view, and the
 * literal-secret detection. Pure: no files, no store, no RPC.
 * Run: bun test/machines-edit.test.ts (exit 0 when every check passes).
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { checkMachinesEdit, credRefsOf, literalSecretOf, literalSecretsOf, maskedProviders, templatesOf } = await import(`${APEX}/core/machines-edit.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const provider = {
  create: { exec: ["make", "vm"] },
  destroy: { http: { url: "https://api.test/destroy", headers: { Authorization: "Bearer {{cred.gh}}" } } },
}
const environments = { m1: { provider: "p1" }, m2: { provider: "p1", vars: { HOME_DIR: "/srv" } } }

/** A state of the global config with one provider, two environments and nothing recorded. */
function state(over: Record<string, unknown> = {}): any {
  const scope = { providers: { p1: provider }, environments: { ...environments }, credMachines: { m1: ["API_TOKEN"] } }
  return {
    global: scope,
    effective: scope,
    recorded: [],
    busy: false,
    bindings: ["API_TOKEN", "DB_PASS"],
    credNames: ["gh", "db"],
    fixedNames: [],
    ...over,
  }
}
const run = (op: string, name: string, value?: unknown, over: Record<string, unknown> = {}) => checkMachinesEdit(state(over), { op, name, value })
const codeOf = (result: any) => (result.ok ? "ok" : result.code)
const warningsOf = (result: any): string[] => (result.ok ? result.warnings.map((w: any) => (w.subject ? `${w.code}:${w.subject}` : w.code)) : [])

console.log("machines-edit: refusals")
check("busy refuses every write", codeOf(run("provider.put", "p2", { exec: ["x"] }, { busy: true })) === "busy")
check("busy refuses a removal too", codeOf(run("environment.remove", "m2", undefined, { busy: true })) === "busy")
check("a name is required", codeOf(run("provider.put", "", { exec: ["x"] })) === "invalid")
check("provider name follows the machine-name pattern", codeOf(run("provider.put", "Bad_Name", { exec: ["x"] })) === "invalid")
check("a provider with an unknown key is invalid", codeOf(run("provider.put", "p2", { exec: ["x"], extra: 1 })) === "invalid")
check("a step that is neither exec nor http is invalid", codeOf(run("provider.put", "p2", { create: { foo: 1 } })) === "invalid")
check("an exec step with no items is invalid", codeOf(run("provider.put", "p2", { create: { exec: [] } })) === "invalid")
check("an exec step with an unknown key is invalid", codeOf(run("provider.put", "p2", { create: { exec: ["x"], http: { url: "u" } } })) === "invalid")
check("an http step needs a url", codeOf(run("provider.put", "p2", { create: { http: { method: "GET" } } })) === "invalid")
check("an http step with an unknown key is invalid", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", bogus: true } } })) === "invalid")
check("more than 20 steps in a phase is invalid", codeOf(run("provider.put", "p2", { create: Array.from({ length: 21 }, () => ({ exec: ["x"] })) })) === "invalid")
check("20 steps in a phase are fine", codeOf(run("provider.put", "p2", { create: Array.from({ length: 20 }, () => ({ exec: ["x"] })) })) === "ok")
check("a string over 4 KB is invalid", codeOf(run("provider.put", "p2", { create: { exec: ["x".repeat(4097)] } })) === "invalid")
check("a template root that is not allowed is invalid", codeOf(run("provider.put", "p2", { create: { exec: ["{{secret.x}}"] } })) === "invalid")

// A provider the run-time steps read is saveable as it is: every key of ExecAction and HttpAction (machines/manager/actions.ts).
const runtimeShaped = {
  create: { exec: ["host", "create", "{{name}}"], stdin: "{{join?}}", capture: "json", timeoutMs: 60000 },
  connect: { exec: ["host", "connect"], detach: true, log: "/tmp/w.log" },
  suspend: { http: { url: "https://a.test/s", method: "POST", expect: [200, 409], capture: { serverId: "server.id" }, timeoutMs: 5000 } },
  onlineTimeoutMs: 20000,
}
check("exec capture, detach, log and http expect, capture are accepted", codeOf(run("provider.put", "p2", runtimeShaped)) === "ok", run("provider.put", "p2", runtimeShaped))
check("an optional template ({{join?}}) has an allowed root", codeOf(run("provider.put", "p2", { create: { exec: ["x", "{{name?}}"], stdin: "{{join?}}" } })) === "ok")
check("an optional template with a bad root is still refused", codeOf(run("provider.put", "p2", { create: { exec: ["{{secret.x?}}"] } })) === "invalid")
check("exec capture other than json is invalid", codeOf(run("provider.put", "p2", { create: { exec: ["x"], capture: "text" } })) === "invalid")
check("http expect must be status numbers", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", expect: ["200"] } } })) === "invalid")
// A refusal names its field (keys and step positions inside the entry) and its reason, never a value.
const at = (result: any) => (result.ok ? "ok" : `${result.code}:${result.reason}:${JSON.stringify(result.field ?? null)}`)
check("an unknown exec key names its phase, step and key", at(run("provider.put", "p2", { create: [{ exec: ["x"] }, { exec: ["y"], shell: true }] })) === 'invalid:unknown-key:["create",1,"shell"]', at(run("provider.put", "p2", { create: [{ exec: ["x"] }, { exec: ["y"], shell: true }] })))
check("an unknown http key names it under http", at(run("provider.put", "p2", { destroy: { http: { url: "https://a.test", bogus: true } } })) === 'invalid:unknown-key:["destroy",0,"http","bogus"]')
check("a bad template names the argument and the template", (() => {
  const result: any = run("provider.put", "p2", { create: { exec: ["x", "{{secret.x}}"] } })
  return at(result) === 'invalid:template-root:["create",0,"exec",1]' && result.subject === "secret.x"
})())
check("a long variable names the variable", at(run("environment.put", "m2", { provider: "p1", vars: { region: "x".repeat(4097) } })) === 'invalid:string-long:["vars","region"]')
check("a literal header names its place, not its value", (() => {
  const result: any = run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "Bearer zzz9" } } } })
  return at(result) === 'literal-secret:literal-secret:["create",0,"http","headers","Authorization"]' && !JSON.stringify(result).includes("zzz9")
})())
check("a masked value names its place", at(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "[masked]" } } })) === 'literal-secret:masked:["create",0,"env","API_TOKEN"]')
check("an unknown provider names the provider field", at(run("environment.put", "m3", { provider: "nope" })) === 'unknown-provider:unknown-provider:["provider"]')
check("onlineTimeoutMs names its field", at(run("provider.put", "p2", { onlineTimeoutMs: -1 })) === 'invalid:positive-integer:["onlineTimeoutMs"]')

// The keys the run-time reads are typed, and each refusal names its field.
const execStep = (extra: Record<string, unknown>) => ({ create: { exec: ["x"], ...extra } })
const httpStep = (extra: Record<string, unknown>) => ({ create: { http: { url: "https://a.test", ...extra } } })
check("detach: \"yes\" is refused at detach", at(run("provider.put", "p2", execStep({ detach: "yes" }))) === 'invalid:boolean:["create",0,"detach"]')
check("log: 1 is refused at log", at(run("provider.put", "p2", execStep({ log: 1 }))) === 'invalid:text:["create",0,"log"]')
check("capture: { a: 1 } is refused at capture", at(run("provider.put", "p2", httpStep({ capture: { a: 1 } }))) === 'invalid:text:["create",0,"http","capture"]')
for (const [label, expect] of [["200", 200], ["[200.5]", [200.5]], ["[]", []], ["[99]", [99]], ["[600]", [600]]] as const) {
  check(`expect: ${label} is refused at expect`, at(run("provider.put", "p2", httpStep({ expect }))) === 'invalid:number-list:["create",0,"http","expect"]', at(run("provider.put", "p2", httpStep({ expect }))))
}
check("expect: [100, 599] is accepted", codeOf(run("provider.put", "p2", httpStep({ expect: [100, 599] }))) === "ok")
// log: the rendered file name never takes a captured value, a secret or the join string.
for (const log of ["/tmp/{{binding.x}}.log", "/tmp/{{cred.X}}.log", "/tmp/{{env.X}}.log", "/tmp/{{join}}.log", "/tmp/{{join?}}.log", "/tmp/{{ env.X? }}.log"]) {
  check(`log ${log} is refused at log`, at(run("provider.put", "p2", execStep({ log }))) === 'invalid:log-template:["create",0,"log"]', at(run("provider.put", "p2", execStep({ log }))))
}
check("log with {{name}} is accepted", codeOf(run("provider.put", "p2", execStep({ log: "/tmp/x-{{name}}.log" }))) === "ok")
check("log with {{vars.dir}} is accepted", codeOf(run("provider.put", "p2", execStep({ log: "{{vars.dir}}/w.log" }))) === "ok")
check("[masked] in log is refused at log", at(run("provider.put", "p2", execStep({ log: "/tmp/[masked].log" }))) === 'literal-secret:masked:["create",0,"log"]')
check("[masked] in a capture value is refused at that value", at(run("provider.put", "p2", httpStep({ capture: { a: "[masked]" } }))) === 'literal-secret:masked:["create",0,"http","capture","a"]')
// capture: dot paths only; the secret walk does not read it.
check("capture { token: \"data.token\" } is accepted", codeOf(run("provider.put", "p2", httpStep({ capture: { token: "data.token" } }))) === "ok")
check("a template in a capture value is refused at it", at(run("provider.put", "p2", httpStep({ capture: { a: "{{name}}" } }))) === 'invalid:capture-path:["create",0,"http","capture","a"]')
check("free text in a capture value is refused at it", at(run("provider.put", "p2", httpStep({ capture: { a: "x y" } }))) === 'invalid:capture-path:["create",0,"http","capture","a"]')
// Secret keys with the optional mark: only {{cred.NAME}} and {{env.NAME}} resolve a secret.
const headerAt = (value: string) => at(run("provider.put", "p2", httpStep({ headers: { Authorization: value } })))
const literalHeader = 'literal-secret:literal-secret:["create",0,"http","headers","Authorization"]'
check("Authorization \"Bearer {{join?}}\" is a literal secret", headerAt("Bearer {{join?}}") === literalHeader)
check("Authorization \"{{name?}}\" is a literal secret", headerAt("{{name?}}") === literalHeader)
check("Authorization \"{{cred.x?}}\" is accepted", codeOf(run("provider.put", "p2", httpStep({ headers: { Authorization: "{{cred.x?}}" } }))) === "ok")
check("Authorization \"{{cred.?}}\" is a literal secret", headerAt("{{cred.?}}") === literalHeader)
check("Authorization \"{{?}}\" is a literal secret", headerAt("{{?}}") === literalHeader)
// No value in the refusal: a literal under env, json and body, and a masked value.
const TYPED_LITERAL = "typed-literal-5544"
for (const [label, value] of [
  ["env", execStep({ env: { API_TOKEN: TYPED_LITERAL } })],
  ["json", httpStep({ json: { password: TYPED_LITERAL } })],
  ["body", httpStep({ body: JSON.stringify({ secret: TYPED_LITERAL }) })],
  ["masked", execStep({ env: { API_TOKEN: "[masked]" }, log: TYPED_LITERAL })],
] as const) {
  const result: any = run("provider.put", "p2", value)
  check(`a literal under ${label}: refused, the reply holds no value`, result.code === "literal-secret" && Array.isArray(result.field) && !JSON.stringify(result).includes(TYPED_LITERAL), result)
}
// The subject is echoed only with the shape of a short token.
const longToken = run("provider.put", "p2", { create: { exec: ["x", `{{secret ${TYPED_LITERAL} x}}`] } }) as any
check("a template that is not a short token: no subject, no echo in the detail", longToken.reason === "template-root" && longToken.subject === undefined && !JSON.stringify(longToken).includes(TYPED_LITERAL), longToken)
const longProvider = run("environment.put", "m3", { provider: `nope ${TYPED_LITERAL}` }) as any
check("an unknown provider that is not a short token: no subject, no echo", longProvider.code === "unknown-provider" && longProvider.subject === undefined && !JSON.stringify(longProvider).includes(TYPED_LITERAL), longProvider)
const longVar = run("credMachines.put", "m1", [`NOT A VAR ${TYPED_LITERAL}`]) as any
check("an unknown variable that is not a short token: no subject, no echo", longVar.code === "unknown-var" && longVar.subject === undefined && !JSON.stringify(longVar).includes(TYPED_LITERAL), longVar)
check("a short token is still echoed", (run("environment.put", "m3", { provider: "nope" }) as any).subject === "nope" && (run("credMachines.put", "m1", ["NOPE_VAR"]) as any).subject === "NOPE_VAR")
check("a literal Authorization header is refused", codeOf(run("provider.put", "p2", { destroy: { http: { url: "https://a.test", headers: { Authorization: "Bearer abc123" } } } })) === "literal-secret")
check("a literal token header is refused", codeOf(run("provider.put", "p2", { destroy: { http: { url: "https://a.test", headers: { "X-Api-Key": "k-123456" } } } })) === "literal-secret")
check("an Authorization header from a cred template is fine", codeOf(run("provider.put", "p2", provider)) === "ok")
check("the masked marker in a value is refused", codeOf(run("provider.put", "p2", { create: { exec: ["[masked]"] } })) === "literal-secret")
check("a literal already in the providers blocks another provider write", codeOf(run("provider.put", "p2", { create: { exec: ["x"] } }, { global: { providers: { p1: { destroy: { http: { url: "u", headers: { Authorization: "Bearer zzz9" } } } } }, environments: {}, credMachines: {} } })) === "literal-secret")
check("removing a provider a recorded machine uses is in-use", codeOf(run("provider.remove", "p1", undefined, { recorded: ["m1"] })) === "in-use")
check("removing a provider an environment names is in-use, reason provider-named", at(run("provider.remove", "p1")) === "in-use:provider-named:[]" && (run("provider.remove", "p1") as any).subject === "m1", run("provider.remove", "p1"))
check("removing a provider a recorded machine runs on is in-use, reason provider-recorded", (() => {
  const result: any = run("provider.remove", "p1", undefined, { recorded: ["m2"] })
  return at(result) === "in-use:provider-recorded:[]" && result.subject === "m2"
})())
check("removing a recorded machine's environment is in-use, reason machine-recorded", (() => {
  const result: any = run("environment.remove", "m2", undefined, { recorded: ["m2"] })
  return at(result) === "in-use:machine-recorded:[]" && result.subject === "m2"
})())
check("changing a recorded machine's provider is in-use at the provider field", at(run("environment.put", "m2", { provider: "p9" }, { recorded: ["m2"], effective: { providers: { p1: provider, p9: provider }, environments, credMachines: {} } })) === 'in-use:in-use:["provider"]')
check("an environment name that is not a short token is left out of provider-named", (() => {
  const odd = { providers: { p1: provider }, environments: { "env with spaces and more": { provider: "p1" } }, credMachines: {} }
  const result: any = run("provider.remove", "p1", undefined, { global: odd, effective: odd })
  return at(result) === "in-use:provider-named:[]" && result.subject === undefined
})())
check("removing a provider that is not in the global config is invalid", codeOf(run("provider.remove", "nope")) === "invalid")
check("an environment naming a missing provider is unknown-provider", codeOf(run("environment.put", "m3", { provider: "nope" })) === "unknown-provider")
check("an environment name failing the pattern is invalid", codeOf(run("environment.put", "M3", { provider: "p1" })) === "invalid")
check("an environment with an unknown key is invalid", codeOf(run("environment.put", "m3", { provider: "p1", color: "x" })) === "invalid")
check("changing a recorded machine's provider is in-use", codeOf(run("environment.put", "m1", { provider: "p2" }, { recorded: ["m1"], global: { providers: { p1: provider, p2: provider }, environments: { ...environments }, credMachines: {} }, effective: { providers: { p1: provider, p2: provider }, environments: { ...environments }, credMachines: {} } })) === "in-use")
check("removing an environment whose machine is recorded is in-use", codeOf(run("environment.remove", "m1", undefined, { recorded: ["m1"] })) === "in-use")
check("removing an environment not in the global config is invalid", codeOf(run("environment.remove", "m9")) === "invalid")
check("a variable without a cred.env binding is unknown-var", codeOf(run("credMachines.put", "m1", ["NOPE"])) === "unknown-var")
check("a list that is not names is invalid", codeOf(run("credMachines.put", "m1", [1, 2])) === "invalid")
check("a template with a cred root is fine", codeOf(run("provider.put", "p2", { create: { exec: ["{{cred.gh}}"] } })) === "ok")

console.log("machines-edit: ok results and warnings")
const okPut = run("provider.put", "p2", { create: { exec: ["x"] } })
check("provider.put answers the global providers record with the new entry", okPut.ok && okPut.path === "machines.providers" && "p2" in okPut.value && "p1" in okPut.value, okPut)
check("provider.put with no problem has no warnings", okPut.ok && okPut.warnings.length === 0, okPut)
check("environment.put answers the environments record", run("environment.put", "m3", { provider: "p1" }).path === "machines.environments")
check("a removal answers the record without the name", !("m2" in run("environment.remove", "m2").value))
check("credMachines.put answers cred.env.machines", run("credMachines.put", "m1", ["DB_PASS"]).path === "cred.env.machines")
check("cred-missing: a {{cred.NAME}} with no stored credential", warningsOf(run("provider.put", "p2", { create: { exec: ["{{cred.nope}}"] } })).includes("cred-missing:nope"))
check("store-locked is warned when the store is not open", warningsOf(run("provider.put", "p2", { create: { exec: ["x"] } }, { bindings: undefined, credNames: undefined })).includes("store-locked"))
check("var-unbound when the store is locked", warningsOf(run("credMachines.put", "m2", ["DB_PASS"], { bindings: undefined, credNames: undefined })).includes("var-unbound:DB_PASS"))
check("locked store: no cred-missing (nothing is known to be missing)", !warningsOf(run("provider.put", "p2", { create: { exec: ["{{cred.nope}}"] } }, { credNames: undefined })).includes("cred-missing:nope"))
check("unknown-machine: a cred.env.machines key that is not a machine", warningsOf(run("credMachines.put", "ghost", "*")).includes("unknown-machine:ghost"))
check("wildcard is warned", warningsOf(run("credMachines.put", "m2", "*")).includes("wildcard:m2"))
check("door-fixed-name: a name in door.fixedNames", warningsOf(run("credMachines.put", "m1", ["DB_PASS"], { fixedNames: ["m1"] })).includes("door-fixed-name:m1"))
check("a conflict is not decided by these rules", !Object.keys(checkMachinesEdit).includes("conflict"))

console.log("machines-edit: masking and literal detection")
const masked = maskedProviders({
  p9: {
    create: { http: { url: "https://a.test", headers: { Authorization: "Bearer zzz9", "X-Ref": "{{cred.gh}}" } } },
    destroy: { http: { url: "https://a.test", json: { token: "tok-123456" }, body: JSON.stringify({ password: "pw-literal" }) } },
  },
})
const maskedText = JSON.stringify(masked)
check("a literal Authorization header is masked", masked.p9.create.http.headers.Authorization === "[masked]")
check("a header with a cred reference is kept", masked.p9.create.http.headers["X-Ref"] === "{{cred.gh}}")
check("a literal JSON value is masked", masked.p9.destroy.http.json.token === "[masked]")
check("a literal in a JSON body string is masked", !maskedText.includes("pw-literal"))
check("masking never shows a literal secret value", !maskedText.includes("zzz9") && !maskedText.includes("tok-123456"))
check("literalSecretOf: a literal under a secret key", literalSecretOf("Authorization", "Bearer x") === true)
check("literalSecretOf: a scheme around a reference is fine", literalSecretOf("Authorization", "Bearer {{env.TOK}}") === false)
check("literalSecretOf: an unrelated key is fine", literalSecretOf("Accept", "text/plain") === false)
check("literalSecretsOf names keys, not values", literalSecretsOf({ p9: { create: { http: { url: "u", headers: { Authorization: "Bearer zzz9" } } } } }).join() === "p9.create.headers.Authorization")
check("templatesOf reads the inside of each template", templatesOf("a {{ env.X }} b {{cred.Y}}").join() === "env.X,cred.Y")
check("credRefsOf gives stored credential names only", credRefsOf({ a: "{{cred.gh}} {{env.X}}" }).join() === "gh")

console.log("machines-edit: cred.env.machines keys, exec env, cookie headers")
check("__proto__ as a machine name is invalid", codeOf(run("credMachines.put", "__proto__", ["API_TOKEN"])) === "invalid")
check("a dotted machine name is invalid", codeOf(run("credMachines.put", "a.b", ["API_TOKEN"])) === "invalid")
check("a machine name with a slash is invalid", codeOf(run("credMachines.put", "a/b", ["API_TOKEN"])) === "invalid")
check("* as a machine name is invalid", codeOf(run("credMachines.put", "*", ["API_TOKEN"])) === "invalid")
check("a valid machine name is accepted", codeOf(run("credMachines.put", "m1", ["API_TOKEN"])) === "ok")
check("* as the value is accepted, with the wildcard warning", codeOf(run("credMachines.put", "m2", "*")) === "ok" && warningsOf(run("credMachines.put", "m2", "*")).includes("wildcard:m2"))
check("removing __proto__ is not an own entry: invalid", codeOf(run("credMachines.remove", "__proto__")) === "invalid")
check("exec env with a literal API_TOKEN is literal-secret", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "abc123" } } })) === "literal-secret")
check("exec env with an env:NAME reference is literal-secret (the manager does not resolve it)", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "env:API_TOKEN" } } })) === "literal-secret")
check("exec env with a file:PATH reference is literal-secret", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "file:/run/tok" } } })) === "literal-secret")
check("exec env with {file:PATH} is literal-secret", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "{file:/run/tok}" } } })) === "literal-secret")
check("exec env with {{cred.NAME}} is accepted", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "{{cred.gh}}" } } })) === "ok")
check("exec env with Bearer {{cred.NAME}} is accepted", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "Bearer {{cred.gh}}" } } })) === "ok")
check("exec env with {{env.NAME}} is accepted", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "{{env.API_TOKEN}}" } } })) === "ok")
check("a header with Basic {{env.NAME}} is accepted", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "Basic {{env.API_TOKEN}}" } } } })) === "ok")
check("a header with a reference and literal text beside it is literal-secret", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "Bearer {{cred.gh}}extra" } } } })) === "literal-secret")
check("a header with an optional env template is accepted", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "{{env.API_TOKEN?}}" } } } })) === "ok")
check("exec env with a cred template is accepted", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: "{{cred.gh}}" } } })) === "ok")
check("exec env that is not a record of strings is invalid", codeOf(run("provider.put", "p2", { create: { exec: ["x"], env: { API_TOKEN: 1 } } })) === "invalid")
check("a Cookie header literal is literal-secret", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Cookie: "session=abc" } } } })) === "literal-secret")
check("an X-Auth header literal is literal-secret", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { "X-Auth": "abc" } } } })) === "literal-secret")
check("literalSecretsOf names the exec env key, not its value", literalSecretsOf({ p9: { create: { exec: ["x"], env: { API_TOKEN: "abc" } } } }).join() === "p9.create.env.API_TOKEN")
const maskedEnv = JSON.stringify(maskedProviders({ p9: { create: { exec: ["x"], env: { API_TOKEN: "abc", HOME_DIR: "/srv" } } } }))
check("masking hides an exec env literal, keeps the rest", maskedEnv.includes("[masked]") && !maskedEnv.includes('"abc"') && maskedEnv.includes("/srv"), maskedEnv)

console.log("machines-edit: scheme case")
check("a lower-case token {{cred.NAME}} is accepted", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "token {{cred.gh}}" } } } })) === "ok")
check("a lower-case bearer {{cred.NAME}} is accepted", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "bearer {{cred.gh}}" } } } })) === "ok")
check("an upper-case BASIC {{env.NAME}} is accepted", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "BASIC {{env.API_TOKEN}}" } } } })) === "ok")
check("a lower-case scheme with a literal is refused", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "bearer abc123" } } } })) === "literal-secret")
check("the template part stays case-sensitive: {{CRED.gh}} is refused", codeOf(run("provider.put", "p2", { create: { http: { url: "https://a.test", headers: { Authorization: "bearer {{CRED.gh}}" } } } })) === "literal-secret")

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
