/**
 * Redaction markers must not break paths (2.4.3). Real case: a .kdbx entry had a protected field equal to the OS
 * username, so `/home/<user>/x` reached the model as `/home/[SECRET:cred:…]/x`, and a miscopied marker gave a tool a
 * broken path. Covered: names of this machine are not indexed as secrets (and warn once, without the value); a literal
 * that is one whole path segment is not masked unless it looks like a random token; markers are stable (same secret,
 * same key, same marker) and old random-IV markers still decrypt.
 * Run: bun test/redact-paths.test.ts
 */
import { homedir, hostname, userInfo } from "node:os"
import { createCipheriv, randomBytes } from "node:crypto"
import { createRedactEngine, looksHighEntropy } from "../core/redact.js"
import { addProjectDirectory, createCredStore } from "../core/cred.js"
import { decryptSecret, encryptMarkerPayload, encryptSecret } from "../core/crypto.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

const KEY = Buffer.alloc(32, 9)
const engineOf = (store: { patterns: () => unknown[] }) =>
  createRedactEngine({ patterns: () => store.patterns() as never, allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })

const warnings: string[] = []
const realWarn = console.warn
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))

console.log("[default passwords and plain words]")
{
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.setEntry({ name: "pg", username: "someone", password: "postgres" })
  store.setEntry({ name: "same", username: "billing", password: "billing" })
  store.setEntry({ name: "word", username: "x", password: "tiburon" })
  store.setEntry({ name: "strong", username: "x", password: "Zq8!vN3#kLp2" })
  const engine = engineOf(store)
  const same = (text: string) => engine.redactText(text) === text
  const masked = (text: string, value: string) => { const out = engine.redactText(text); return out !== text && !out.includes(value) && engine.restoreText(out) === text }
  for (const text of ["un servicio de postgres quedaria como 010_postgres", "n8n-mig-postgres.md", 'FATAL: role "postgres" does not exist', "docker pull postgres:17", "/var/lib/postgresql/data", "the billing service", "postgres://postgres@db/app"])
    check(`ordinary text stays: ${text}`, same(text), engine.redactText(text))
  for (const text of ["POSTGRES_PASSWORD=postgres", 'password: "postgres"', "PGPASSWORD=postgres psql", "postgres://user:postgres@db:5432/app", "mysql -ppostgres", "--password postgres", "ALTER USER x IDENTIFIED BY 'postgres'", '{"password":"postgres"}'])
    check(`where a password goes it is masked: ${text}`, engine.redactText(text) !== text && engine.restoreText(engine.redactText(text)) === text, engine.redactText(text))
  check("the user name in the same URL stays", engine.redactText("postgres://postgres:postgres@db").startsWith("postgres://postgres:[SECRET:"))
  check("a plain word is masked as a whole word", masked("la clave del wifi: tiburon.", "tiburon") && masked("usa tiburon aqui", "tiburon"))
  check("a plain word is not cut out of another one", same("adulttiburonfinder.com tiburones"))
  check("mysql -p glued to a plain word is masked", masked("mysql -ptiburon", "tiburon"))
  check("a strong password is masked anywhere, also glued", masked("xxZq8!vN3#kLp2yy", "Zq8!vN3#kLp2"))
  store.remove("pg")
  check("a removed default password does not come back to ordinary text", same("010_postgres"))
}

console.log("[machine names are not indexed as secrets]")
{
  const user = userInfo().username
  const host = hostname()
  const homeSegment = homedir().split(/[\\/]+/).filter(Boolean).at(-1)!
  addProjectDirectory("/srv/madeup-project-dir/app")
  const store = createCredStore({ key: KEY, minLength: 1 })
  store.setEntry({ name: "login", username: "someone", password: "Zq8!vN3#kLp2", fields: { Account: user, Machine: host.toUpperCase(), Folder: "madeup-project-dir", Home: homeSegment }, protectedFields: ["Account", "Machine", "Folder", "Home"] })
  const engine = engineOf(store)
  const text = `${homedir()}/x ${user} ${host} /srv/madeup-project-dir/app/y pass=Zq8!vN3#kLp2 ${homeSegment}`
  const out = engine.redactText(text)
  check("the OS username stays readable", out.includes(`${homedir()}/x`), out)
  check("the hostname stays readable", out.includes(host), out)
  check("the project directory segment stays readable", out.includes("/srv/madeup-project-dir/app/y"), out)
  check("the real password is still masked", !out.includes("Zq8!vN3#kLp2"), out)
  check("it still works as a credential (kept in the entry)", store.get("login")?.fields?.Account === user)
  engine.redactText(text)
  const mine = warnings.filter((w) => w.includes('"login"') && w.includes("Account"))
  check("warns once per entry+field, naming entry and field", mine.length === 1, warnings)
  check("the warning never carries a value", !warnings.some((w) => w.includes("Zq8!vN3#kLp2") || w.includes("madeup-project-dir") || w.includes(host)))
  check("fields of other names are warned separately", warnings.filter((w) => w.includes('field "Machine"')).length === 1)
  // After the entry changes the old value is retired (kept masked for the process): a machine name must stay out.
  store.setEntry({ name: "login", password: "Zq8!vN3#kLp2", username: "x" })
  check("a retired machine name is not masked either", !engineOf(store).redactText(`/home/${user}/x`).includes("[SECRET:"))
}

