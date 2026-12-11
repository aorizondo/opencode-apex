/**
 * KDBX del lado del servidor (B6): kdbxweb va en el bundle dist/kdbxweb.cjs con @xmldom/xmldom 0.8
 * (>= 0.8.15), sin escribir globales, y el ida y vuelta conserva valores difíciles (CDATA, `]]>`,
 * entidades, comentarios, campos protegidos y el grupo).
 * Requiere `npm run build` (o `node scripts/build-kdbx.mjs`), que lo hace `npm test`.
 * Ejecutar: bun test/cred-xml.test.ts
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { loadKdbxweb, openKdbxStore, xmldomVersion, XMLDOM_MIN_VERSION } = await import(`${APEX}/core/kdbx.ts`)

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

console.log("\n1. Versión de xmldom en el bundle")
{
  const version = xmldomVersion()
  const [major, minor, patch] = version.split(".").map(Number)
  check("el bundle lleva @xmldom/xmldom 0.8.x >= 0.8.15", major === 0 && minor === 8 && patch! >= 15, version)
  check("la versión mínima del código es 0.8.15", XMLDOM_MIN_VERSION === "0.8.15")
  const direct = createRequire(import.meta.url)("@xmldom/xmldom/package.json").version as string
  check("coincide con el paquete directo del proyecto", direct === version, { direct, version })
  check("el bundle existe en dist/", existsSync(join(APEX, "dist", "kdbxweb.cjs")))
}

console.log("\n2. Sin globales")
{
  const hadDOMParser = "DOMParser" in globalThis
  const hadSerializer = "XMLSerializer" in globalThis
  loadKdbxweb()
  check("cargar kdbxweb no define DOMParser", ("DOMParser" in globalThis) === hadDOMParser)
  check("cargar kdbxweb no define XMLSerializer", ("XMLSerializer" in globalThis) === hadSerializer)
}

console.log("\n3. Ida y vuelta con valores difíciles")
{
  const dir = mkdtempSync(join(tmpdir(), "apex-xml-"))
  try {
    const path = join(dir, "rt.kdbx")
    const tricky = 'a]]>b & <c> "q" \'s\' <!-- not a comment --> €ñ'
    const kdbx = await openKdbxStore({ path, password: "xml-pass", createIfMissing: true, dbName: "credentials", group: "credential-use" })
    kdbx.set({
      name: "tricky",
      username: "u&v",
      password: tricky,
      url: "https://api.example.com/x?y=1&z=2",
      notes: "line1\nline2 <tag/>",
      fields: { token: "tok_]]>_<>&", header: "x-api-key" },
      protectedFields: ["token"],
      kind: "api-key",
    })
    writeFileSync(path, Buffer.from(await kdbx.bytes()))
    const again = await openKdbxStore({ path, password: "xml-pass", createIfMissing: false })
    const back = again.get("tricky")
    check("contraseña con CDATA, ]]> y entidades", back?.password === tricky, back?.password)
    check("usuario con &", back?.username === "u&v", back?.username)
    check("notas con saltos de línea y etiquetas", back?.notes === "line1\nline2 <tag/>", back?.notes)
    check("campo protegido intacto", back?.fields.token === "tok_]]>_<>&" && back?.protectedFields.includes("token"), back?.fields)
    check("kind sobrevive", back?.kind === "api-key", back?.kind)
    check("header sobrevive", back?.fields.header === "x-api-key", back?.fields)
    check("el grupo credential-use existe bajo la raíz", back?.group === "credentials/credential-use", back?.group)
    const kdbxweb = loadKdbxweb()
    const creds = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString("xml-pass"), null)
    const raw = readFileSync(path)
    const loaded = await kdbxweb.Kdbx.load(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer, creds)
    {
      // Una base con la papelera ACTIVA (ajuste del usuario): apex la deja así y los borrados van a la papelera.
      const binPath = join(dir, "bin.kdbx")
      const binDb = kdbxweb.Kdbx.create(creds, "credentials")
      binDb.meta.recycleBinEnabled = true
      writeFileSync(binPath, Buffer.from(await binDb.save()))
      const bin = await openKdbxStore({ path: binPath, password: "xml-pass", createIfMissing: false })
      bin.set({ name: "keep-me", username: "", password: "keep-secret-value-1", url: "", notes: "", fields: {}, protectedFields: [], kind: "generic" })
      bin.set({ name: "keep-me", username: "", password: "keep-secret-value-2", url: "", notes: "", fields: {}, protectedFields: [], kind: "generic" })
      bin.remove("keep-me")
      writeFileSync(binPath, Buffer.from(await bin.bytes()))
      const binRaw = readFileSync(binPath)
      const reread = await kdbxweb.Kdbx.load(binRaw.buffer.slice(binRaw.byteOffset, binRaw.byteOffset + binRaw.byteLength) as ArrayBuffer, creds)
      check("con la papelera del usuario activa, sigue activa", reread.meta.recycleBinEnabled === true, reread.meta.recycleBinEnabled)
      const binGroup = reread.meta.recycleBinUuid ? reread.getGroup(reread.meta.recycleBinUuid) : undefined
      check("el borrado va a la papelera (no se pierde del fichero)", (binGroup?.entries.length ?? 0) === 1, binGroup?.entries.length)
      const reopened = await openKdbxStore({ path: binPath, password: "xml-pass", createIfMissing: false })
      check("para apex la entrada borrada ya no existe", reopened.get("keep-me") === undefined)
      check("el historial de KeePassXC conserva la versión anterior (pushHistory al editar)", (binGroup?.entries[0]?.history.length ?? 0) >= 1, binGroup?.entries[0]?.history.length)
    }
    // Segunda vuelta: escribir lo leído no cambia los valores.
    again.set({ ...back!, notes: "changed" })
    writeFileSync(path, Buffer.from(await again.bytes()))
    const third = await openKdbxStore({ path, password: "xml-pass", createIfMissing: false })
    check("segunda escritura: el resto no cambia", third.get("tricky")?.password === tricky && third.get("tricky")?.notes === "changed")
    check("contraseña errónea no abre", await openKdbxStore({ path, password: "wrong", createIfMissing: false }).then(() => false, () => true))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
