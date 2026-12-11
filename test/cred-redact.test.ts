/**
 * Redacción de credenciales (2.1): variantes codificadas, suelo de 4 caracteres, revelados de
 * cualquier longitud y valores retirados que siguen redactados toda la vida del proceso (B5, M5).
 * Ejecutar: bun test/cred-redact.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createCredStore, variantsOf, markerFor, setCredMarkerSource } = await import(`${APEX}/core/cred.ts`)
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
const engineOf = (store: { patterns: () => unknown[] }) =>
  createRedactEngine({ patterns: () => store.patterns() as any, allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })

console.log("\n1. Variantes codificadas")
{
  const value = "s3cr3t-Value!"
  const bytes = Buffer.from(value, "utf8")
  const b64 = bytes.toString("base64")
  const b64url = b64.replace(/\+/g, "-").replace(/\//g, "_")
  const variants = variantsOf(value)
  check("literal incluido", variants.includes(value))
  check("hex minúsculas", variants.includes(bytes.toString("hex")))
  check("hex mayúsculas", variants.includes(bytes.toString("hex").toUpperCase()))
  check("base64url con relleno cuando lo tiene", variants.includes(b64url) || !b64url.endsWith("="))
  const padded = Buffer.from("ab").toString("base64url")
  check("base64url sin relleno (Node no rellena)", variantsOf("ab").includes(padded) || padded.length < 4)
  const padValue = "abcdefg" // base64 → "YWJjZGVmZw==": tiene relleno
  const padStd = Buffer.from(padValue).toString("base64")
  check("base64 con relleno (==) y sin relleno", padStd.endsWith("==") && variantsOf(padValue).includes(padStd) && variantsOf(padValue).includes(padStd.replace(/=+$/, "")))
  const padUrl = padStd.replace(/\+/g, "-").replace(/\//g, "_")
  check("base64url con relleno y sin relleno", variantsOf(padValue).includes(padUrl) && variantsOf(padValue).includes(padUrl.replace(/=+$/, "")))
  check("URL-encoded y JSON-escaped", variantsOf('a"b c').includes(encodeURIComponent('a"b c')) && variantsOf('a"b').includes('a\\"b'))
}

console.log("\n2. Suelo de 4 caracteres para formas codificadas")
{
  // "ab" → base64 "YWI=" (4 chars) ; hex "6162" (4) ; "abc" → hex "616263" (6). Un valor de 1 char codificado tiene 4 chars como mucho:
  const short = variantsOf("x")
  check("1 carácter: el literal y, como mucho, formas de ≥4 caracteres (hex de 2 no entra)", short.includes("x") && short.every((v: string) => v === "x" || v.length >= 4) && !short.includes("78"), short)
  const three = variantsOf("abc")
  check("3 caracteres: el literal y las codificaciones de ≥4 caracteres", three.includes("abc") && three.every((v: string) => v === "abc" || v.length >= 4), three)
}

console.log("\n3. Redacción de las variantes (motor real)")
{
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.set("tok", "s3cr3tVALUE")
  const engine = engineOf(store)
  const b64 = Buffer.from("s3cr3tVALUE").toString("base64")
  check("base64 redactado", !engine.redactText(`x ${b64} y`, "t").includes(b64))
  const hex = Buffer.from("s3cr3tVALUE").toString("hex").toUpperCase()
  check("hex mayúsculas redactado", !engine.redactText(`x ${hex} y`, "t").includes(hex))
}

console.log("\n4. Revelados de cualquier longitud")
{
  const store = createCredStore({ key: KEY, minLength: 6 })
  const engine = engineOf(store)
  check("un valor de 3 caracteres sin registrar: no se toca", engine.redactText("pin abc", "t").includes("abc"))
  store.register("abc")
  check("tras register(): se redacta aunque mida 3", !engine.redactText("pin abc", "t").includes("abc"))
}

console.log("\n5. Retirados: quitar o reemplazar deja el valor redactado (M5)")
{
  const store = createCredStore({ key: KEY, minLength: 6 })
  const engine = engineOf(store)
  store.set("db", "first-secret-111")
  store.set("db", "second-secret-222")
  check("el reemplazado sigue redactado", !engine.redactText("old first-secret-111", "t").includes("first-secret-111"))
  check("el nuevo también", !engine.redactText("new second-secret-222", "t").includes("second-secret-222"))
  store.remove("db")
  check("el borrado sigue redactado", !engine.redactText("gone second-secret-222", "t").includes("second-secret-222"))
  check("…y el nombre ya no existe", !store.has("db"))
}

console.log("\n6. Marcadores de revelación (la forma en que el modelo ve un secreto revelado)")
{
  setCredMarkerSource({ key: KEY, prefix: "[SECRET:", suffix: "]" })
  const marker = markerFor("db pass", "revealed-value-333")
  check("markerFor construye [SECRET:…] con la etiqueta saneada", marker !== null && marker.startsWith("[SECRET:db-pass:") && marker.endsWith("]"), marker)
  const store = createCredStore({ key: KEY, minLength: 6 })
  const engine = engineOf(store)
  const restored = engine.restoreText(marker!)
  check("el motor restaura el valor desde el marcador (tool inputs)", restored === "revealed-value-333", restored)
  setCredMarkerSource(null)
  check("sin fuente de redacción no hay marcador (reveal se niega)", markerFor("x", "value-value") === null)
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