console.log("[a literal that is a whole path segment]")
{
  const store = createCredStore({ key: KEY, minLength: 6 })
  store.set("name-like", "billing-service")
  store.set("token-like", "Xk9fQ2mZ7LpR4vTn")
  store.set("short-mixed", "aB3$xY9!")
  const engine = engineOf(store)
  check("a name-like value as an inner path segment is left alone", engine.redactText("open /opt/billing-service/conf.yml") === "open /opt/billing-service/conf.yml")
  check("as the last segment too", engine.redactText("cd /opt/billing-service") === "cd /opt/billing-service")
  check("a Windows path", engine.redactText("C:\\apps\\billing-service\\x.txt") === "C:\\apps\\billing-service\\x.txt")
  check("same value in plain text is masked", engine.redactText("the key is billing-service ok").includes("[SECRET:"))
  check("not a whole segment (suffix): masked", engine.redactText("/opt/billing-service.bak/x").includes("[SECRET:"))
  check("a URL path segment is masked", engine.redactText("https://h.example/reset/billing-service").includes("[SECRET:"))
  check("a relative path (not clearly a filesystem path) is masked", engine.redactText("src/billing-service/x").includes("[SECRET:"))
  check("a random token in a path is masked", !engine.redactText("/var/tmp/Xk9fQ2mZ7LpR4vTn/out").includes("Xk9fQ2mZ7LpR4vTn"))
  check("a random token in a URL is masked", !engine.redactText("https://h.example/api/Xk9fQ2mZ7LpR4vTn?x=1").includes("Xk9fQ2mZ7LpR4vTn"))
  check("a short mixed password in a path is masked", !engine.redactText("/tmp/aB3$xY9!/z").includes("aB3$xY9!"))
  check("high entropy rule", looksHighEntropy("Xk9fQ2mZ7LpR4vTn") && looksHighEntropy("0123456789abcdef0123456789abcdef") && looksHighEntropy("aB3$xY9!") && !looksHighEntropy("billing-service") && !looksHighEntropy("antonio") && !looksHighEntropy("correcthorse"))
}

console.log("[the same secret gives the same marker]")
{
  const a = encryptMarkerPayload("hunter2-secret", KEY)
  check("same secret, same key: same payload", a === encryptMarkerPayload("hunter2-secret", KEY))
  check("another secret: another payload and IV", a !== encryptMarkerPayload("hunter2-secreT", KEY) && a.slice(0, 16) !== encryptMarkerPayload("hunter2-secreT", KEY).slice(0, 16))
  check("another key: another payload", a !== encryptMarkerPayload("hunter2-secret", Buffer.alloc(32, 3)))
  check("it decrypts", decryptSecret(a, KEY) === "hunter2-secret")
  check("encryptSecret stays random (storage payloads)", encryptSecret("x-secret", KEY) !== encryptSecret("x-secret", KEY))
  const engine = createRedactEngine({
    patterns: [{ name: "t", regex: /tok_[a-z0-9]{12}/, confidence: "high", source: "apex" }],
    allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict",
  })
  const m1 = engine.redactText("use tok_abcdefghijkl now")
  const m2 = engine.redactText("later: tok_abcdefghijkl again")
  const marker = (s: string) => s.match(/\[SECRET:[^\]]+\]/)![0]
  check("the engine prints one marker for one secret", marker(m1) === marker(m2), [m1, m2])
  // A marker made before 2.4.3 (random IV, same layout) still restores.
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", KEY, iv)
  const ct = Buffer.concat([cipher.update("tok_abcdefghijkl", "utf8"), cipher.final()])
  const oldPayload = Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")
  check("an old random-IV marker still restores", engine.restoreText(`x [SECRET:t:${oldPayload}] y`) === "x tok_abcdefghijkl y")
}

console.warn = realWarn
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
