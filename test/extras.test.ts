/**
 * Módulo extras: qué servidores MCP se inyectan, con qué entorno, y que los del usuario mandan.
 * 2.1: credential-use ya no se inyecta; apex gestiona el KDBX y bloquea sus escrituras si el MCP sigue configurado.
 * Ejecutar: bun test/extras.test.ts
 */

import { Effect } from "effect"
import type { Scope } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { planExtras, register, CREDENTIAL_USE_SERVER, AST_GREP_SERVER } = await import(`${APEX}/extras.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const { mapCredentialUse, credentialUseWriteRefusal, markCredentialUseSeen, resetCredentialUseSeenForTest, CREDENTIAL_USE_DEFAULT_KDBX } = await import(`${APEX}/core/cred-migrate.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const parse = (raw: Record<string, unknown>) => apexConfigSchema.parse(raw)
const credOf = (config: any, enabled = true) => ({ ...config.cred, enabled })

console.log("\n1. Por defecto")
{
  const config = parse({})
  const plan = planExtras(config.extras, credOf(config))
  check("sin KDBX ni presets: nada que inyectar", Object.keys(plan.servers).length === 0, plan)
  check("sin avisos", plan.warnings.length === 0, plan.warnings)
  check("cred.group por defecto: credential-use", config.cred.group === "credential-use", config.cred.group)
  check("cred.approval por defecto: 15 min, sin límite de peticiones", config.cred.approval.minutes === 15 && config.cred.approval.uses === 0, config.cred.approval)
}

console.log("\n2. credential-use ya no se inyecta")
{
  const config = parse({ cred: { kdbx: { enabled: true, path: "~/vault/x.kdbx", password: "env:MY_KDBX_PW" } } })
  const plan = planExtras(config.extras, credOf(config))
  check("con cred.kdbx no aparece el servidor credential-use", plan.servers[CREDENTIAL_USE_SERVER] === undefined, plan.servers)
  const legacy = parse({ extras: { credentialUse: { enabled: true } } })
  const alone = planExtras(legacy.extras, credOf(legacy))
  check("extras.credentialUse.enabled: no inyecta y avisa de que se retira", alone.servers[CREDENTIAL_USE_SERVER] === undefined && alone.warnings.some((w: string) => /no longer used/.test(w)), alone.warnings)
  const auto = parse({ cred: { kdbx: { enabled: true } } })
  check("auto con cred.kdbx: no inyecta", planExtras(auto.extras, credOf(auto)).servers[CREDENTIAL_USE_SERVER] === undefined)
  const userEntry = parse({ extras: { mcp: { [CREDENTIAL_USE_SERVER]: { type: "local", command: ["npx", "-y", "credential-use-mcp@0"] } } } })
  const withUser = planExtras(userEntry.extras, credOf(userEntry))
  check("una entrada credential-use del usuario NO se inyecta y avisa por qué", withUser.servers[CREDENTIAL_USE_SERVER] === undefined && withUser.warnings.some((w: string) => /is not injected/.test(w)), withUser.warnings)
  check("M6: con extras apagado, una entrada credential-use en la config de apex bloquea las escrituras", (credentialUseWriteRefusal({ configured: true }) ?? "").includes("refuses to write"))
  check("M6: sin entrada, la escritura sigue permitida", credentialUseWriteRefusal({ configured: false }) === null)
}

console.log("\n3. Migración: ruta y contraseña por referencia (core/cred-migrate.ts)")
{
  const file = mapCredentialUse({ extrasCredentialUse: { environment: { CREDUSE_KDBX_PATH: "~/vault/c.kdbx", CREDUSE_KDBX_PASSWORD_FILE: "~/.kdbx-pass", CREDUSE_KDBX_KEYFILE: "~/k.key" } } }, () => true)
  check("ruta de credential-use con ~ expandido", file.path === `${process.env.HOME}/vault/c.kdbx` || file.path.endsWith("/vault/c.kdbx"), file.path)
  check("contraseña por fichero: file:…", file.password?.startsWith("file:") === true && file.password.endsWith("/.kdbx-pass"), file.password)
  check("keyFile mapeado", file.keyFile?.endsWith("/k.key") === true, file.keyFile)
  check("sin entrada MCP: no bloquea", file.configured === false && credentialUseWriteRefusal() === null)

  const env = mapCredentialUse({ mcpEntry: { environment: { CREDUSE_KDBX_PASSWORD_ENV: "MY_PW" } } }, () => true)
  check("contraseña por variable: env:VAR", env.password === "env:MY_PW", env.password)

  const literal = mapCredentialUse({ mcpEntry: { environment: { CREDUSE_KDBX_PASSWORD: "plain-pass" } } }, () => false)
  check("literal: NO se copia y se avisa", literal.password === undefined && !JSON.stringify(literal).includes("plain-pass") && literal.warnings.some((w: string) => /literal/.test(w)), literal)

  const missing = mapCredentialUse({ mcpEntry: { environment: { CREDUSE_KDBX_PATH: "/nope/x.kdbx" } } }, () => false)
  check("fichero mapeado inexistente: aviso, no se crea", missing.warnings.some((w: string) => /does not exist/.test(w)) && missing.path === "/nope/x.kdbx", missing.warnings)
  check("ruta por defecto de credential-use", mapCredentialUse({}, () => false).path?.endsWith(CREDENTIAL_USE_DEFAULT_KDBX.replace(/^~/, "")) === true)

  markCredentialUseSeen()
  check("con credential-use en OpenCode, apex no escribe el KDBX", (credentialUseWriteRefusal() ?? "").includes("refuses to write"))
  resetCredentialUseSeenForTest()
  check("sin esa entrada, la escritura vuelve a permitirse", credentialUseWriteRefusal() === null)
}

console.log("\n4. ast-grep y servidores propios")
{
  const config = parse({
    extras: {
      astGrep: { enabled: true, root: "~/src" },
      mcp: {
        docs: { type: "remote", url: "https://mcp.example.com/mcp", headers: { a: "b" } },
        [AST_GREP_SERVER]: { type: "local", command: ["my-ast-grep"] },
      },
    },
  })
  const plan = planExtras(config.extras, credOf(config))
  check("mcp.<nombre> se pasa tal cual (claves extra incluidas)", (plan.servers.docs as any)?.url === "https://mcp.example.com/mcp" && (plan.servers.docs as any)?.headers?.a === "b", plan.servers.docs)
  check("mcp.<nombre> sustituye al preset del mismo nombre, con aviso", JSON.stringify(plan.servers[AST_GREP_SERVER]?.command) === '["my-ast-grep"]' && plan.warnings.length === 1, plan)

  const preset = planExtras(parse({ extras: { astGrep: { enabled: true, root: "~/src" } } }).extras, null)
  const server = preset.servers[AST_GREP_SERVER]
  check("preset ast-grep: npx ast-grep-edit-mcp@0", JSON.stringify(server?.command) === JSON.stringify(["npx", "-y", "ast-grep-edit-mcp@0"]), server)
  check("root → AST_GREP_ROOT expandido", server?.environment?.AST_GREP_ROOT?.endsWith("/src") === true, server?.environment)
  check("tipo de mcp inválido: la config no valida", !apexConfigSchema.safeParse({ extras: { mcp: { x: { type: "sse" } } } }).success)
}

console.log("\n5. register: inyecta con ctx.mcp.transform, respeta lo del usuario y marca credential-use")
{
  const config = parse({ cred: { kdbx: { enabled: true } }, extras: { astGrep: { enabled: true } } })
  const runWith = async (existing: Record<string, unknown>) => {
    const servers: Record<string, unknown> = { ...existing }
    const ctx: any = {
      mcp: {
        transform: (fn: (editor: any) => void) =>
          Effect.sync(() =>
            fn({
              get: (name: string) => servers[name],
              set: (name: string, value: unknown) => {
                servers[name] = value
              },
            }),
          ),
      },
    }
    await Effect.runPromise(Effect.scoped(register(ctx, { extras: config.extras, cred: credOf(config) }) as Effect.Effect<void, never, Scope.Scope>))
    return servers
  }
  resetCredentialUseSeenForTest()
  const added = await runWith({})
  check("añade ast-grep y no credential-use", Object.keys(added).sort().join() === "ast-grep", Object.keys(added))
  check("sin credential-use en OpenCode: las escrituras de apex siguen permitidas", credentialUseWriteRefusal() === null)
  await runWith({ [CREDENTIAL_USE_SERVER]: { type: "local", command: ["mine"] } })
  check("una entrada credential-use en OpenCode bloquea las escrituras de apex", (credentialUseWriteRefusal() ?? "").includes("refuses to write"))
  resetCredentialUseSeenForTest()
  const noTransform = await Effect.runPromise(Effect.scoped(register({} as any, { extras: config.extras, cred: credOf(config) }) as Effect.Effect<void, never, Scope.Scope>)).then(() => true, () => false)
  check("OpenCode sin ctx.mcp.transform: avisa y sigue", noTransform)
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
