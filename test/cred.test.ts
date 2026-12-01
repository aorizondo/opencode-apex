/**
 * `core/cred.ts` — almacén de literales declarados por el usuario.
 *
 * Lo crítico aquí: recall 100% sobre el literal y sus variantes, rechazo de
 * secretos débiles, y que el store sobrevive a cifrar/persistir/recargar
 * (si esto se rompe, un reinicio del plugin "olvida" los secretos).
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const { createCredStore, setActiveCredStore, getActiveCredStore } = await import(`${APEX}/core/cred.ts`)
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const KEY = Buffer.alloc(32, 7)

// ===========================================================================
console.log("\n1. Altas y bajas")
// ===========================================================================

{
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.set("db-pass", "qweasd123")
  check("list() devuelve el nombre, no el valor", store.list().includes("db-pass"))
  check("has() ve lo que hay", store.has("db-pass") && !store.has("otro"))
  check("remove() quita", store.remove("db-pass") && !store.has("db-pass"))
  check("remove() de algo inexistente → false", store.remove("db-pass") === false)
}

{
  const store = createCredStore({ key: KEY, minLength: 6 })
  let threw = false
  try {
    store.set("pin", "123")
  } catch {
    threw = true
  }
  check("secreto más corto que minLength se rechaza", threw)
}

// ===========================================================================
console.log("\n2. Persistencia (cifrar → serializar → recargar)")
// ===========================================================================

{
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.set("api-key", "sk-abcdef123456")
  const serialized = store.serialize()
  check("serialize() no contiene el literal en claro", !Object.values(serialized).join("").includes("sk-abcdef123456"))

  const restored = createCredStore({ key: KEY, minLength: 6 })
  restored.load(serialized)
  check("load() recupera el nombre", restored.has("api-key"))

  const wrongKey = createCredStore({ key: Buffer.alloc(32, 9), minLength: 6 })
  wrongKey.load(serialized)
  check("load() con clave distinta no cuela nada (falla auth GCM)", !wrongKey.has("api-key"))
}

// ===========================================================================
console.log("\n3. Integración con el motor de redacción (patrones en caliente)")
// ===========================================================================

{
  const store = createCredStore({ key: KEY, minLength: 6 })
  const engine = createRedactEngine({
    patterns: () => store.patterns(),
    allowlist: [],
    prefix: "[SECRET:",
    suffix: "]",
    key: KEY,
    mode: "strict",
  })

  const before = engine.redactText("la contraseña es qweasd123", "test")
  check("sin alta previa, el literal no se toca", before.includes("qweasd123"))

  store.set("db-pass", "qweasd123")
  const after = engine.redactText("la contraseña es qweasd123", "test")
  check("tras /cred set, el MISMO motor ya lo redacta (sin recompilar)", !after.includes("qweasd123") && after.includes("[SECRET:cred-db-pass:"))

  const restored = engine.restoreText(after)
  check("restoreText recupera el literal exacto", restored === "la contraseña es qweasd123")
}

{
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.set("tok", "s3cr3tVALUE")
  const engine = createRedactEngine({
    patterns: () => store.patterns(),
    allowlist: [],
    prefix: "[SECRET:",
    suffix: "]",
    key: KEY,
    mode: "strict",
  })

  const urlEncoded = engine.redactText(`curl -d "x=${encodeURIComponent("s3cr3tVALUE")}"`, "test")
  check("variante URL-encoded también se redacta", !urlEncoded.includes(encodeURIComponent("s3cr3tVALUE")))

  const base64 = engine.redactText(`token: ${Buffer.from("s3cr3tVALUE").toString("base64")}`, "test")
  check("variante base64 también se redacta", !base64.includes(Buffer.from("s3cr3tVALUE").toString("base64")))
}

// ===========================================================================
console.log("\n4. Singleton activo (cred.ts ↔ redact.ts)")
// ===========================================================================

{
  check("sin registrar, no hay store activo", getActiveCredStore() === null)
  const store = createCredStore({ key: KEY, minLength: 6 })
  setActiveCredStore(store)
  check("tras registrar, getActiveCredStore() lo devuelve", getActiveCredStore() === store)
  setActiveCredStore(null)
  check("se puede liberar (cleanup del módulo)", getActiveCredStore() === null)
}

// ===========================================================================
console.log("\n5. Entradas ricas, variantes y metadatos públicos")
// ===========================================================================

{
  const { secretValuesOf, publicEntry } = await import(`${APEX}/core/cred.ts`)
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.setEntry({
    name: "api",
    username: "svc",
    password: "supersecret123",
    url: "https://api.example.com/v1",
    kind: "http-bearer",
    fields: { token: "tok_abcdef123456", env: "prod" },
    protectedFields: ["token"],
  })
  const e = store.get("api")
  check("get() devuelve entrada", !!e)
  check("secretValuesOf incluye password", secretValuesOf(e!).includes("supersecret123"))
  check("secretValuesOf incluye token protegido", secretValuesOf(e!).includes("tok_abcdef123456"))
  check("secretValuesOf no incluye campo público", !secretValuesOf(e!).includes("prod"))

  const pub = publicEntry(e!) as any
  check("publicEntry no filtra password", !JSON.stringify(pub).includes("supersecret123"))
  check("publicEntry no filtra token", !JSON.stringify(pub).includes("tok_abcdef123456"))
  check("publicEntry incluye name", pub.name === "api")
  check("publicEntry incluye host", pub.host === "api.example.com")

  const engine = createRedactEngine({
    patterns: () => store.patterns(),
    allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict",
  })
  const b64url = Buffer.from("supersecret123", "utf8").toString("base64url")
  const red = engine.redactText(`token tok_abcdef123456 ${b64url}`, "test")
  check("redacta token protegido", !red.includes("tok_abcdef123456"))
  check("redacta variante base64url", !red.includes(b64url))
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
