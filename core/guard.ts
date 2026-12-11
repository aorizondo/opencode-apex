/**
 * Apex Guard — meta-permisos por agente, decididos en el plugin.
 *
 * POR QUÉ EXISTE. La capa gratuita de OpenCode Zen rechaza la petición
 * («free tier can only be used from within OpenCode») cuando el agente tiene
 * alguna herramienta QUITADA, sea por `permission: <tool>: deny` o por
 * `tools: <tool>: false`. Medido: una sola regla `shell: deny` basta. Y hay un
 * segundo motivo para no usar `deny` en la config: opencode corta el camino
 * antes de llamar a los plugins —
 *
 *     // packages/core/src/permission.ts
 *     if (denied(input, rules)) return { effect: "deny", rules }   // sin hooks
 *     const event = yield* hooks.trigger("permission", "evaluate", …)
 *
 * — así que un `deny` de config no es interceptable ni auditable.
 *
 * De ahí el reparto: la config declara `allow`/`ask` y **nunca** `deny`, con lo
 * que el toolset se mantiene completo (el modelo las ve todas y el gate no
 * salta), y la prohibición efectiva se decide aquí, sobre el `effect: "ask"`
 * que sí llega al hook. Cada decisión queda registrada, que es lo que permite
 * reportar qué intentó cada agente.
 *
 * Este fichero es el motor puro: sin Effect, sin IO, sin dependencias del host,
 * para poder probarlo con una tabla de casos.
 */

import { killedPID } from "./plan-processes.js"

export type GuardEffect = "allow" | "deny" | "ask"

/**
 * Qué hacer cuando NINGUNA regla coincide. `"keep"` deja el permiso como venía y
 * es el único valor seguro por defecto: cualquier otro reescribe en masa lo que
 * decidió la config del host — un `fallback: "allow"` convierte en `allow` todos
 * los `ask`, y con ello anula de golpe las reglas de `shell` y deja al advisor
 * sin nada que juzgar. (Pasó: un `rm -r` se ejecutó sin preguntar.)
 */
export type GuardFallback = GuardEffect | "keep"

/**
 * Una regla. `action` y `resource` son patrones con `*` (cualquier cosa), igual
 * que los de `permission` en la config de opencode: `"shell"`, `"hindsight_*"`,
 * `"rm -rf *"`, `".opencode/scout/**"`.
 *
 * `resource` ausente equivale a `"*"`.
 */
export interface GuardRule {
  readonly action: string
  readonly resource?: string
  readonly effect: GuardEffect
  readonly reason?: string
  /**
   * apex built-in rules (createDefaultGuardConfig). A built-in `allow` never lifts an incoming `deny`
   * (oracle, 4): only the person's config can release what the host forbids. A built-in `deny` still lowers an
   * incoming `allow` (global permissions reach the hidden agents).
   */
  readonly origin?: "default"
}

/** Política de un agente: lista ordenada, **la última coincidencia gana**. */
export type GuardPolicy = readonly GuardRule[]

export interface GuardConfigShape {
  /** "enforce" aplica el efecto; "report" solo registra y no toca el permiso. */
  readonly mode: "enforce" | "report"
  /** Efecto cuando ninguna regla coincide; "keep" respeta el del host. */
  readonly fallback: GuardFallback
  /**
   * Reglas por agente. La clave `"*"` es la base común: sus reglas se evalúan
   * ANTES que las del agente, así que las del agente pueden afinarlas.
   */
  readonly agents: Readonly<Record<string, GuardPolicy>>
  /** Entradas que conserva el informe en memoria. */
  readonly keep: number
}

export interface GuardDecision {
  readonly effect: GuardEffect
  /** Efecto que traía el permiso antes de pasar por aquí. */
  readonly incoming: GuardEffect
  readonly reason?: string
  /** Regla que decidió, o undefined si decidió el fallback. */
  readonly rule?: GuardRule
  /** Recurso que fijó el efecto final (el primero que alcanza el efecto más estricto). */
  readonly resource?: string
}

// ---------------------------------------------------------------------------
// Coincidencia de patrones
// ---------------------------------------------------------------------------

const cache = new Map<string, RegExp>()

/**
 * Glob a regex, con la misma semántica laxa que usa opencode en sus reglas de
 * permiso: `*` cubre cualquier cosa, incluidas las barras. Es deliberado — un
 * patrón de recurso lo mismo describe una ruta (`.opencode/x/**`) que una línea
 * de comando (`rm -rf *`), y distinguir `*` de `**` por tramos solo sorprendería
 * a quien escribe la regla.
 */
function toRegExp(pattern: string): RegExp {
  const hit = cache.get(pattern)
  if (hit) return hit
  const body = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  const re = new RegExp(`^${body}$`, "s")
  cache.set(pattern, re)
  return re
}

