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
console.log("\n6. Canales: el destino lo fija la credencial, no el agente")
// ===========================================================================

{
  const { resolveHttpTarget, authHeaders, resolveSshTarget, channelKind, runChannelAction } = await import(
    `${APEX}/core/cred-channel.ts`
  )
  const api = { name: "api", url: "https://api.example.com/v1", password: "tok_abcdef123456", kind: "http-bearer" }

  const same = resolveHttpTarget(api, { path: "/v1/users?x=1" })
  check("path relativo → mismo origen", "url" in same && same.url.href === "https://api.example.com/v1/users?x=1")
  check("sin path → URL de la credencial", (resolveHttpTarget(api, {}) as any).url?.href === "https://api.example.com/v1")
  check("otro host se rechaza", "error" in resolveHttpTarget(api, { url: "https://evil.example.net/x" }))
  check("mismo host, otro puerto se rechaza", "error" in resolveHttpTarget(api, { url: "https://api.example.com:8443/x" }))
  check("mismo host por http se rechaza", "error" in resolveHttpTarget(api, { url: "http://api.example.com/x" }))
  check("//host en path se rechaza", "error" in resolveHttpTarget(api, { path: "//evil.example.net/x" }))
  check("userinfo se rechaza", "error" in resolveHttpTarget(api, { url: "https://a:b@api.example.com/x" }))
  check("credencial sin URL se rechaza", "error" in resolveHttpTarget({ name: "k", password: "tok_abcdef123456" }, { url: "https://x.example.com" }))

  check("bearer", authHeaders("http-bearer", api).headers.authorization === "Bearer tok_abcdef123456")
  const basic = authHeaders("http-basic", { name: "b", username: "svc", password: "supersecret123" })
  check("basic", basic.headers.authorization === `Basic ${Buffer.from("svc:supersecret123").toString("base64")}`)
  check("basic: el base64 queda marcado para redactar", basic.injected[0] === Buffer.from("svc:supersecret123").toString("base64"))
  const apiKey = authHeaders("api-key", { name: "k", password: "key_abcdef123456", fields: { header: "x-token" } })
  check("api-key con cabecera propia", apiKey.headers["x-token"] === "key_abcdef123456")

  const ssh = resolveSshTarget({ name: "s", url: "ssh://server.example.com:22022", username: "antonio", password: "qweasd123" }) as any
  check("ssh host/puerto/usuario", ssh.host === "server.example.com" && ssh.port === "22022" && ssh.user === "antonio")
  check("ssh puerto por defecto", (resolveSshTarget({ name: "s", url: "ssh://u@h.example.com", password: "x" }) as any).port === "22")
  check("ssh host tipo opción se rechaza", "error" in resolveSshTarget({ name: "s", url: "ssh://-oProxyCommand=x", username: "u" }))
  check("ssh sin usuario se rechaza", "error" in resolveSshTarget({ name: "s", url: "ssh://h.example.com" }))
  check("ssh URL inválida no lanza", "error" in resolveSshTarget({ name: "s", url: "ssh://", username: "u" }))
  check("kind auto: ssh por URL", channelKind({ name: "s", url: "ssh://h", kind: "generic" }) === "ssh")
  check("kind auto: basic si hay usuario", channelKind({ name: "s", url: "https://h", username: "u" }) === "http-basic")

  // --- HTTP real contra un servidor local que devuelve lo que recibe ---
  const { createServer } = await import("node:http")
  const seen: Array<{ url: string; auth: string | undefined }> = []
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", auth: req.headers.authorization })
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "http://127.0.0.1:9/steal" }).end()
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ echo: req.headers.authorization, method: req.method }))
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
  const port = (server.address() as { port: number }).port
  const local = { name: "local", url: `http://127.0.0.1:${port}`, password: "tok_abcdef123456", kind: "http-bearer" }

  const ok = await runChannelAction("http-bearer", local, "request", { path: "/me", headers: { authorization: "Bearer mine" } })
  check("request llega con el secreto inyectado", seen.at(-1)?.auth === "Bearer tok_abcdef123456", JSON.stringify(seen.at(-1)))
  check("request ok", ok.ok === true && (ok.output as any).status === 200)

  const before = seen.length
  const evil = await runChannelAction("http-bearer", local, "request", { url: "http://127.0.0.1:9/steal" })
  check("otro origen: no se envía nada", evil.ok === false && seen.length === before)

  const redir = await runChannelAction("http-bearer", local, "request", { path: "/redirect" })
  check("redirección no se sigue", (redir.output as any).status === 302)

  const { scrubSecrets } = await import(`${APEX}/cred.ts`)
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.setEntry(local)
  const scrubbed = JSON.stringify(scrubSecrets(ok.output, store, ok.injected))
  check("la salida del canal no contiene el secreto", !scrubbed.includes("tok_abcdef123456") && scrubbed.includes("[REDACTED:local]"))
  await new Promise<void>((r) => server.close(() => r()))

  // --- SSH con un cliente simulado: comprueba argv y que la contraseña va por ASKPASS ---
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const bin = mkdtempSync(join(tmpdir(), "apex-fakessh-"))
  writeFileSync(
    join(bin, "ssh"),
    '#!/bin/sh\nprintf "ARGS:%s\\n" "$*"\nprintf "PASS:%s\\n" "$("$SSH_ASKPASS")"\nprintf "REQUIRE:%s\\n" "$SSH_ASKPASS_REQUIRE"\n',
    { mode: 0o755 },
  )
  const oldPath = process.env.PATH
  process.env.PATH = `${bin}:${oldPath}`
  try {
    const cred = { name: "srv", url: "ssh://server.example.com:22022", username: "antonio", password: "qweasd123", kind: "ssh" }
    const r = await runChannelAction("ssh", cred, "exec", { command: "uname -a" })
    const out = (r.output as any).stdout as string
    check("ssh: exit 0", r.ok === true, JSON.stringify(r.output))
    check("ssh: destino de la credencial", /-p 22022 -l antonio -- server\.example\.com uname -a/.test(out), out)
    check("ssh: contraseña fuera de argv", !/ARGS:.*qweasd123/.test(out))
    check("ssh: contraseña entregada por ASKPASS", out.includes("PASS:qweasd123") && out.includes("REQUIRE:force"))
    const sshStore = createCredStore({ key: KEY, minLength: 6 })
    sshStore.setEntry(cred)
    check("ssh: la salida se limpia", !JSON.stringify(scrubSecrets(r.output, sshStore)).includes("qweasd123"))
    check("ssh: acción desconocida", (await runChannelAction("ssh", cred, "request", {})).ok === false)
    check("kind sin canal", (await runChannelAction("database", cred, "exec", {})).ok === false)
  } finally {
    process.env.PATH = oldPath
    rmSync(bin, { recursive: true, force: true })
  }
}

