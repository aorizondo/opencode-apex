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
check("a literal Authorization header is refused", codeOf(run("provider.put", "p2", { destroy: { http: { url: "https://a.test", headers: { Authorization: "Bearer abc123" } } } })) === "literal-secret")
check("a literal token header is refused", codeOf(run("provider.put", "p2", { destroy: { http: { url: "https://a.test", headers: { "X-Api-Key": "k-123456" } } } })) === "literal-secret")
check("an Authorization header from a cred template is fine", codeOf(run("provider.put", "p2", provider)) === "ok")
check("the masked marker in a value is refused", codeOf(run("provider.put", "p2", { create: { exec: ["[masked]"] } })) === "literal-secret")
check("a literal already in the providers blocks another provider write", codeOf(run("provider.put", "p2", { create: { exec: ["x"] } }, { global: { providers: { p1: { destroy: { http: { url: "u", headers: { Authorization: "Bearer zzz9" } } } } }, environments: {}, credMachines: {} } })) === "literal-secret")
check("removing a provider a recorded machine uses is in-use", codeOf(run("provider.remove", "p1", undefined, { recorded: ["m1"] })) === "in-use")
check("removing a provider an environment names is unknown-provider", codeOf(run("provider.remove", "p1")) === "unknown-provider")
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
