/**
 * `core/cred.ts` — almacén de literales declarados por el usuario.
 *
 * Lo crítico aquí: recall 100% sobre el literal y sus variantes, rechazo de
 * secretos débiles, y que el store sobrevive a cifrar/persistir/recargar
 * (si esto se rompe, un reinicio del plugin "olvida" los secretos).
 */

import { Effect } from "effect"
import type { Scope } from "effect"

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
console.log("\n6. KDBX: nada del fichero se queda sin redactar")
// ===========================================================================

{
  const { openKdbxStore, loadKdbxweb } = await import(`${APEX}/core/kdbx.ts`)
  const { syncKdbxToStore } = await import(`${APEX}/cred.ts`)
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  // The kdbxweb bundle (dist/kdbxweb.cjs): the instance whose Argon2 hook openKdbxStore sets.
  const kdbxweb = loadKdbxweb()
  const dir = mkdtempSync(join(tmpdir(), "apex-kdbx-"))
  try {
    const path = join(dir, "t.kdbx")
    const kdbx = await openKdbxStore({ path, password: "master-pass", createIfMissing: true, group: "apex" })
    kdbx.set({ name: "srv", username: "antonio", password: "qweasd123", url: "ssh://server.example.com:22022", notes: "", fields: { token: "tok_abcdef123456" }, protectedFields: ["token"], kind: "ssh" })
    await kdbx.save()

    // Otra app añade dos entradas: una con el MISMO título y otra sin título.
    const creds = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString("master-pass"), null)
    const { readFileSync, writeFileSync } = await import("node:fs")
    const raw = readFileSync(path)
    const db = await kdbxweb.Kdbx.load(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer, creds)
    for (const [title, pw] of [["srv", "duplicate-secret-1"], ["", "untitled-secret-2"]]) {
      const e = db.createEntry(db.getDefaultGroup())
      e.fields.set("Title", title!)
      e.fields.set("Password", kdbxweb.ProtectedValue.fromString(pw!))
    }
    writeFileSync(path, Buffer.from(await db.save()))

    await kdbx.reload()
    const store = createCredStore({ key: KEY, minLength: 6 })
    syncKdbxToStore(kdbx, store)
    check("tres entradas, tres nombres", store.list().length === 3, store.list().join(","))
    const engine = createRedactEngine({ patterns: () => store.patterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })
    const red = engine.redactText("qweasd123 tok_abcdef123456 duplicate-secret-1 untitled-secret-2", "test")
    check("password redactado", !red.includes("qweasd123"))
    check("campo protegido redactado", !red.includes("tok_abcdef123456"))
    check("título duplicado: también redactado", !red.includes("duplicate-secret-1"))
    check("sin título: también redactado", !red.includes("untitled-secret-2"))
    check("el kind sobrevive al fichero", store.entries().some((e: any) => e.kind === "ssh" && e.password === "qweasd123"))
    check("contraseña errónea no abre", await openKdbxStore({ path, password: "wrong" }).then(() => false, () => true))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ===========================================================================
console.log("\n7. Módulo cred (1.0): KDBX en solo lectura, recargado al cambiar")
// ===========================================================================

{
  const { register } = await import(`${APEX}/cred.ts`)
  const { openKdbxStore } = await import(`${APEX}/core/kdbx.ts`)
  const { existsSync, mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "apex-cred-ro-"))
  const path = join(dir, "c.kdbx")
  process.env.APEX_TEST_KDBX_PW = "master-pass-ro"
  const ctx: any = { storage: { get: () => Effect.succeed({}), set: () => Effect.void } }
  const config = {
    enabled: true,
    minLength: 6,
    kdbx: { enabled: true, path, password: "env:APEX_TEST_KDBX_PW", keyFile: "", createIfMissing: true, watch: true, group: "apex" },
  }
  const engine = createRedactEngine({ patterns: () => getActiveCredStore()?.patterns() ?? [], allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })
  const redacts = (secret: string) => !engine.redactText(`x ${secret} y`, "test").includes(secret)
  const until = async (ok: () => boolean, ms = 5000) => {
    for (let waited = 0; waited < ms && !ok(); waited += 50) await new Promise((r) => setTimeout(r, 50))
    return ok()
  }
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* (register(ctx, config) as Effect.Effect<void, never, Scope.Scope>)
      check("sin fichero: apex no lo crea", !existsSync(path))
      check("sin fichero: índice activo y vacío", getActiveCredStore() !== null && getActiveCredStore()!.list().length === 0)

      // credential-use-mcp (u otra app) crea el fichero con una credencial.
      const writer: any = yield* Effect.promise(() => openKdbxStore({ path, password: "master-pass-ro", createIfMissing: true, group: "apex" }))
      writer.set({ name: "api", username: "", password: "first-secret-123", url: "https://api.example.com", notes: "", fields: {}, protectedFields: [], kind: "http-bearer" })
      yield* Effect.promise(() => writer.save())
      check("el fichero que aparece se carga", yield* Effect.promise(() => until(() => getActiveCredStore()!.list().includes("api"))))
      check("su secreto se redacta", redacts("first-secret-123"))

      writer.set({ name: "db", username: "u", password: "second-secret-456", url: "", notes: "", fields: {}, protectedFields: [], kind: "database" })
      writer.remove("api")
      yield* Effect.promise(() => writer.save())
      check("los cambios se recargan", yield* Effect.promise(() => until(() => getActiveCredStore()!.list().join() === "db")), getActiveCredStore()!.list().join())
      check("el secreto nuevo se redacta y el borrado ya no", redacts("second-secret-456") && !redacts("first-secret-123"))
    })))
    check("al descargar el plugin el índice deja de estar activo", getActiveCredStore() === null)
  } finally {
    delete process.env.APEX_TEST_KDBX_PW
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  // Sin KDBX: lo que dejó `/cred` (< 1.0) en ctx.storage se sigue redactando.
  const { register } = await import(`${APEX}/cred.ts`)
  const legacy = createCredStore({ key: (await import(`${APEX}/core/crypto.ts`)).resolveKey("").key, minLength: 6 })
  legacy.set("old", "legacy-secret-789")
  const ctx: any = { storage: { get: () => Effect.succeed(legacy.serialize()), set: () => Effect.die("read only") } }
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* (register(ctx, { enabled: true, minLength: 6, kdbx: { enabled: false } }) as Effect.Effect<void, never, Scope.Scope>)
    check("secretos heredados de ctx.storage: siguen en el índice", getActiveCredStore()?.list().includes("old") === true)
  })))
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
