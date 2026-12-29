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

const { createCredStore, addActiveCredStore, removeActiveCredStore, activeCredPatterns, getActiveCredStore } = await import(`${APEX}/core/cred.ts`)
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

  const before = engine.redactText("la contraseña es fresh-literal-77", "test")
  check("sin alta previa, el literal no se toca", before.includes("fresh-literal-77"))

  store.set("db-pass", "fresh-literal-77")
  const after = engine.redactText("la contraseña es fresh-literal-77", "test")
  check("tras /cred set, el MISMO motor ya lo redacta (sin recompilar)", !after.includes("fresh-literal-77") && after.includes("[SECRET:cred-db-pass:"))

  const restored = engine.restoreText(after)
  check("restoreText recupera el literal exacto", restored === "la contraseña es fresh-literal-77")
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
  // H2: dos ubicaciones en el mismo proceso. Cerrar una no apaga la redacción de la otra.
  const storeA = createCredStore({ key: KEY, minLength: 6 })
  const storeB = createCredStore({ key: KEY, minLength: 6 })
  storeA.setEntry({ name: "loc-a", password: "loc-a-literal-111", kind: "generic" })
  storeB.setEntry({ name: "loc-b", password: "loc-b-literal-222", kind: "generic" })
  addActiveCredStore(storeA)
  addActiveCredStore(storeB)
  check("tras registrar, getActiveCredStore() es el último", getActiveCredStore() === storeB)
  storeA.register("revealed-by-a-333")
  const engine = createRedactEngine({ patterns: () => activeCredPatterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })
  const redactedBoth = engine.redactText("x loc-a-literal-111 y loc-b-literal-222 z revealed-by-a-333", "test")
  check("con dos ubicaciones, redactan los literales de ambas y lo revelado", !/loc-a-literal|loc-b-literal|revealed-by-a/.test(redactedBoth), redactedBoth)
  removeActiveCredStore(storeA)
  check("al cerrar A, getActiveCredStore() sigue siendo B", getActiveCredStore() === storeB)
  const afterClose = engine.redactText("loc-a-literal-111 loc-b-literal-222 revealed-by-a-333", "test")
  check("al cerrar A, B sigue redactado", !afterClose.includes("loc-b-literal-222"), afterClose)
  check("al cerrar A, su literal sigue redactado (retirado, toda la vida del proceso)", !afterClose.includes("loc-a-literal-111"), afterClose)
  check("al cerrar A, lo revelado sigue redactado (B5)", !afterClose.includes("revealed-by-a-333"), afterClose)
  removeActiveCredStore(storeB)
  check("cerradas ambas: no hay store activo", getActiveCredStore() === null)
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
  const { CredFile } = await import(`${APEX}/core/cred-store.ts`)
  const { openKdbxStore, loadKdbxweb } = await import(`${APEX}/core/kdbx.ts`)
  const { syncKdbxToStore } = await import(`${APEX}/cred.ts`)
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  // The kdbxweb bundle (dist/kdbxweb.cjs): the instance whose Argon2 hook openKdbxStore sets.
  const kdbxweb = loadKdbxweb()
  const dir = mkdtempSync(join(tmpdir(), "apex-kdbx-"))
  try {
    const path = join(dir, "t.kdbx")
    const file = new CredFile({ path, password: "master-pass", createIfMissing: true, group: "apex", watch: false })
    await file.write((kdbx: any) => {
      kdbx.set({ name: "srv", username: "alice", password: "qweasd123", url: "ssh://server.example.com:22022", notes: "", fields: { token: "tok_abcdef123456" }, protectedFields: ["token"], kind: "ssh" })
    })

    // Otra app añade dos entradas: una con el MISMO título y otra sin título.
    const creds = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString("master-pass"), null)
    const raw = readFileSync(path)
    const db = await kdbxweb.Kdbx.load(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer, creds)
    for (const [title, pw] of [["srv", "duplicate-secret-1"], ["", "untitled-secret-2"]]) {
      const e = db.createEntry(db.getDefaultGroup())
      e.fields.set("Title", title!)
      e.fields.set("Password", kdbxweb.ProtectedValue.fromString(pw!))
    }
    writeFileSync(path, Buffer.from(await db.save()))

    const store = createCredStore({ key: KEY, minLength: 6 })
    await file.read((kdbx: any) => syncKdbxToStore(kdbx, store))
    check("tres entradas, tres nombres", store.list().length === 3, store.list().join(","))
    const engine = createRedactEngine({ patterns: () => store.patterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })
    const red = engine.redactText("qweasd123 tok_abcdef123456 duplicate-secret-1 untitled-secret-2", "test")
    check("password redactado", !red.includes("qweasd123"))
    check("campo protegido redactado", !red.includes("tok_abcdef123456"))
    check("título duplicado: también redactado", !red.includes("duplicate-secret-1"))
    check("sin título: también redactado", !red.includes("untitled-secret-2"))
    check("el kind sobrevive al fichero", store.entries().some((e: any) => e.kind === "ssh" && e.password === "qweasd123"))
    const wrong = new CredFile({ path, password: "wrong", createIfMissing: false, group: "apex", watch: false })
    check("contraseña errónea no abre", await wrong.read(() => true).then(() => false, () => true))
    void openKdbxStore
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ===========================================================================
console.log("\n7. Módulo cred (2.1): apex escribe el KDBX; cambios externos se recargan")
// ===========================================================================