export function matches(pattern: string, value: string): boolean {
  return pattern === "*" || pattern === value || toRegExp(pattern).test(value)
}

/**
 * Normaliza un patrón de recurso a ruta absoluta cuando es relativo.
 *
 * Los recursos que entrega el host para `read`/`edit`/`write` son rutas
 * absolutas, así que una regla escrita como `.opencode/scout/**` no coincidiría
 * nunca. Se expande contra el directorio del proyecto. Lo que ya es absoluto, un
 * `~` o un patrón que no parece ruta (un comando de shell) se deja intacto.
 */
export function expandResource(pattern: string, projectDir: string, home: string): string {
  if (pattern === "*" || pattern === "") return "*"
  if (pattern.startsWith("/")) return pattern
  if (pattern === "~" || pattern.startsWith("~/")) return home + pattern.slice(1)
  // Un comando de shell no es una ruta: si lleva espacios, no se toca.
  if (/\s/.test(pattern)) return pattern
  return `${projectDir.replace(/\/+$/, "")}/${pattern}`
}

// ---------------------------------------------------------------------------
// Decisión
// ---------------------------------------------------------------------------

export interface GuardQuery {
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly incoming: GuardEffect
  /**
   * El comando no se pudo analizar por subcomandos: llega un único recurso con la
   * línea entera. Ver `decideResource`.
   */
  readonly opaque: boolean
}

/**
 * Reglas aplicables a un agente: la base `"*"` primero y las suyas después, de
 * modo que las del agente ganan por ser posteriores.
 */
export function policyFor(config: GuardConfigShape, agent: string | undefined): GuardPolicy {
  const base = config.agents["*"] ?? []
  const own = agent ? config.agents[agent] ?? [] : []
  return [...base, ...own]
}

/** Cuánto cuenta cada efecto al combinar recursos: el más restrictivo gana. */
const STRICTNESS: Record<GuardEffect, number> = { allow: 0, ask: 1, deny: 2 }

/**
 * Decide un solo recurso. Recorre las reglas que aplican a la acción y se queda
 * con la ÚLTIMA que cubre ese recurso — el mismo criterio que opencode aplica a
 * su propio ruleset, donde las reglas del agente se añaden al final y por eso
 * mandan. Sin ninguna, decide el fallback.
 */
function decideResource(
  rules: GuardPolicy,
  query: GuardQuery,
  resource: string,
  paths: { projectDir: string; home: string },
  fallback: GuardFallback,
): GuardDecision {
  let winner: GuardRule | undefined
  for (const rule of rules) {
    // Un comando opaco no se puede trocear: un `allow` con patrón (`git *`)
    // casaría con `git log; rm -rf foo` entero. Solo cuenta el `allow` que cubre
    // cualquier cosa. Los `deny` y `ask` concretos siguen aplicando.
    if (query.opaque && rule.effect === "allow" && (rule.resource ?? "*") !== "*") continue
    // El patrón se prueba TAL CUAL y expandido a absoluto, porque el host entrega
    // el recurso de las dos formas según la tool: medido, `read` llega como
    // `package.json` (relativo al cwd) mientras las reglas del propio opencode
    // hablan de `/home/…/.opencode/plan/*`. Expandir sin más dejaría sin efecto
    // toda regla de ruta escrita en relativo, que son justo las útiles.
    const patterns = new Set([rule.resource ?? "*", expandResource(rule.resource ?? "*", paths.projectDir, paths.home)])
    if ([...patterns].some((pattern) => matches(pattern, resource))) winner = rule
  }

  if (!winner) {
    const effect = fallback === "keep" ? query.incoming : fallback
    return { effect, incoming: query.incoming, reason: "no rule matches", resource }
  }
  return {
    effect: winner.effect,
    incoming: query.incoming,
    reason: winner.reason,
    rule: winner,
    resource,
  }
}

/**
 * Decide el efecto de una llamada. Cada recurso se evalúa por su cuenta: OpenCode
 * entrega un recurso por subcomando en la shell (`git log && rm -rf foo` llega
 * como `["git log", "rm -rf foo"]`), y un `allow` de uno no puede tapar el
 * `deny` de otro. Los resultados se combinan como deny > ask > allow, y la
 * decisión la fija el primer recurso que alcanza el efecto final.
 *
 * Un `deny` gana sobre un `allow` de la misma pasada solo si va después dentro
 * de un mismo recurso. Eso es lo que permite «nada, salvo esta ruta»: primero el
 * `deny` amplio, luego el `allow` estrecho.
 */
