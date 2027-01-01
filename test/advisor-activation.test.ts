/**
 * `core/advisor-session.ts` — actividad del árbol con cursor y cambio de modelo del advisor.
 * Contexto de OpenCode falso y registro en un directorio temporal (inyectables).
 */

import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { vouch } from "./typed-harness.js"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const { Effect } = await import("effect")
const SESSION = await import(`${APEX}/core/advisor-session.ts`)
const FAILOVER = await import(`${APEX}/core/advisor-failover.ts`)
const REGISTRY = await import(`${APEX}/core/registry.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-activation-"))

interface Msg {
  id: string
  type: string
  text?: string
  content?: unknown[]
  metadata?: unknown
}

function ctxWith(messages: Msg[], switches: unknown[] = [], failSwitch = false) {
  return {
    agent: { get: () => Effect.fail(new Error("no agent in this stub")) },
    session: {
      context: () => Effect.succeed(messages),
      switchModel: (input: unknown) => {
        switches.push(input)
        return failSwitch ? Effect.fail(new Error("sin modelo")) : Effect.succeed(undefined)
      },
    },
  } as never
}

/** As typed in Desktop: its mark (core/person-words.ts) is what makes a line `[user]`. */
const userMsg = (id: string, text: string): Msg => {
  vouch(id, text)
  return { id, type: "user", text }
}
const agentMsg = (id: string, text: string): Msg => ({ id, type: "assistant", content: [{ type: "text", text }] })

try {
  // =========================================================================
  console.log("\n## Actividad: cursor en el registro")

  const rootID = "ses_act"
  const first = [userMsg("m1", "arregla el puerto 8080"), agentMsg("m2", "Hecho.")]
  const text1 = await SESSION.takeRootActivityIn(ctxWith(first), rootID, 5000, undefined, dir)
  check("primera vez: entra la actividad", text1.includes("[user] arregla el puerto 8080") && text1.includes("[agent] Hecho."))
  check("primera vez: el cursor queda en el último mensaje", REGISTRY.readRecord(rootID, dir).advisor?.cursor === "m2")

  const text2 = await SESSION.takeRootActivityIn(ctxWith(first), rootID, 5000, undefined, dir)
  check("sin nada nuevo: «(no new activity)»", text2 === "(no new activity)")

  const grown = [...first, userMsg("m3", "ahora el 8081")]
  const text3 = await SESSION.takeRootActivityIn(ctxWith(grown), rootID, 5000, undefined, dir)
  check("lo nuevo y solo lo nuevo", text3.includes("ahora el 8081") && !text3.includes("arregla el puerto"))
  check("cursor avanza al nuevo", REGISTRY.readRecord(rootID, dir).advisor?.cursor === "m3")

  // =========================================================================
  console.log("\n## Actividad: peek no guarda; presupuesto; redact")

  const peekRoot = "ses_peek"
  const peek = await SESSION.peekRootActivity(ctxWith(first), peekRoot, 5000, undefined, dir)
  check("peek: ve el bloque y el cursor propuesto", peek.text.includes("arregla") && peek.cursor === "m2")
  check("peek: no guarda el cursor", REGISTRY.readRecord(peekRoot, dir).advisor === undefined)

  SESSION.saveActivityCursor(peekRoot, peek.cursor, dir)
  check("saveActivityCursor guarda", REGISTRY.readRecord(peekRoot, dir).advisor?.cursor === "m2")
  SESSION.saveActivityCursor(peekRoot, undefined, dir)
  check("saveActivityCursor sin cursor no toca nada", REGISTRY.readRecord(peekRoot, dir).advisor?.cursor === "m2")

  const budgetRoot = "ses_budget"
  const many = Array.from({ length: 6 }, (_, i) => userMsg(`b${i}`, `mensaje ${i} ${"x".repeat(60)}`))
  const small = await SESSION.takeRootActivityIn(ctxWith(many), budgetRoot, 150, undefined, dir)
  check("presupuesto sin cursor: no pasa del tope y se queda con lo más reciente", small.length <= 400 && small.includes("mensaje 5") && !small.includes("mensaje 0"), small.slice(0, 120))

  const redacted = await SESSION.takeRootActivityIn(
    ctxWith([userMsg("r1", "clave secreta-123")]),
    "ses_redact",
    5000,
    (text: string) => text.replaceAll("secreta-123", "[REDACTED]"),
    dir,
  )
  check("el redact se aplica antes de salir", redacted.includes("[REDACTED]") && !redacted.includes("secreta-123"))

  const failing = await SESSION.takeRootActivityIn(
    { session: { context: () => Effect.fail(new Error("x")) } } as never,
    "ses_err",
    5000,
    undefined,
    dir,
  )
  check("error al leer la sesión: sin actividad, sin cursor", failing === "(no new activity)" && REGISTRY.readRecord("ses_err", dir).advisor === undefined)

  // =========================================================================
  console.log("\n## Modelo de la sesión advisor")

  const switches: { sessionID: string; model: { providerID: string; id: string } }[] = []
  const applied = new Map<string, string>()
  const ctx = ctxWith([], switches as unknown[])

  check("sin especificación: no toca nada", (await SESSION.applyAdvisorModel(ctx, "adv_1", undefined, applied)) === false && switches.length === 0)
  check("sin barra: no toca nada", (await SESSION.applyAdvisorModel(ctx, "adv_1", "sinbarra", applied)) === false && switches.length === 0)
  check("modelo vacío tras la barra: no toca nada", (await SESSION.applyAdvisorModel(ctx, "adv_1", "opencode/", applied)) === false)

  const ok1 = await SESSION.applyAdvisorModel(ctx, "adv_1", "opencode/big-pickle", applied)
  check("primera vez: cambia el modelo", ok1 === true && switches.length === 1)
  check("el cambio lleva proveedor y modelo", switches[0]?.sessionID === "adv_1" && switches[0]?.model.providerID === "opencode" && switches[0]?.model.id === "big-pickle")
  check("modelo en uso anotado", FAILOVER.advisorModelInUse() === "opencode/big-pickle")
  check("el mismo modelo no se vuelve a pedir", (await SESSION.applyAdvisorModel(ctx, "adv_1", "opencode/big-pickle", applied)) === true && switches.length === 1)

  await SESSION.applyAdvisorModel(ctx, "adv_1", "otro/modelo", applied)
  check("otro modelo: se vuelve a cambiar", switches.length === 2 && applied.get("adv_1") === "otro/modelo")

  const failApplied = new Map<string, string>()
  const failSwitches: unknown[] = []
  const failCtx = ctxWith([], failSwitches, true)
  const failed1 = await SESSION.applyAdvisorModel(failCtx, "adv_2", "opencode/x", failApplied)
  check("fallo de switchModel: false y no se recuerda", failed1 === false && failApplied.get("adv_2") === undefined)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
// Caché del advisor: clave = agente + acción + recursos normalizados; los procesos solo en kill.
{
  const { generateCacheKey } = await import(`${APEX}/advisor.ts`)
  const same = generateCacheKey("build", "shell", ["ls -la"], "")
  check("caché: recursos con espacios sobrantes → misma clave", same === generateCacheKey("build", "shell", ["ls -la", "ls -la "], ""))
  check("caché: otro agente → otra clave", same !== generateCacheKey("plan", "shell", ["ls -la"], ""))
  check("caché: orden de los recursos no cambia la clave", generateCacheKey("build", "shell", ["a", "b"], "") === generateCacheKey("build", "shell", ["b", "a"], ""))
  check("caché: sin procesos, la clave no depende de la conversación", same === generateCacheKey("build", "shell", ["ls -la"]))
  const kill = generateCacheKey("build", "shell", ["kill 1234"], "PID 1234 · user")
  check("caché: kill con otro proceso afectado → otra clave", kill !== generateCacheKey("build", "shell", ["kill 1234"], "PID 1234 · other"))
  const rootA = generateCacheKey("build", "shell", ["ls -la"], "", "ses_a")
  check("cache: other root session → other key (a chat allow is not reused elsewhere)", rootA !== generateCacheKey("build", "shell", ["ls -la"], "", "ses_b"), rootA)
  check("cache: same root session → same key", rootA === generateCacheKey("build", "shell", ["ls -la"], "", "ses_a"))
}

// ===========================================================================
// Cache of the advisor and MCP calls: OpenCode asks with `resources: ["*"]` and the call's arguments in
// `metadata.input`, so the input joins the key, hashed (never raw: it can hold message text or secrets).
{
  const { createHash } = await import("node:crypto")
  const { readFileSync } = await import("node:fs")
  const ADV = await import(`${APEX}/advisor.ts`)
  const SECRET = "hunter2-message-to-alice"
  const mcp = (input: unknown) => ({ agent: "build", action: "beeper_send_message", resources: ["*"], metadata: { input } })

  // The hook's flow: key, cached verdict within the TTL, else one advisor call whose verdict is stored.
  const cache = new Map<string, { verdict: string; timestamp: number }>()
  let advisorCalls = 0
  const decide = (event: { agent?: string; action: string; resources: readonly string[]; metadata?: Record<string, unknown> }) => {
    const key = ADV.permissionCacheKey(event, "", "ses_root")
    const hit = cache.get(key)
    if (hit && Date.now() - hit.timestamp < 10 * 60 * 1000) return hit.verdict
    advisorCalls++
    cache.set(key, { verdict: "allow", timestamp: Date.now() })
    return "allow"
  }
  decide(mcp({ chatID: "chat_alice", text: "hello" }))
  decide(mcp({ chatID: "chat_mallory", text: "hello" }))
  check("cache: two MCP requests with different input → two advisor calls", advisorCalls === 2, `calls: ${advisorCalls}`)
  decide(mcp({ text: "hello", chatID: "chat_alice" }))
  check("cache: the same MCP input (keys in another order) → served from the cache", advisorCalls === 2, `calls: ${advisorCalls}`)
  decide({ agent: "build", action: "shell", resources: ["ls -la"], metadata: { input: { a: 1 } } })
  decide({ agent: "build", action: "shell", resources: ["ls -la"], metadata: { input: { a: 2 } } })
  check("cache: a request with real resources ignores its metadata (one advisor call)", advisorCalls === 3, `calls: ${advisorCalls}`)

  // Keys of requests that do not key on their input (shell, files) are byte for byte the 2.5.2 key, so verdicts already cached stay valid.
  const old = (agent: string, action: string, resources: string[], processes: string, rootID: string) =>
    createHash("sha256")
      .update(JSON.stringify([agent, action, [...new Set(resources.map((r) => r.trim()))].sort(), processes, rootID]))
      .digest("hex")
      .slice(0, 32)
  check(
    "cache: key unchanged for a request outside the input-keyed list (shell)",
    ADV.permissionCacheKey({ agent: "build", action: "shell", resources: ["ls -la"], metadata: { x: 1 } }, "PID 1", "ses_a") ===
      old("build", "shell", ["ls -la"], "PID 1", "ses_a"),
  )
  check(
    "cache: key unchanged for a request outside the input-keyed list (edit, no metadata)",
    ADV.permissionCacheKey({ action: "edit", resources: ["src/a.ts"] }, "", "ses_a") === old("", "edit", ["src/a.ts"], "", "ses_a"),
  )
  check(
    "cache: generateCacheKey without input keeps the 2.5.2 key",
    ADV.generateCacheKey("build", "shell", ["ls -la"], "", "ses_a") === old("build", "shell", ["ls -la"], "", "ses_a"),
  )
  check(
    "cache: empty resources also key on the input",
    ADV.permissionCacheKey({ action: "x", resources: [], metadata: { input: { a: 1 } } }, "", "r") !==
      ADV.permissionCacheKey({ action: "x", resources: [], metadata: { input: { a: 2 } } }, "", "r"),
  )

  // The inner digest: stable JSON with sorted keys, full SHA-256 (it only feeds the outer key hash).
  const h1 = ADV.inputHash({ b: 2, a: { y: [1, { q: 1, p: 2 }], x: null } })
  const h2 = ADV.inputHash({ a: { x: null, y: [1, { p: 2, q: 1 }] }, b: 2 })
  check("cache: the input hash ignores key order (nested too)", h1 === h2, `${h1} vs ${h2}`)
  check("cache: the inner input digest is the full SHA-256 (64 hex characters)", /^[0-9a-f]{64}$/.test(h1), h1)
  check("cache: array order still counts", ADV.inputHash([1, 2]) !== ADV.inputHash([2, 1]))
  check("cache: stable JSON sorts keys", ADV.stableJson({ b: 1, a: { d: 1, c: 2 } }) === '{"a":{"c":2,"d":1},"b":1}')

  // A `__proto__` key is a key: it must not set the prototype and drop out of the hash.
  check(
    "cache: a __proto__ key counts in the input hash",
    ADV.inputHash(JSON.parse('{"a":1,"__proto__":{"b":2}}')) !== ADV.inputHash({ a: 1 }),
    ADV.stableJson(JSON.parse('{"a":1,"__proto__":{"b":2}}')),
  )
  // Values that are not plain JSON keep what tells them apart.
  check(
    "cache: two different Dates give different keys",
    ADV.permissionCacheKey(mcp({ at: new Date(0) }), "", "r") !== ADV.permissionCacheKey(mcp({ at: new Date(86_400_000) }), "", "r"),
  )
  check("cache: two different Maps give different hashes", ADV.inputHash(new Map([["a", 1]])) !== ADV.inputHash(new Map([["a", 2]])))

  // Requests with a real resource whose decisive input is in the metadata (OpenCode 2.7.0 shapes).
  const fetchAsk = (method: string) => ({ action: "webfetch", resources: ["https://api.example.com/items"], metadata: { method, url: "https://api.example.com/items" } })
  const getKey = ADV.permissionCacheKey(fetchAsk("GET"), "", "r")
  check("cache: GET and POST to the same URL → different keys", getKey !== ADV.permissionCacheKey(fetchAsk("POST"), "", "r"))
  check("cache: the same GET → the same key", getKey === ADV.permissionCacheKey(fetchAsk("GET"), "", "r"))
  const prompt = (text: string) => ({ action: "opencode_session_prompt", resources: ["ses_other"], metadata: { input: { sessionID: "ses_other", text } } })
  check(
    "cache: two session prompts with different text → different keys",
    ADV.permissionCacheKey(prompt("run the tests"), "", "r") !== ADV.permissionCacheKey(prompt("delete the branch"), "", "r"),
  )
  check(
    "cache: opencode_api, opencode_session_create and artifact_publish key on their metadata too",
    ["opencode_api", "opencode_session_create", "artifact_publish"].every(
      (action) =>
        ADV.permissionCacheKey({ action, resources: ["x"], metadata: { input: { a: 1 } } }, "", "r") !==
        ADV.permissionCacheKey({ action, resources: ["x"], metadata: { input: { a: 2 } } }, "", "r"),
    ),
  )

  // Expired entries leave the stored cache on load and before a save.
  {
    const store = new Map<string, unknown>()
    const storage = {
      get: (key: string) => Effect.sync(() => store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
    }
    const now = 1_000_000_000_000
    const ttl = 10 * 60 * 1000
    store.set(
      "apex:advisor:cache",
      JSON.stringify([
        ["old", { verdict: "allow", reason: "", timestamp: now - ttl - 1 }],
        ["fresh", { verdict: "deny", reason: "", timestamp: now - 1000 }],
      ]),
    )
    const loaded = await ADV.loadCache(storage, now)
    check("cache: an expired entry is gone after a load", !loaded.has("old") && loaded.has("fresh"), JSON.stringify([...loaded.keys()]))
    const live = new Map([
      ["stale", { verdict: "allow" as const, reason: "", timestamp: now - ttl - 5 }],
      ["fresh", { verdict: "deny" as const, reason: "", timestamp: now - 1000 }],
    ])
    await ADV.saveCache(storage, live, now)
    const written = JSON.parse(String(store.get("apex:advisor:cache"))) as [string, unknown][]
    check(
      "cache: an expired entry is gone after a save",
      written.length === 1 && written[0]?.[0] === "fresh" && !live.has("stale"),
      JSON.stringify(written.map(([key]) => key)),
    )
  }
  // No raw input in the key or in anything written while the key is made.
  const said: string[] = []
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
  for (const name of Object.keys(saved) as (keyof typeof saved)[]) console[name] = (...args: unknown[]) => void said.push(args.map(String).join(" "))
  let secretKey = ""
  try {
    secretKey = ADV.permissionCacheKey(mcp({ chatID: "chat_alice", text: SECRET }), "", "ses_root")
  } finally {
    Object.assign(console, saved)
  }
  check("cache: the MCP key is a bare hash, no raw input", /^[0-9a-f]{32}$/.test(secretKey) && !secretKey.includes(SECRET), secretKey)
  check("cache: making the key logs nothing (no raw input in logs)", said.length === 0, said.join(" | "))
  const source = readFileSync(`${APEX}/advisor.ts`, "utf8")
  check("cache: the permission hook builds its key with permissionCacheKey", /const cacheKey = permissionCacheKey\(e, /.test(source))
  check(
    "cache: advisor.ts logs no request metadata",
    !/(console\.\w+|pluginLog)\([^\n]*metadata/.test(source),
  )
}
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
