/**
 * Defaults de 2.0: plan encendido, events como nota silenciosa (con el wake de apex_subscribe),
 * daemon lazy para las automations y formas de llamada del bibliotecario en su prompt.
 * Sin modelos, sin servidor, sin daemon real: el estado va a un directorio temporal.
 * Ejecutar: bun test/defaults.test.ts
 */

import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TMP = mkdtempSync(join(tmpdir(), "apex-defaults-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const { ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const LIB = await import(`${APEX}/core/learn-librarian.ts`)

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

// ===========================================================================
console.log("\n## plan: encendido por defecto (index.ts)")

const indexSource = readFileSync(join(APEX, "index.ts"), "utf8")
check("planOn por defecto true", indexSource.includes("const planOn = validatedConfig.modules?.plan ?? true"))
check("plan: false sigue apagándolo (el schema lo acepta)", apexConfigSchema.parse({ modules: { plan: false } }).modules.plan === false)

// ===========================================================================
console.log("\n## events: nota silenciosa por defecto")

const cfg = apexConfigSchema.parse({ events: { subscriptions: [{ promptTemplate: "x" }, { promptTemplate: "y", deliverAs: "prompt" }] } })
const [implicit, explicit] = cfg.events.subscriptions
check("suscripción de config sin deliverAs → synthetic", implicit.deliverAs === "synthetic", JSON.stringify(implicit))
check("suscripción de config sin resume → false (no despierta)", implicit.resume === false)
check("deliverAs: prompt explícito se respeta", explicit.deliverAs === "prompt")

const eventsSource = readFileSync(join(APEX, "events.ts"), "utf8")
check("DEFAULT_DELIVER_AS es synthetic", eventsSource.includes(`const DEFAULT_DELIVER_AS: "synthetic" | "prompt" = "synthetic"`))
check("apex_subscribe conserva el wake (TOOL_DELIVER_AS prompt)", eventsSource.includes(`const TOOL_DELIVER_AS: "synthetic" | "prompt" = "prompt"`) && eventsSource.includes("input.deliverAs ?? TOOL_DELIVER_AS"))

// ===========================================================================
console.log("\n## daemon: no se lanza sin uso")

const emptyPaths = daemonPaths(join(TMP, "state"))
const notStarted = await ensureDaemon({ version: "2.0.0", spawn: false, paths: emptyPaths })
check("ensureDaemon sin spawn y sin daemon → null (nada arranca)", notStarted === null)

const endpointsSource = readFileSync(join(APEX, "endpoints.ts"), "utf8")
check("el servidor apex es local por stdio (sin puerto ni daemon)", endpointsSource.includes('type: "local" as const'))
check("al cargar no se fuerza el daemon por automations", !endpointsSource.includes("!input.automations"))
check("sin sondeo ni recarga de la config MCP (2.1)", !endpointsSource.includes("IDLE_PING_MS") && !endpointsSource.includes("mcp.reload"))

// ===========================================================================
console.log("\n## bibliotecario: formas de llamada en el prompt")

const prompt = LIB.librarianSystemPrompt({ wikiDir: "/w/wiki" })
check("forma de apex_librarian_learn", prompt.includes("tools.apex_librarian_learn({requestID, items:[{type, title, body, evidence, action, target, note}]})"))
check("forma de apex_librarian_stage", prompt.includes("tools.apex_librarian_stage({proposalID, action, target, note})"))
check("forma de apex_librarian_rewrite", prompt.includes("tools.apex_librarian_rewrite({path, content, reason})"))
check("prompt dice que no hace falta search()", prompt.includes("no search() discovery"))

// ===========================================================================
console.log("\n## guard: encendido por defecto, en modo enforce sin reglas propias (2.0.1; enforce desde 2.1)")

const guardOn = indexSource.includes("enabled: userConfig.modules?.guard ?? true")
check("guard encendido por defecto en index.ts", guardOn)
const { decide } = await import(`${APEX}/core/guard.ts`)
const reportNoRules = { mode: "report", fallback: "keep", keep: 500, agents: {} }
const noRule = decide(reportNoRules, { agent: "build", action: "write", resources: ["/work/repo/x.ts"], incoming: "ask" }, { projectDir: "/work/repo", home: "/home/u" })
check("modo informe sin reglas: el permiso no cambia (ask → ask, sin regla)", noRule.effect === "ask" && noRule.rule === undefined)
check("apagado con modules.guard=false", apexConfigSchema.parse({ modules: { guard: false } }).modules.guard === false)
check("guard.mode por defecto enforce (2.1), fallback keep", apexConfigSchema.parse({}).guard.mode === "enforce" && apexConfigSchema.parse({}).guard.fallback === "keep")
{
  const { createDefaultGuardConfig } = await import(`${APEX}/guard.ts`)
  const { learnBlockers } = await import(`${APEX}/core/learn-librarian.ts`)
  check("guard enforce sin reglas propias: learnBlockers no avisa", learnBlockers({ ...createDefaultGuardConfig(), enabled: true }).length === 0)
}
const template = readFileSync(join(APEX, "opencode-apex.jsonc"), "utf8")
check("plantilla opencode-apex.jsonc: guard true", /"guard":\s*true/.test(template) && !/"guard":\s*false/.test(template))
const guardSource = readFileSync(join(APEX, "guard.ts"), "utf8")
const perCallLogs = guardSource.match(/console\.log\(/g)?.length ?? 0
check("guard.ts: un solo console.log, y va tras APEX_GUARD_TRACE", perCallLogs === 1 && /if \(process\.env\.APEX_GUARD_TRACE\)\s*\n\s*console\.log\(/.test(guardSource))
check("guard.ts: el arranque es un único logInfo", (guardSource.match(/Effect\.logInfo\(/g)?.length ?? 0) === 1)

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
