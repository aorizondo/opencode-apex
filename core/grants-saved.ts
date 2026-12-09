/**
 * «Siempre» de la persona: las reglas que OpenCode guarda al responder «siempre» son amplias
 * (`rm *`, `pkill *`, external_directory `/*`). Aquí se localizan las que ESA respuesta creó y se
 * quitan las peligrosas; el resto se deja. Nunca se toca una regla que no salió de la respuesta.
 *
 * La API (GET /api/permission/saved, DELETE /api/permission/saved/{id}) responde con el sobre
 * `{data}`; se lee `data` y, si no está, el cuerpo plano. Las llamadas HTTP vienen inyectadas.
 */

export interface SavedRule {
  readonly id: string
  readonly projectID: string
  readonly action: string
  /** Un patrón por regla (campo `resource` de la API). */
  readonly resource: string
}

/** El sobre `{data}` de la API; si no lo hay, el cuerpo plano (respaldo). */
export function unwrapData(body: unknown): unknown {
  if (typeof body === "object" && body !== null && "data" in body) return (body as { data: unknown }).data
  return body
}

/** Reglas válidas de una respuesta de la lista; lo que no tenga forma de regla se descarta. */
export function parseSavedList(body: unknown): SavedRule[] {
  const list = unwrapData(body)
  if (!Array.isArray(list)) return []
  return list.flatMap((item): SavedRule[] => {
    const rule = item as Record<string, unknown> | null
    if (typeof rule !== "object" || rule === null) return []
    if (typeof rule.id !== "string" || typeof rule.action !== "string" || typeof rule.resource !== "string") return []
    return [{ id: rule.id, projectID: typeof rule.projectID === "string" ? rule.projectID : "", action: rule.action, resource: rule.resource }]
  })
}

export interface AlwaysCleanup {
  readonly projectID: string
  /** Acción de la petición respondida con «siempre». */
  readonly action: string
  /** Patrones que OpenCode iba a guardar (campo `save` del permission.asked). */
  readonly patterns: readonly string[]
  /** Lista las reglas del proyecto; undefined si la petición falla. */
  readonly list: (projectID: string) => Promise<unknown | undefined>
  /** Borra una regla por id; true si se borró. */
  readonly remove: (id: string) => Promise<boolean>
  /** ¿Esta regla es peligrosa para apex? (ver isDangerousSavedRule). */
  readonly isDangerous: (action: string, resource: string) => boolean
  readonly wait: (ms: number) => Promise<void>
  /** Espera antes de reintentar si las reglas aún no aparecen. */
  readonly retryMs?: number
}

export interface AlwaysCleanupResult {
  /** Reglas que esta respuesta creó (misma acción y patrón en `save`). */
  readonly found: number
  readonly removed: string[]
  readonly kept: string[]
}

/**
 * Localiza las reglas de esta respuesta y borra las peligrosas. Si todavía no aparecen, reintenta una
 * vez tras una pausa (OpenCode las guarda al responder, no siempre al instante).
 */
export async function cleanupAlwaysRules(opts: AlwaysCleanup): Promise<AlwaysCleanupResult> {
  let mine: SavedRule[] = []
  for (let attempt = 0; attempt < 2; attempt++) {
    const body = await opts.list(opts.projectID)
    // Solo las reglas de este proyecto: si la regla trae projectID, debe ser el de la petición.
    mine = parseSavedList(body).filter(
      (rule) => rule.action === opts.action && opts.patterns.includes(rule.resource) && (rule.projectID === "" || rule.projectID === opts.projectID),
    )
    if (mine.length > 0) break
    if (attempt === 0) await opts.wait(opts.retryMs ?? 1500)
  }
  const removed: string[] = []
  const kept: string[] = []
  for (const rule of mine) {
    if (!opts.isDangerous(rule.action, rule.resource)) {
      kept.push(rule.resource)
      continue
    }
    if (await opts.remove(rule.id)) removed.push(rule.resource)
  }
  return { found: mine.length, removed, kept }
}