{
  const { register } = await import(`${APEX}/cred.ts`)
  const { openKdbxStore } = await import(`${APEX}/core/kdbx.ts`)
  const { registeredCredFile } = await import(`${APEX}/core/cred-store.ts`)
  const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "apex-cred-ro-"))
  const path = join(dir, "c.kdbx")
  process.env.APEX_TEST_KDBX_PW = "master-pass-ro"
  const ctx: any = {
    storage: { get: () => Effect.succeed({}), set: () => Effect.void },
    session: { hook: () => Effect.void },
    tool: { transform: () => Effect.void },
    location: { directory: dir },
  }
  const config = {
    enabled: true,
    minLength: 6,
    group: "apex",
    approval: { minutes: 15, uses: 0 },
    kdbx: { enabled: true, path, password: "env:APEX_TEST_KDBX_PW", keyFile: "", createIfMissing: true, watch: true },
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
      check("sin fichero: apex no lo crea al arrancar", !existsSync(path))
      check("sin fichero: índice activo y vacío", getActiveCredStore() !== null && getActiveCredStore()!.list().length === 0)
      check("el fichero queda registrado para su directorio (machines)", registeredCredFile(dir) !== null)

      // Otra app crea el fichero con una credencial (sin pasar por apex).
      const other: any = yield* Effect.promise(() => openKdbxStore({ path, password: "master-pass-ro", createIfMissing: true, group: "apex" }))
      other.set({ name: "api", username: "", password: "first-secret-123", url: "https://api.example.com", notes: "", fields: {}, protectedFields: [], kind: "http-bearer" })
      writeFileSync(path, Buffer.from((yield* Effect.promise(() => other.bytes())) as Buffer))
      check("el fichero que aparece se carga", yield* Effect.promise(() => until(() => getActiveCredStore()!.list().includes("api"))))
      check("su secreto se redacta", redacts("first-secret-123"))

      const later: any = yield* Effect.promise(() => openKdbxStore({ path, password: "master-pass-ro", createIfMissing: false, group: "apex" }))
      later.set({ name: "db", username: "u", password: "second-secret-456", url: "", notes: "", fields: {}, protectedFields: [], kind: "database" })
      later.remove("api")
      writeFileSync(path, Buffer.from((yield* Effect.promise(() => later.bytes())) as Buffer))
      check("los cambios se recargan", yield* Effect.promise(() => until(() => getActiveCredStore()!.list().join() === "db")), getActiveCredStore()!.list().join())
      check("el secreto nuevo se redacta y el borrado ya no (M5: sigue redactado)", redacts("second-secret-456") && redacts("first-secret-123"))
    })))
    check("al descargar el plugin el índice deja de estar activo", getActiveCredStore() === null)
    check("al descargar el plugin su fichero deja de estar registrado", registeredCredFile(dir) === null)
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
    yield* (register(ctx, { enabled: true, minLength: 6, group: "credential-use", approval: { minutes: 15, uses: 0 }, kdbx: { enabled: false } } as any) as Effect.Effect<void, never, Scope.Scope>)
    check("secretos heredados de ctx.storage: siguen en el índice", getActiveCredStore()?.list().includes("old") === true)
  })))
}

// 2.4: cred.mobile.allowTyped is retired: the defaults do not carry it, and the mobile block keeps its other keys.
{
  const { createDefaultCredConfig } = await import(`${APEX}/cred.ts`)
  const mobile = createDefaultCredConfig().mobile as Record<string, unknown>
  check("defaults: cred.mobile sin allowTyped (retirada)", mobile.allowTyped === undefined && mobile.enabled === true && mobile.mode === "fallback" && mobile.showSeconds === 60, JSON.stringify(mobile))
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