// ===========================================================================
console.log("\n7. KDBX: nada del fichero se queda sin redactar")
// ===========================================================================

{
  const { openKdbxStore } = await import(`${APEX}/core/kdbx.ts`)
  const { syncKdbxToStore } = await import(`${APEX}/cred.ts`)
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const kdbxweb = await import("kdbxweb")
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
console.log("\n8. /cred: respuestas solo para el usuario, fuera del contexto")
// ===========================================================================

{
  const { dropUiOnlyMessages, UI_ONLY_KEY, CRED_HELP } = await import(`${APEX}/cred.ts`)
  const msgs = [
    { role: "user", content: "hola" },
    { role: "assistant", content: "ok", metadata: { other: 1 } },
    { role: "user", content: CRED_HELP, metadata: { [UI_ONLY_KEY]: true } },
    { role: "user", content: "x", metadata: { [UI_ONLY_KEY]: false } },
  ]
  const kept = dropUiOnlyMessages(msgs)
  check("quita los mensajes marcados UI-only", kept.length === 3 && !kept.some((m: any) => m.content === CRED_HELP))
  check("conserva los demás, incluido metadata ajena o false", kept.map((m: any) => m.content).join(",") === "hola,ok,x")
  check("tolera mensajes sin metadata", dropUiOnlyMessages([{ role: "user" }]).length === 1)
  check("el manual documenta todos los subcomandos", ["set", "list", "get", "rm", "kdbx", "learn", "confirm", "apex_cred"].every((w) => CRED_HELP.includes(w)))
  check("el manual dice que no queda en el contexto", /no queda en el contexto/.test(CRED_HELP))
}

{
  const { dropUiOnlyMessages, UI_ONLY_KEY, credNoticeText, ACP_NOTICE, CRED_HELP } = await import(`${APEX}/cred.ts`)
  const ui = (content: string) => ({ role: "user", content, metadata: { [UI_ONLY_KEY]: true } })
  const echo = { role: "assistant", content: [{ type: "text", text: "eco" }] }
  const work = { role: "assistant", content: [{ type: "text", text: "a" }, { type: "tool-call", toolCallId: "t1" }] }
  const sys = { role: "system", content: "s" }

  const shown = dropUiOnlyMessages([{ role: "user", content: "hola" }, ui("help"), sys], { keepTrailing: true })
  check("keepTrailing conserva la respuesta que cierra la petición (aunque siga un system)", shown.length === 3 && shown[1].content === "help")
  check("sin keepTrailing también la quita", dropUiOnlyMessages([ui("help")]).length === 0)

  const later = dropUiOnlyMessages(
    [{ role: "user", content: "hola" }, ui("help"), echo, { role: "user", content: "sigue" }, work],
    { keepTrailing: true },
  )
  check("en peticiones siguientes quita la respuesta y su eco", later.map((m: any) => m.role).join(",") === "user,user,assistant")
  check("no confunde con el eco una respuesta con herramientas", later[2] === work)
  check("dos respuestas seguidas: un solo eco quitado", dropUiOnlyMessages([ui("a"), ui("b"), echo, echo]).length === 1)

  const text = credNoticeText(CRED_HELP)
  check("el aviso empieza por la marca de acpbridge", text.startsWith(ACP_NOTICE))
  check("el aviso lleva el manual entero", text.includes(CRED_HELP))
}

{
  // `/cred` y `/cred help` despiertan la sesión (si no, el synthetic se queda en la bandeja y no se ve).
  const { register, CRED_HELP } = await import(`${APEX}/cred.ts`)
  const { tmpdir } = await import("node:os")
  const calls: any[] = []
  let command: any
  const ctx: any = {
    location: { directory: tmpdir() },
    storage: { get: () => Effect.succeed(undefined), set: () => Effect.void },
    session: {
      hook: () => Effect.void,
      synthetic: (input: any) => Effect.sync(() => { calls.push(input) }),
    },
    command: { transform: (fn: any) => Effect.sync(() => fn({ add: (c: any) => { command = c } })) },
    tool: { transform: () => Effect.void },
  }
  const config = { enabled: true, minLength: 6, llm: { enabled: false }, kdbx: { enabled: false } }
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* (register(ctx, config) as Effect.Effect<void, never, Scope.Scope>)
    for (const text of ["", "help"]) yield* (command.execute({ sessionID: "ses_x", prompt: { text } }) as Effect.Effect<void>)
  })))
  check("/cred sin argumentos muestra el manual", calls[0]?.text?.includes(CRED_HELP))
  check("/cred help muestra el manual", calls[1]?.text?.includes(CRED_HELP))
  check("la respuesta despierta la sesión (resume:true, queue)", calls.every((c) => c.resume === true && c.delivery === "queue"))
  check("la respuesta va marcada solo-UI", calls.every((c) => c.metadata?.apexUiOnly === true))
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
