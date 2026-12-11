/**
 * Almacén del KDBX de apex (core/cred-store.ts): formato, permisos, cerrojo entre procesos,
 * conflicto de hash con reapertura de una sola vez, escritura bloqueada y avisos de cambios.
 * Ejecutar: bun test/cred-store.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { CredFile, realPathOf } = await import(`${APEX}/core/cred-store.ts`)
const { openKdbxStore, publicMeta } = await import(`${APEX}/core/kdbx.ts`)
const { mkdtempSync, rmSync, statSync, writeFileSync, existsSync, utimesSync, readFileSync, readdirSync, renameSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")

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

const dir = mkdtempSync(join(tmpdir(), "apex-cred-store-"))
const PASS = "store-master-pass"
const fileAt = (name: string, extra: Record<string, unknown> = {}) =>
  new CredFile({ path: join(dir, name), password: PASS, createIfMissing: true, group: "credential-use", watch: false, ...extra })
const entry = (name: string, password: string, kind = "http-bearer") => ({
  name,
  username: "svc",
  password,
  url: "https://api.example.com/v1",
  notes: "",
  fields: { header: "x-api-key" },
  protectedFields: [] as string[],
  kind,
})

try {
  console.log("\n1. Formato credential-use, grupo y permisos")
  {
    const file = fileAt("format.kdbx")
    await file.write((kdbx: any) => {
      kdbx.set(entry("github", "ghp-secret-value-1"))
    })
    check("el fichero existe tras la primera alta", existsSync(join(dir, "format.kdbx")))
    const mode = statSync(join(dir, "format.kdbx")).mode & 0o777
    check("permisos 0600", mode === 0o600, mode.toString(8))
    const names = await file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name))
    check("título = nombre", names.join() === "github", names)
    const record = await file.read((kdbx: any) => kdbx.get("github"))
    check("apex:kind se guarda y se lee como kind", record.kind === "http-bearer", record.kind)
    check("el campo header sobrevive", record.fields.header === "x-api-key", record.fields)
    const meta = publicMeta(record)
    check("los metadatos públicos no llevan el secreto", !JSON.stringify(meta).includes("ghp-secret-value-1"), meta)
    const raw = readFileSync(join(dir, "format.kdbx"))
    check("el fichero no contiene el secreto en claro", !raw.includes("ghp-secret-value-1"))
    check("sin temporales sueltos", !require("node:fs").readdirSync(dir).some((f: string) => f.endsWith(".tmp")))
    // El grupo de las entradas nuevas: cred.group.
    const grouped = await file.read((kdbx: any) => kdbx.get("github").group)
    check("la entrada queda en el subgrupo configurado (credential-use)", grouped === "credentials/credential-use", grouped)
  }

  console.log("\n2. Escritura reabre y reaplica una vez si el fichero cambió (hash)")
  {
    const path = join(dir, "conflict.kdbx")
    const file = fileAt("conflict.kdbx")
    await file.write((kdbx: any) => kdbx.set(entry("base", "base-secret-000")))
    let runs = 0
    const other = await openKdbxStore({ path, password: PASS, createIfMissing: false })
    await file.write(async (kdbx: any) => {
      runs++
      kdbx.set(entry(`mine-${runs}`, `mine-secret-${runs}00`))
      if (runs === 1) {
        // Otra app escribe mientras esta operación trabaja: el hash del paso 1 deja de valer.
        other.set(entry("theirs", "theirs-secret-999"))
        writeFileSync(path, Buffer.from(await other.bytes()))
      }
    })
    check("la operación se aplicó tras reabrir (2 pasadas)", runs === 2, runs)
    const names = await file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name).sort())
    check("lo de la otra app no se pierde", names.includes("theirs"), names)
    check("y lo nuestro queda", names.includes("mine-2"), names)
  }

  console.log("\n3. Un cambio en cada pasada: falla sin escribir")
  {
    const path = join(dir, "always.kdbx")
    const file = fileAt("always.kdbx")
    await file.write((kdbx: any) => kdbx.set(entry("base", "base-secret-000")))
    const before = readFileSync(path)
    let runs = 0
    const other = await openKdbxStore({ path, password: PASS, createIfMissing: false })
    const failure = await file
      .write(async (kdbx: any) => {
        runs++
        kdbx.set(entry(`x${runs}`, `secret-x-${runs}00`))
        other.set(entry(`o${runs}`, `secret-o-${runs}00`))
        writeFileSync(path, Buffer.from(await other.bytes()))
      })
      .then(() => null, (error: Error) => error.message)
    check("falla con un mensaje claro", typeof failure === "string" && /changed while it was being saved/.test(failure), failure)
    check("se intentó dos veces como mucho", runs === 2, runs)
    const after = readFileSync(path)
    check("el fichero quedó como lo dejó la otra app (nada escrito por nosotros)", !after.equals(before))
    const names = await file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name).sort())
    check("ninguna de nuestras entradas se guardó", !names.some((n: string) => n.startsWith("x")), names)
  }

  console.log("\n4. Cerrojo entre procesos")
  {
    const file = fileAt("locked.kdbx", { lockWaitMs: 150 })
    await file.write((kdbx: any) => kdbx.set(entry("base", "base-secret-000")))
    const lock = join(dir, "locked.kdbx.apex-lock")
    writeFileSync(lock, `999999 ${Date.now()}\n`)
    const error = await file.write((kdbx: any) => kdbx.set(entry("blocked", "blocked-secret-1"))).then(() => null, (e: Error) => e.message)
    check("con otro proceso dentro del cerrojo, escribir falla", typeof error === "string" && /locked by another process/.test(error), error)
    check("el cerrojo ajeno no se borra", existsSync(lock))
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)
    await file.write((kdbx: any) => kdbx.set(entry("after-stale", "after-stale-secret-1")))
    check("un cerrojo abandonado (> 30 s) se retira y se escribe", !existsSync(lock))
    const names = await file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name))
    check("la escritura tras el cerrojo abandonado queda", names.includes("after-stale"), names)
  }

  console.log("\n5. Escrituras en cola por ruta real")
  {
    const file = fileAt("queue.kdbx")
    await file.write((kdbx: any) => kdbx.set(entry("q0", "queue-secret-000")))
    const alias = join(dir, "queue-link.kdbx")
    require("node:fs").symlinkSync(join(dir, "queue.kdbx"), alias)
    check("ruta real: un enlace resuelve al mismo fichero", realPathOf(alias) === realPathOf(join(dir, "queue.kdbx")))
    const a = new CredFile({ path: alias, password: PASS, createIfMissing: false, group: "credential-use", watch: false })
    await Promise.all([
      file.write((kdbx: any) => kdbx.set(entry("q1", "queue-secret-111"))),
      a.write((kdbx: any) => kdbx.set(entry("q2", "queue-secret-222"))),
    ])
    const names = await file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name).sort())
    check("dos escrituras concurrentes por enlace y ruta: ambas quedan", names.includes("q1") && names.includes("q2"), names)
  }

  console.log("\n6. Escritura bloqueada por el guardián (credential-use en OpenCode)")
  {
    const file = fileAt("guarded.kdbx", { writeGuard: () => "refused: credential-use is configured" })
    const error = await file.write((kdbx: any) => kdbx.set(entry("g", "guarded-secret-1"))).then(() => null, (e: Error) => e.message)
    check("no se escribe y el motivo se devuelve", error === "refused: credential-use is configured", error)
    check("el fichero no se creó", !existsSync(join(dir, "guarded.kdbx")))
  }

  console.log("\n7. No se crea el fichero si createIfMissing es false")
  {
    const file = fileAt("nocreate.kdbx", { createIfMissing: false })
    const error = await file.write((kdbx: any) => kdbx.set(entry("n", "nocreate-secret-1"))).then(() => null, (e: Error) => e.message)
    check("falla con KDBX no existe", typeof error === "string" && /no existe/.test(error), error)
    check("y no se crea", !existsSync(join(dir, "nocreate.kdbx")))
  }

  console.log("\n8. Oyentes: cambios de este proceso y externos, solo metadatos")
  {
    const file = fileAt("events.kdbx")
    const seen: any[] = []
    file.onChange((changes: any[]) => seen.push(...changes))
    await file.write((kdbx: any) => kdbx.set(entry("ev", "events-secret-1")))
    check("alta propia: 'added' con origen tool", seen.some((c) => c.action === "added" && c.name === "ev" && c.source === "tool"), seen)
    check("el evento no lleva el secreto", !JSON.stringify(seen).includes("events-secret-1"))
    const other = await openKdbxStore({ path: join(dir, "events.kdbx"), password: PASS, createIfMissing: false })
    other.set(entry("ev", "events-secret-2"))
    writeFileSync(join(dir, "events.kdbx"), Buffer.from(await other.bytes()))
    await file.read(() => undefined)
    check("cambio externo: 'updated' con origen file", seen.some((c) => c.action === "updated" && c.name === "ev" && c.source === "file"), seen)
  }

  // KeePassXC-style safe save: it writes a temporary file and renames it over the database. It is
  // simulated here (keepassxc-cli is not installed): no KeePassXC process is involved.
  const keepassSafeSave = async (name: string): Promise<void> => {
    const other = await openKdbxStore({ path: join(dir, "safe.kdbx"), password: PASS, createIfMissing: false })
    other.set(entry(name, `${name}-secret-value-1`))
    const tmp = join(dir, `safe.kdbx.${name}.tmp`)
    writeFileSync(tmp, Buffer.from(await other.bytes()), { mode: 0o600 })
    renameSync(tmp, join(dir, "safe.kdbx"))
  }

  console.log("\n9. Guardado seguro de KeePassXC (temporal + renombrado) entre la apertura y la escritura")
  {
    const file = fileAt("safe.kdbx")
    await file.write((kdbx: any) => kdbx.set(entry("base", "base-secret-000")))
    let runs = 0
    await file.write(async (kdbx: any) => {
      runs++
      kdbx.set(entry(`apex-${runs}`, `apex-secret-${runs}00`))
      // KeePassXC saves between apex's open and its rename: the hash no longer matches.
      if (runs === 1) await keepassSafeSave("keepassxc-added")
    })
    check("el guardado seguro se detecta: apex reabre y reaplica una vez", runs === 2, runs)
    const names = await file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name).sort())
    check("la entrada de KeePassXC queda", names.includes("keepassxc-added"), names)
    check("lo de la pasada anulada no se guarda; lo de la reaplicada sí", !names.includes("apex-1") && names.includes("apex-2"), names)
    check("sin temporales sueltos tras el guardado seguro", !readdirSync(dir).some((f: string) => f.endsWith(".tmp")))

    let failRuns = 0
    const failure = await file
      .write(async (kdbx: any) => {
        failRuns++
        kdbx.set(entry(`b${failRuns}`, `b-secret-${failRuns}00`))
        await keepassSafeSave(`kp-${failRuns}`)
      })
      .then(() => null, (error: Error) => error.message)
    check("KeePassXC guarda en cada pasada: falla sin escribir encima", typeof failure === "string" && /changed while it was being saved/.test(failure), failure)
    check("se intentó dos veces como mucho", failRuns === 2, failRuns)
    const after = await file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name).sort())
    check("lo último que guardó KeePassXC queda; nuestras entradas no", after.includes("kp-2") && !after.includes("b2") && !after.includes("b1"), after)

    // The watcher sees the safe save (new inode, new mtime) as an external change with source "file".
    const watched = fileAt("safe.kdbx", { watch: true })
    const seen: { action: string; name: string; source: string }[] = []
    watched.onChange((changes: { action: string; name: string; source: string }[]) => seen.push(...changes))
    await watched.read(() => undefined)
    watched.watchFile()
    await keepassSafeSave("watched-ext")
    await new Promise((done) => setTimeout(done, 1200))
    check("watcher: el guardado seguro aparece como cambio externo", seen.some((c) => c.action === "added" && c.name === "watched-ext" && c.source === "file"), seen)
    watched.close()
  }

  console.log("\n10. Formato para KeePassXC: KDBX4, Argon2 y fichero clave")
  {
    const file = fileAt("kp-format.kdbx")
    await file.write((kdbx: any) => kdbx.set(entry("fmt", "fmt-secret-value-1")))
    const raw = readFileSync(join(dir, "kp-format.kdbx"))
    check("KDBX4 (versión mayor 4 en la cabecera)", raw.readUInt16LE(10) === 4, raw.readUInt16LE(10))
    const argon2d = Buffer.from("EF636DDF8C29444B91F7A9A403E30A0C", "hex")
    const argon2id = Buffer.from("9E298B1956DB4773B23DFC3EC6F0A1E6", "hex")
    check("KDF Argon2 (d o id) en la cabecera", raw.includes(argon2d) || raw.includes(argon2id))
    const keyPath = join(dir, "kp.key")
    writeFileSync(keyPath, "keyfile-material-0123456789abcdef")
    const keyed = new CredFile({ path: join(dir, "keyed.kdbx"), password: PASS, keyFile: keyPath, createIfMissing: true, group: "credential-use", watch: false })
    await keyed.write((kdbx: any) => kdbx.set(entry("keyed", "keyed-secret-000")))
    const withKey = await keyed.read((kdbx: any) => kdbx.get("keyed")?.password)
    check("con fichero clave, se abre y lee", withKey === "keyed-secret-000", withKey)
    const noKey = await fileAt("keyed.kdbx").read(() => undefined).then(() => null, (error: Error) => error.message)
    check("sin el fichero clave, no se abre (como KeePassXC)", typeof noKey === "string", noKey)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
