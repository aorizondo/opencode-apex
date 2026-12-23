/**
 * Apex Extras: servidores MCP que apex añade a la config de OpenCode (`ctx.mcp.transform`).
 *
 * - `astGrep` → servidor `ast-grep` (ast-grep-edit-mcp): búsqueda y reescritura estructural.
 * - `mcp.<nombre>` → cualquier otro servidor, con la forma de una entrada de `mcp.servers` de opencode.json.
 *
 * 2.1: el servidor `credential-use` ya NO se inyecta: apex gestiona las credenciales (cred.ts,
 * apex_cred_*). `extras.credentialUse` se acepta por compatibilidad y solo produce avisos. Si la
 * configuración MCP de OpenCode todavía tiene un servidor `credential-use`, apex no escribe el KDBX
 * (dos escritores se pisarían): core/cred-migrate.ts lo marca aquí.
 *
 * Un servidor con el mismo nombre en la config del usuario manda: apex no lo toca.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { CredConfig, ExtrasConfig } from "./core/config.js"
import { featureOff, hostHas } from "./core/compat.js"
import { CREDENTIAL_USE_SERVER, markCredentialUseSeen } from "./core/cred-migrate.js"
import { expandHome } from "./cred.js"

export type { ExtrasConfig }

export { CREDENTIAL_USE_SERVER }
export const AST_GREP_SERVER = "ast-grep"
/** npx puede tener que descargar el paquete la primera vez: más margen que los 30 s por defecto. */
const NPX_STARTUP_MS = 120_000

export type McpServerConfig = { type: "local" | "remote" } & Record<string, unknown>

export interface ExtrasPlan {
  readonly servers: Record<string, McpServerConfig>
  readonly warnings: string[]
}

/** Qué servidores inyectar (puro, para poder probarlo sin OpenCode). */
export function planExtras(extras: ExtrasConfig, cred: (CredConfig & { enabled?: boolean }) | null): ExtrasPlan {
  const servers: Record<string, McpServerConfig> = {}
  const warnings: string[] = []
  const kdbx = cred && cred.enabled !== false && cred.kdbx?.enabled ? cred.kdbx : null

  const credentialUse = extras.credentialUse
  if (credentialUse.enabled === true || (credentialUse.enabled === "auto" && kdbx)) {
    warnings.push(
      "extras.credentialUse is no longer used: apex manages the credential file itself (cred.kdbx, apex_cred_* tools). Remove the setting",
    )
  }

  const astGrep = extras.astGrep
  if (astGrep.enabled) {
    servers[AST_GREP_SERVER] = {
      type: "local",
      command: ["npx", "-y", astGrep.package],
      environment: {
        ...(astGrep.root ? { AST_GREP_ROOT: expandHome(astGrep.root) } : {}),
        ...astGrep.environment,
      },
      timeout: { startup: NPX_STARTUP_MS },
    }
  }

  for (const [name, config] of Object.entries(extras.mcp)) {
    // Nunca se inyecta credential-use (apex gestiona el KDBX): su entrada solo bloquea las escrituras (M6).
    if (name === CREDENTIAL_USE_SERVER) {
      warnings.push(
        `extras.mcp.${CREDENTIAL_USE_SERVER} is not injected: apex manages the credential file itself, and apex refuses to write it while this entry is configured. Remove that entry`,
      )
      continue
    }
    if (servers[name]) warnings.push(`extras.mcp.${name} replaces the preset with the same name`)
    servers[name] = { ...config } as McpServerConfig
  }
  return { servers, warnings }
}

/**
 * Con el módulo extras apagado: solo mira si OpenCode trae un credential-use (M6). No añade nada.
 */
export function registerCredentialUseGuard(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const mcp = (ctx as { mcp?: Plugin.Context["mcp"] }).mcp
    if (!mcp?.transform) return
    yield* mcp.transform((editor) => {
      if (editor.get(CREDENTIAL_USE_SERVER)) markCredentialUseSeen()
    })
  })
}

export function register(
  ctx: Plugin.Context,
  input: { extras: ExtrasConfig; cred: (CredConfig & { enabled?: boolean }) | null },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const plan = planExtras(input.extras, input.cred)
    for (const warning of plan.warnings) console.warn(`[apex.extras] ${warning}`)
    const names = Object.keys(plan.servers)

    // Un host sin ctx.mcp.transform no deja a los plugins tocar la config MCP.
    if (!hostHas(ctx, "mcp.transform")) {
      if (names.length > 0) featureOff("extras MCP servers", `this OpenCode has no ctx.mcp.transform: ${names.join(", ")} not added`)
      return
    }
    const mcp = ctx.mcp
    // Aunque no haya nada que añadir, la transformación mira si OpenCode trae un credential-use (bloquea escrituras).

    const shadowed = new Set<string>()
    yield* mcp.transform((editor) => {
      // Una entrada credential-use en la configuración de OpenCode: apex no escribe el KDBX (cred-migrate.ts).
      if (editor.get(CREDENTIAL_USE_SERVER)) markCredentialUseSeen()
      for (const [name, config] of Object.entries(plan.servers)) {
        // El servidor que el usuario configuró a mano con ese nombre manda.
        if (editor.get(name)) {
          if (!shadowed.has(name)) console.warn(`[apex.extras] "${name}" is already configured; apex leaves it as is`)
          shadowed.add(name)
          continue
        }
        editor.set(name, config as never)
      }
    })
  })
}