export function decide(
  config: GuardConfigShape,
  query: GuardQuery,
  paths: { projectDir: string; home: string },
  /** PIDs que la tarea arrancó y que siguen siendo esos procesos (ownedPIDs, core/plan-processes.ts): `kill <pid>` de ellos sí se permite. */
  owned: ReadonlySet<number> = new Set(),
): GuardDecision {
  // Un `kill` de un proceso de la propia tarea: el único permiso que el guard levanta sin regla. Solo si
  // TODOS los recursos de la llamada son `kill <pid>` de su árbol; cualquier otra cosa sigue su curso.
  if (query.action === "shell" && query.resources.length > 0 && owned.size > 0) {
    const pids = query.resources.map(killedPID)
    if (pids.every((pid) => pid !== null && owned.has(pid))) {
      return { effect: "allow", incoming: query.incoming, reason: "stop a process this task started", resource: query.resources[0] }
    }
  }
  // A built-in `allow` never lifts an incoming `deny` (oracle, 4). A built-in `deny` DOES lower an incoming `allow`:
  // OpenCode adds the global permissions to every agent after the plugin's own rules
  // (config/plugin/agent.ts:70-71), and that `deny` is the only barrier protecting the hidden agents.
  const rules = policyFor(config, query.agent).filter(
    (rule) =>
      matches(rule.action, query.action) && !(rule.origin === "default" && rule.effect === "allow" && query.incoming === "deny"),
  )
  // Sin recursos el permiso sigue siendo evaluable: se trata como "*".
  const resources = query.resources.length > 0 ? query.resources : ["*"]

  let verdict: GuardDecision | undefined
  for (const resource of resources) {
    const d = decideResource(rules, query, resource, paths, config.fallback)
    // Estrictamente mayor: en empate se queda el primer recurso.
    if (!verdict || STRICTNESS[d.effect] > STRICTNESS[verdict.effect]) verdict = d
  }
  // Un comando opaco nunca sale más permisivo que el efecto de OpenCode: no
  // se puede verificar qué ejecuta, así que no se levanta un `ask` a `allow`.
  if (query.opaque && STRICTNESS[query.incoming] > STRICTNESS[verdict!.effect])
    return { effect: query.incoming, incoming: query.incoming, reason: "command not analyzable", resource: verdict!.resource }
  return verdict!
}

// ---------------------------------------------------------------------------
// Informe
// ---------------------------------------------------------------------------

export interface GuardEntry {
  readonly at: number
  readonly agent: string
  readonly action: string
  readonly resources: readonly string[]
  readonly incoming: GuardEffect
  readonly effect: GuardEffect
  /** Efecto realmente aplicado: en modo "report" es el de entrada. */
  readonly applied: GuardEffect
  readonly reason?: string
  readonly rule?: string
}

/** Anillo de decisiones. Solo memoria: un informe no vale una escritura a disco por tool call. */
export class GuardReport {
  private entries: GuardEntry[] = []
  constructor(private readonly keep: number) {}

  add(entry: GuardEntry): void {
    this.entries.push(entry)
    if (this.entries.length > this.keep) this.entries.splice(0, this.entries.length - this.keep)
  }

  all(): readonly GuardEntry[] {
    return this.entries
  }

  /** Últimas `n`, de la más reciente a la más antigua. */
  recent(n: number): readonly GuardEntry[] {
    return this.entries.slice(-n).reverse()
  }

  /** Recuento por agente → efecto aplicado, para el resumen del informe. */
  summary(): Record<string, Record<GuardEffect, number>> {
    const out: Record<string, Record<GuardEffect, number>> = {}
    for (const e of this.entries) {
      const row = (out[e.agent] ??= { allow: 0, deny: 0, ask: 0 })
      row[e.applied]++
    }
    return out
  }

  clear(): void {
    this.entries = []
  }
}

/** Formatea una regla para el informe, sin volcar el objeto entero. */
export function ruleLabel(rule: GuardRule | undefined): string | undefined {
  if (!rule) return undefined
  const resource = rule.resource && rule.resource !== "*" ? ` ${rule.resource}` : ""
  return `${rule.effect} ${rule.action}${resource}`
}

/**
 * Une las reglas de serie con las de la persona, agente por agente (oracle, 8). Antes, un
 * `apex-advisor` o un `*` en la configuración del usuario reemplazaba entero el de serie y se
 * perdían las herramientas nuevas. Ahora van primero las de serie y después las de la persona:
 * la última coincidencia gana, así que lo que la persona escriba prevalece.
 */
export function mergeGuardAgents(
  defaults: Readonly<Record<string, GuardPolicy>>,
  user: Readonly<Record<string, GuardPolicy>> | undefined,
): Record<string, GuardPolicy> {
  const out: Record<string, GuardPolicy> = {}
  for (const agent of new Set([...Object.keys(defaults), ...Object.keys(user ?? {})])) {
    out[agent] = [...(defaults[agent] ?? []), ...(user?.[agent] ?? [])]
  }
  return out
}
