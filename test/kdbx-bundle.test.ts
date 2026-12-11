/**
 * kdbxweb from the bundle (scripts/build-kdbx.mjs → dist/kdbxweb.cjs): it carries @xmldom/xmldom >= 0.8.15,
 * writes no globals, and reads a KDBX written by another program (test/fixtures/xmldom-bundle.kdbx,
 * password "fixture-pass"). Needs `npm run build` first (the npm test script does it).
 * Run: bun test/kdbx-bundle.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { existsSync } = await import("node:fs")

// Before loading anything from apex: the bundle must not leave DOM globals behind.
const globalsBefore = { DOMParser: typeof (globalThis as any).DOMParser, XMLSerializer: typeof (globalThis as any).XMLSerializer }

const kdbx = await import(`${APEX}/core/kdbx.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

console.log("bundle: present, with the patched xmldom")
{
  check("dist/kdbxweb.cjs exists", existsSync(`${APEX}/dist/kdbxweb.cjs`))
  const version = kdbx.xmldomVersion()
  const [major, minor, patch] = version.split(".").map(Number)
  check(`xmldom ${version} is the 0.8 line, >= ${kdbx.XMLDOM_MIN_VERSION}`, major === 0 && minor === 8 && patch >= 15)
  check("minimum accepted version is 0.8.15", kdbx.XMLDOM_MIN_VERSION === "0.8.15")
  check("no DOMParser global before loading", globalsBefore.DOMParser === "undefined")
  check("no XMLSerializer global before loading", globalsBefore.XMLSerializer === "undefined")
  check("no DOMParser global after loading", typeof (globalThis as any).DOMParser === "undefined")
  check("no XMLSerializer global after loading", typeof (globalThis as any).XMLSerializer === "undefined")
}

console.log("reading an existing KDBX file")
{
  const path = `${APEX}/test/fixtures/xmldom-bundle.kdbx`
  const store = await kdbx.openKdbxStore({ path, password: "fixture-pass" })
  const entries = store.entries()
  check("one entry", entries.length === 1)
  const e = store.get("fixture-srv")
  check("title, under the apex group", e !== undefined && (e.group ?? "").endsWith("/apex"))
  check("username", e?.username === "fixture-user")
  check("password", e?.password === "fixture-secret-1")
  check("kind from apex:kind", e?.kind === "ssh")
  check("protected custom field read as a secret", e?.fields.token === "fixture-token-2" && e?.protectedFields.includes("token") === true)
  check("secretValues includes the password", store.secretValues().includes("fixture-secret-1"))
  check("wrong password does not open", await kdbx.openKdbxStore({ path, password: "wrong" }).then(() => false, () => true))
  check("no DOM globals after reading", typeof (globalThis as any).DOMParser === "undefined")
}

console.log(`\n${passed} ok, ${failed} failed`)
if (failed) process.exit(1)
