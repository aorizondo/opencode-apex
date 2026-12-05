/**
 * Apex Extras: servidores MCP que apex añade a la config de OpenCode (`ctx.mcp.transform`).
 *
 * - `credentialUse` → servidor `credential-use` (credential-use-mcp): altas, cambios y bajas de
 *   credenciales por formulario o página (el modelo nunca ve el secreto) y proxies HTTP locales
 *   que inyectan la autenticación tras la aprobación del usuario. Usa el KDBX de `cred.kdbx`,
 *   así que lo que guarda es lo mismo que apex redacta. "auto": activo cuando `cred.kdbx` lo está.
 * - `astGrep` → servidor `ast-grep` (ast-grep-edit-mcp): búsqueda y reescritura estructural.
 * - `mcp.<nombre>` → cualquier otro servidor, con la forma de una entrada de `mcp.servers` de opencode.json.
 *
 * Un servidor con el mismo nombre en la config del usuario manda: apex no lo toca.
 * La contraseña del KDBX nunca se copia a la config: se pasa el NOMBRE de la variable o del
 * fichero que la contiene (los servidores locales heredan el entorno de OpenCode).
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { CredConfig, ExtrasConfig } from "./core/config.js"
import { expandHome } from "./cred.js"

export type { ExtrasConfig }

export const CREDENTIAL_USE_SERVER = "credential-use"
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
    if (!kdbx) {
      warnings.push(
        `extras.credentialUse is on but cred.kdbx is not: apex will not redact the secrets it stores (point cred.kdbx at the same file)`,
      )
    }
    servers[CREDENTIAL_USE_SERVER] = {
      type: "local",
      command: ["npx", "-y", credentialUse.package],
      environment: {
        ...(kdbx && cred ? credentialUseKdbxEnv(kdbx, cred.minLength, warnings) : {}),
        CREDUSE_SECRET_INPUT: credentialUse.secretInput,
        CREDUSE_URL_ACCESS: credentialUse.urlAccess,
        CREDUSE_APPROVAL_MINUTES: String(credentialUse.approvalMinutes),
        CREDUSE_APPROVAL_USES: String(credentialUse.approvalUses),
        ...credentialUse.environment,
      },
      timeout: { startup: NPX_STARTUP_MS },
    }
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
    if (servers[name]) warnings.push(`extras.mcp.${name} replaces the preset with the same name`)
    servers[name] = { ...config } as McpServerConfig
  }
  return { servers, warnings }
}

/** cred.kdbx → variables CREDUSE_* (la contraseña, por referencia: variable o fichero). */
function credentialUseKdbxEnv(kdbx: CredConfig["kdbx"], minLength: number, warnings: string[]): Record<string, string> {
  const env: Record<string, string> = {
    CREDUSE_KDBX_PATH: expandHome(kdbx.path),
    CREDUSE_KDBX_GROUP: kdbx.group,
    CREDUSE_KDBX_CREATE: String(kdbx.createIfMissing),
    CREDUSE_MIN_SECRET_LENGTH: String(minLength),
  }
  const password = kdbx.password.trim()
  if (password.startsWith("env:")) env.CREDUSE_KDBX_PASSWORD_ENV = password.slice(4).trim()
  else if (password.startsWith("file:")) env.CREDUSE_KDBX_PASSWORD_FILE = expandHome(password.slice(5).trim())
  else if (password) {
    env.CREDUSE_KDBX_PASSWORD = password
    warnings.push(`cred.kdbx.password is a literal: prefer "env:VAR" or "file:/path" so it stays out of the MCP config`)
  }
  if (kdbx.keyFile) env.CREDUSE_KDBX_KEYFILE = expandHome(kdbx.keyFile)
  return env
}

export function register(
  ctx: Plugin.Context,
  input: { extras: ExtrasConfig; cred: (CredConfig & { enabled?: boolean }) | null },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const plan = planExtras(input.extras, input.cred)
    for (const warning of plan.warnings) console.warn(`[apex.extras] ${warning}`)
    const names = Object.keys(plan.servers)
    if (names.length === 0) return

    // OpenCode < 2.1 no deja a los plugins tocar la config MCP.
    const mcp = (ctx as { mcp?: Plugin.Context["mcp"] }).mcp
    if (!mcp?.transform) {
      console.warn(`[apex.extras] this OpenCode has no ctx.mcp.transform: ${names.join(", ")} not added`)
      return
    }

    const shadowed = new Set<string>()
    yield* mcp.transform((editor) => {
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
