/**
 * Apex Cred — migración desde credential-use-mcp (M6).
 *
 * - apex deja de inyectar el servidor `credential-use` (extras.ts).
 * - Su ruta de KDBX (por defecto ~/.config/credential-use/credentials.kdbx) y su contraseña se
 *   leen de `extras.credentialUse.environment` o de una entrada `extras.mcp["credential-use"]`.
 *   La contraseña se mapea a una REFERENCIA (env:VAR o file:/ruta). Un literal no se copia a la
 *   config: se avisa para que se mueva a una variable o a un fichero.
 * - Si el fichero mapeado no existe, no se crea. Solo las altas explícitas de apex escriben.
 * - Mientras haya una entrada `credential-use` configurada, apex NO escribe el KDBX: dos
 *   escritores pisarían el fichero (credential-use no comprueba el hash).
 */

import { homedir } from "node:os"

export const CREDENTIAL_USE_SERVER = "credential-use"
export const CREDENTIAL_USE_DEFAULT_KDBX = "~/.config/credential-use/credentials.kdbx"

export interface CredentialUseMapping {
  /** Ruta de su KDBX, ya expandida; undefined si no hay ninguna pista. */
  readonly path?: string
  /** Referencia a la contraseña: `env:VAR` o `file:/ruta`; undefined si no hay. */
  readonly password?: string
  readonly keyFile?: string
  /** Hay una entrada `credential-use` configurada (bloquea las escrituras de apex). */
  readonly configured: boolean
  readonly warnings: string[]
}

/** Entorno de una entrada MCP de OpenCode o de `extras.credentialUse`. */
type Env = Record<string, string | undefined>

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? p.replace(/^~/, homedir()) : p
}

/** Qué queda del KDBX de credential-use según su configuración (puro: se prueba sin OpenCode). */
export function mapCredentialUse(
  input: { extrasCredentialUse?: { enabled?: unknown; environment?: Env }; mcpEntry?: { environment?: Env } | undefined },
  fileExists: (path: string) => boolean = () => false,
): CredentialUseMapping {
  const warnings: string[] = []
  const configured = input.mcpEntry !== undefined
  const env: Env = { ...(input.extrasCredentialUse?.environment ?? {}), ...(input.mcpEntry?.environment ?? {}) }

  const rawPath = env.CREDUSE_KDBX_PATH?.trim()
  const path = expandHome(rawPath || CREDENTIAL_USE_DEFAULT_KDBX)

  let password: string | undefined
  if (env.CREDUSE_KDBX_PASSWORD_ENV?.trim()) password = `env:${env.CREDUSE_KDBX_PASSWORD_ENV.trim()}`
  else if (env.CREDUSE_KDBX_PASSWORD_FILE?.trim()) password = `file:${expandHome(env.CREDUSE_KDBX_PASSWORD_FILE.trim())}`
  else if (env.CREDUSE_KDBX_PASSWORD) {
    warnings.push(
      "credential-use's CREDUSE_KDBX_PASSWORD is a literal: it is not copied into the apex config. Move it to an environment variable and set cred.kdbx.password to env:VAR (or to a file: reference)",
    )
  }

  const keyFile = env.CREDUSE_KDBX_KEYFILE?.trim() ? expandHome(env.CREDUSE_KDBX_KEYFILE.trim()) : undefined
  if (configured) {
    warnings.push(
      `an MCP entry named "${CREDENTIAL_USE_SERVER}" is configured: apex refuses to write the KDBX while it is (two writers would overwrite each other). Remove that entry to let apex manage credentials`,
    )
  }
  if (!fileExists(path) && (rawPath || configured)) {
    warnings.push(`credential-use's KDBX ${path} does not exist: nothing is migrated and apex does not create it`)
  }
  return { path, password, keyFile, configured, warnings }
}

// ---------------------------------------------------------------------------
// Bloqueo de escrituras: lo marca extras.ts cuando ve la entrada en la config de OpenCode.
// ---------------------------------------------------------------------------

let credentialUseSeen = false

/** Llamado por extras.ts al ver una entrada `credential-use` en la configuración MCP de OpenCode. */
export function markCredentialUseSeen(): void {
  credentialUseSeen = true
}

/**
 * Motivo para no escribir el KDBX, o null. Bloquea si hay un credential-use en la config de OpenCode (visto
 * por extras, o por registerCredentialUseGuard con extras apagado) o uno en la config de apex (`mapping`).
 */
export function credentialUseWriteRefusal(mapping?: { configured: boolean }): string | null {
  if (!credentialUseSeen && !mapping?.configured) return null
  const where = mapping?.configured ? "in the apex configuration (extras.mcp)" : "in the OpenCode MCP configuration"
  // Por qué se bloquea, una vez por proceso (el motivo también vuelve en el error de la herramienta).
  if (!warnedRefusal) {
    warnedRefusal = true
    console.warn(`[apex.cred] writes refused: credential-use is configured ${where}; apex never runs it and would not share the file`)
  }
  return (
    `apex refuses to write the credential file: an MCP server named "${CREDENTIAL_USE_SERVER}" is configured ${where}. ` +
    "credential-use would overwrite what apex saves (it does not check the file). Remove that entry from your MCP configuration, then retry"
  )
}

let warnedRefusal = false

/** Pruebas: deshace el bloqueo. */
export function resetCredentialUseSeenForTest(): void {
  credentialUseSeen = false
  warnedRefusal = false
}
