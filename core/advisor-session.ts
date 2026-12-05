/**
 * Apex Advisor — sesión lateral de advisor (una por ÁRBOL de sesiones).
 *
 * Jerarquía: una sesión agente-usuario (raíz) puede invocar subagentes
 * (sesiones agente-agente, con `parentID`). TODAS ellas comparten UNA sola
 * sesión advisor: se resuelve la raíz subiendo por `parentID` y se mapea
 * raíz → sesión advisor.
 *
 * Round-trip: se encola una decisión pendiente (promesa en memoria), se hace
 * `session.prompt` a la sesión advisor y el agente advisor responde llamando a
 * la herramienta `apex_advisor_decide`, que resuelve la promesa.
 *
 * La sesión advisor queda registrada entera → auditoría de cada allow/deny.
 */

import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, normalize } from "node:path"
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { ADVISOR_AGENT_ID } from "./advisor-agent.js"
import {
  currentUid,
  formatProcessContext,
  launchers,
  processTargetsFor,
  type TargetDescription,
} from "./process-context.js"

export interface AdvisorDecision {
  readonly decision: "allow" | "deny"
  readonly reason?: string
}

export interface AdvisorRequest {
  /** Sesión que solicita la ejecución (puede ser un subagente). */
  readonly sessionID: string
  readonly action: string
  readonly resources: readonly string[]
  readonly agent?: string
  readonly metadata?: Record<string, unknown>
  /** true = la decisión se aplica; false = solo se informa al usuario. */
  readonly decisive: boolean
  readonly timeoutMs: number
  readonly template: string
  /** Directorio de la sesión advisor (aislado del proyecto por defecto). */
  readonly location?: string
  /**
   * Bloque `{{processes}}` ya calculado (ver `buildProcessContext`). Vacío o
   * ausente si el comando no mata ningún proceso.
   */
  readonly processes?: string
  /** Bloque `{{conversation}}` ya calculado (ver `buildConversationContext`). */
  readonly conversation?: string
}

// ---------------------------------------------------------------------------
// Estado en memoria
// ---------------------------------------------------------------------------

/**
 * Estado compartido por PROCESO, no por grafo de módulos.
 *
 * La sesión advisor vive en su propio location (`/tmp/opencode-apex-advisor`, para
 * no heredar el AGENTS.md del repo) y opencode instancia el plugin **una vez por
 * location**: en el log salen dos «[apex] config:», uno por el proyecto y otro por
 * el directorio del advisor. Con el estado en ámbito de módulo, la instancia que
 * registraba la petición y la que ejecutaba `apex_advisor_decide` eran distintas,
 * cada una con su `pending` vacío — la decisión llegaba con `accepted: false` («la
 * solicitud ya no estaba pendiente») y el permiso caducaba por plazo agotado,
 * medido incluso con el advisor respondiendo en 9 s sobre un plazo de 45 s.
 *
 * `Symbol.for` es el único ámbito que coincide con el del recurso: el proceso.
 * La clave lleva versión para que un cambio de forma no choque con una celda vieja.
 */
interface AdvisorCell {
  /** clave "rootID|location" → advisor sessionID (caché) */
  readonly sessionCache: Map<string, string>
  /** advisor sessionIDs conocidas (guardas anti-recursión) */
  readonly advisorSessions: Set<string>
  /** requestID → resolver de la promesa pendiente */
  readonly pending: Map<string, (decision: AdvisorDecision) => void>
  /** advisor sessionID → último título aplicado (evita updates redundantes) */
  readonly titleApplied: Map<string, string>
}

const CELL_KEY = Symbol.for("apex.advisor.state.v2")

function cell(): AdvisorCell {
  const holder = globalThis as Record<symbol, AdvisorCell | undefined>
  const existing = holder[CELL_KEY]
  if (existing) return existing
  const created: AdvisorCell = {
    sessionCache: new Map(),
    advisorSessions: new Set(),
    pending: new Map(),
    titleApplied: new Map(),
  }
  holder[CELL_KEY] = created
  return created
}

const sessionCache = cell().sessionCache
const advisorSessions = cell().advisorSessions
const pending = cell().pending
const titleApplied = cell().titleApplied

const STORAGE_KEY = (rootID: string) => `apex:advisor:session:${rootID}`
const MAX_DEPTH = 25

/**
 * Location por defecto de la sesión advisor: un directorio dedicado FUERA del
 * proyecto. La discovery de instrucciones es por location y solo camina el
 * árbol cuando la sesión está dentro del root del proyecto, así que aquí NO se
 * inyecta el AGENTS.md del repo.
 */
export const DEFAULT_ADVISOR_LOCATION = join(tmpdir(), "opencode-apex-advisor")

/**
 * Archiva la sesión advisor: es ruido en la lista de sesiones de la app de
 * escritorio (una por árbol de sesiones activo) y el usuario nunca necesita
 * abrirla a mano — la auditoría real vive en `apex:auditlog`. Best-effort: un
 * fallo aquí no debe impedir que la petición de permiso siga su curso.
 */
async function archiveAdvisorSession(ctx: Plugin.Context, sessionID: string): Promise<void> {
  try {
    await Effect.runPromise(ctx.session.update({ sessionID: sessionID as never, archived: true } as never))
  } catch (error) {
    console.warn(`[apex.advisor] no se pudo archivar la sesión advisor: ${String(error)}`)
  }
}

/** Guarda: ¿esta sesión es una sesión advisor? (nunca se evalúa a sí misma) */
export function isAdvisorSession(sessionID: string): boolean {
  return advisorSessions.has(sessionID)
}

// ---------------------------------------------------------------------------
// Título distintivo de la sesión advisor
// ---------------------------------------------------------------------------

/** Longitud máxima del título de la sesión objetivo que se refleja en el advisor. */
const MAX_TARGET_TITLE = 60

/**
 * Título de la sesión advisor, derivado de la sesión OBJETIVO (la raíz del
 * árbol que atiende). Lleva el título actual de la objetivo —para reconocerla
 * de un vistazo— y su id corto entre corchetes —estable aunque el usuario
 * renombre la sesión, y desambigua dos sesiones con el mismo título—.
 *
 * El prefijo con flecha (`apex advisor → …`) deja claro en la lista de sesiones
 * que es el advisor de esa otra sesión, no una conversación normal.
 */
export function advisorTitleFor(rootTitle: string | undefined, rootID: string): string {
  const short = rootID.length > 6 ? rootID.slice(-6) : rootID
  const title = (rootTitle ?? "").trim()
  if (!title) return `apex advisor → sesión ${short}`
  const clipped = title.length > MAX_TARGET_TITLE ? `${title.slice(0, MAX_TARGET_TITLE - 1)}…` : title
  return `apex advisor → ${clipped} [${short}]`
}

/** Título actual de una sesión; undefined si no se puede leer. */
async function getSessionTitle(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  try {
    const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as
      | { title?: string }
      | undefined
    return typeof info?.title === "string" ? info.title : undefined
  } catch {
    return undefined
  }
}

/**
 * Pone (o actualiza) el título de la sesión advisor para que refleje el título
 * ACTUAL de la sesión objetivo. Best-effort e idempotente: si el título ya es
 * el correcto no toca nada (se recuerda el último aplicado por proceso), así
 * que llamarlo en cada petición de permiso recoge los renombrados del usuario
 * sin trabajo redundante. Devuelve el título deseado.
 */
export async function ensureAdvisorTitle(
  ctx: Plugin.Context,
  advisorID: string,
  rootID: string,
  rootTitle: string | undefined,
): Promise<string> {
  const desired = advisorTitleFor(rootTitle, rootID)
  if (titleApplied.get(advisorID) === desired) return desired
  try {
    await Effect.runPromise(
      ctx.session.update({ sessionID: advisorID as never, title: desired as never } as never),
    )
    titleApplied.set(advisorID, desired)
  } catch (error) {
    console.warn(`[apex.advisor] no se pudo renombrar la sesión advisor: ${String(error)}`)
  }
  return desired
}

// ---------------------------------------------------------------------------
// Leída al terminar: la sesión advisor no avisa como "no leída"
// ---------------------------------------------------------------------------

/**
 * Sesiones advisor que han respondido con `apex_advisor_decide` en el turno en
 * curso. Ámbito de proceso, como `cell()` (la herramienta corre en la instancia
 * del location del advisor y el evento puede llegar a otra), con su propia
 * clave para no cambiar la forma de la celda v2.
 */
const ANSWERED_KEY = Symbol.for("apex.advisor.answered.v1")
function answered(): Set<string> {
  const holder = globalThis as Record<symbol, Set<string> | undefined>
  return (holder[ANSWERED_KEY] ??= new Set())
}

/** La sesión advisor decidió con su herramienta: al acabar el turno se marca leída. */
export function noteAdvisorAnswered(sessionID: string): void {
  answered().add(sessionID)
}

/** ¿Respondió con su herramienta desde la última vez? Consume la marca. */
export function takeAdvisorAnswered(sessionID: string): boolean {
  return answered().delete(sessionID)
}

/** Llamada HTTP al propio servidor; la API de plugins no expone `session.view` ni `archived`. */
export interface ServerCall {
  (path: string, init: { method: string; body: unknown }): Promise<boolean>
}

/** Milisegundos de un `time.idle` tal como lo devuelve `session.get` (DateTime, Date o número). */
export function idleMillis(idle: unknown): number | undefined {
  if (typeof idle === "number" && Number.isFinite(idle)) return idle
  if (idle instanceof Date) return idle.getTime()
  // DateTime.Utc de Effect: `epochMilliseconds`.
  const ms = (idle as { epochMilliseconds?: unknown } | null | undefined)?.epochMilliseconds
  return typeof ms === "number" ? ms : undefined
}

/**
 * Marca la sesión advisor como leída (y la vuelve a archivar: cada `session.prompt`
 * la desarchiva). Sin esto, cada permiso deja la sesión advisor "no leída" en la
 * app, avisando de un turno que el usuario no necesita mirar. Best-effort.
 */
export async function markAdvisorSessionRead(ctx: Plugin.Context, sessionID: string, call: ServerCall): Promise<boolean> {
  let idle: number | undefined
  try {
    const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as {
      time?: { idle?: unknown }
    }
    idle = idleMillis(info?.time?.idle)
  } catch {
    return false
  }
  if (idle === undefined) return false
  const path = `/api/session/${encodeURIComponent(sessionID)}`
  const viewed = await call(`${path}/view`, { method: "POST", body: { idle } })
  await call(path, { method: "PATCH", body: { archived: true } })
  return viewed
}

/** Llamado por la herramienta del advisor para resolver una decisión pendiente. */
export function resolvePendingDecision(requestID: string, decision: "allow" | "deny", reason?: string): boolean {
  const resolver = pending.get(requestID)
  if (!resolver) return false
  pending.delete(requestID)
  resolver({ decision, reason })
  return true
}

/** Nº de peticiones pendientes (diagnóstico/tests). */
export function pendingCount(): number {
  return pending.size
}

// ---------------------------------------------------------------------------
// Jerarquía de sesiones
// ---------------------------------------------------------------------------

/** Sube por `parentID` hasta la raíz (sesión agente-usuario). */
export async function resolveRootSessionID(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<string> {
  let current = sessionID
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    let info: { parentID?: string } | undefined
    try {
      info = (await Effect.runPromise(ctx.session.get({ sessionID: current as never }))) as { parentID?: string }
    } catch {
      return current
    }
    const parent = info?.parentID
    if (!parent) return current
    current = parent
  }
  return current
}

/** Obtiene (o crea) la ÚNICA sesión advisor del árbol. */
export async function getOrCreateAdvisorSession(
  ctx: Plugin.Context,
  rootID: string,
  location?: string,
): Promise<string> {
  // Directorio aislado: sin AGENTS.md del proyecto (y fuera de $HOME para no
  // caminar la cadena de ancestros del home). Las rutas relativas se resuelven
  // contra el cwd del proceso del servidor.
  const rawDir = location && location.trim().length > 0 ? location.trim() : DEFAULT_ADVISOR_LOCATION
  const directory = isAbsolute(rawDir) ? normalize(rawDir) : join(process.cwd(), rawDir)
  const cacheKey = `${rootID}|${directory}`

  // Título actual de la sesión objetivo: puede haber cambiado desde la última
  // vez (el usuario la renombra), así que se lee en cada petición y se
  // resincroniza el título del advisor abajo.
  const rootTitle = await getSessionTitle(ctx, rootID)

  const cached = sessionCache.get(cacheKey)
  if (cached) {
    await ensureAdvisorTitle(ctx, cached, rootID, rootTitle)
    return cached
  }

  // Persistida entre recargas (se valida que siga existiendo, que el agente sea
  // el advisor y que la location coincida; si no, se recrea).
  try {
    const stored = await Effect.runPromise(ctx.storage.get(STORAGE_KEY(rootID)))
    if (typeof stored === "string" && stored.length > 0) {
      const info = (await Effect.runPromise(ctx.session.get({ sessionID: stored as never }))) as
        | { id?: string; agent?: string; metadata?: Record<string, unknown> }
        | undefined
      const storedLocation = info?.metadata?.apexAdvisorLocation
      if (
        info?.id &&
        info.agent === ADVISOR_AGENT_ID &&
        (storedLocation === undefined || storedLocation === directory)
      ) {
        sessionCache.set(cacheKey, stored)
        advisorSessions.add(stored)
        // Retrofit: sesiones creadas antes de que existiera el archivado.
        void archiveAdvisorSession(ctx, stored)
        // Retrofit del título distintivo (sesiones creadas con "apex advisor" fijo).
        await ensureAdvisorTitle(ctx, stored, rootID, rootTitle)
        return stored
      }
    }
  } catch {
    // sin sesión persistida válida → se crea
  }

  try {
    mkdirSync(directory, { recursive: true })
  } catch {
    // si no se puede crear, se intenta crear la sesión igualmente
  }

  const initialTitle = advisorTitleFor(rootTitle, rootID)
  const created = (await Effect.runPromise(
    ctx.session.create({
      agent: ADVISOR_AGENT_ID as never,
      title: initialTitle,
      metadata: { apexAdvisorFor: rootID, apexAdvisorLocation: directory } as never,
      location: { directory } as never,
    } as never),
  )) as { id: string }

  const advisorID = created.id
  sessionCache.set(cacheKey, advisorID)
  advisorSessions.add(advisorID)
  titleApplied.set(advisorID, initialTitle)
  await Effect.runPromise(ctx.storage.set(STORAGE_KEY(rootID), advisorID as never))
  await archiveAdvisorSession(ctx, advisorID)
  return advisorID
}

// ---------------------------------------------------------------------------
// Round-trip de decisión
// ---------------------------------------------------------------------------

/** Renderiza la petición para el advisor (placeholders de la plantilla). */
export function renderAdvisorRequest(template: string, input: AdvisorRequest, requestID: string): string {
  // Una plantilla propia escrita antes de 0.2.4 no trae `{{processes}}`, y sin
  // ese bloque el advisor vuelve a juzgar un `kill <PID>` a ciegas. Se añade al
  // final en vez de exigir que cada usuario edite su plantilla.
  if (input.processes && !template.includes("{{processes}}")) template = `${template}\n\n{{processes}}`
  if (input.conversation && !template.includes("{{conversation}}")) template = `${template}\n\n{{conversation}}`
  const enforcement = input.decisive
    ? "Tu decisión se APLICA automáticamente."
    : "Tu decisión se muestra al usuario, que decide."

  return template
    .replace(/\{\{requestID\}\}/g, requestID)
    .replace(/\{\{action\}\}/g, input.action)
    .replace(/\{\{resources\}\}/g, input.resources.join(", ") || "(ninguno)")
    .replace(/\{\{sessionID\}\}/g, input.sessionID)
    .replace(/\{\{agent\}\}/g, input.agent ?? "default")
    .replace(/\{\{enforcement\}\}/g, enforcement)
    .replace(/\{\{processes\}\}/g, input.processes ?? "")
    .replace(/\{\{conversation\}\}/g, input.conversation ?? "")
    .replace(/\{\{metadata\.([^}]+)\}\}/g, (_m, path: string) => {
      const value = path
        .split(".")
        .reduce<unknown>((acc, key) => (acc as Record<string, unknown>)?.[key], input.metadata)
      if (value === undefined || value === null) return ""
      return typeof value === "string" ? value : JSON.stringify(value)
    })
}

/** Plantilla por defecto de la petición al advisor. */
export const DEFAULT_ADVISOR_REQUEST_TEMPLATE = `Solicitud de permiso {{requestID}}
Herramienta: {{action}}
Recursos: {{resources}}
Sesión solicitante: {{sessionID}} · Agente: {{agent}}
{{processes}}
{{conversation}}
{{enforcement}}

Decidí con \`apex_advisor_decide\` (requestID={{requestID}}). Si denegás, incluí un motivo.`

/**
 * Bloque de procesos para un permiso de `shell` que mata algo, o "" si no mata nada.
 *
 * «De esta conversación» significa del mismo ÁRBOL que la sesión solicitante: un
 * proceso arrancado por el agente principal y matado por un subagente (o al revés)
 * es trabajo propio. Para saberlo, cada sesión que aparece como lanzadora en /proc
 * se sube hasta su raíz y se compara con la raíz de quien pide el permiso. Solo se
 * resuelven las sesiones que aparecen — normalmente una o ninguna.
 */
export async function buildProcessContext(
  ctx: Plugin.Context,
  input: { sessionID: string; action: string; resources: readonly string[] },
): Promise<{ text: string; targets: TargetDescription[] } | null> {
  const targets = processTargetsFor(input.action, input.resources)
  if (!targets) return null
  const rootID = await resolveRootSessionID(ctx, input.sessionID)
  const tree = new Set<string>([input.sessionID, rootID])
  for (const launcher of launchers(targets)) {
    if (tree.has(launcher)) continue
    if ((await resolveRootSessionID(ctx, launcher)) === rootID) tree.add(launcher)
  }
  return { text: formatProcessContext(targets, { selfUid: currentUid(), treeSessions: tree }), targets }
}

// ---------------------------------------------------------------------------
// Contexto de conversación — imita a un agente con el historial completo
// ---------------------------------------------------------------------------

/** Forma mínima de un mensaje de usuario (ver `@opencode/schema/session-inbox`). */
interface UserMessageLike {
  readonly type: string
  readonly payload?: { readonly text?: string }
}

/**
 * Últimos mensajes de USUARIO (nunca del modelo ni de una tool) de la
 * conversación REAL que pide el permiso — para que el advisor reconozca un
 * "ya tienes permiso para X" dicho en chat normal, igual que un agente que
 * decide con el contexto completo de la conversación (Claude Code en modo
 * auto no tiene un mecanismo aparte para esto: el modelo simplemente VE todo
 * lo que dijiste).
 *
 * Solo `type === "user"` — lo único que refleja EXACTAMENTE lo que tecleaste.
 * Incluir texto del modelo o de una tool sería un vector de inyección: un
 * resultado de tool podría fingir "el usuario ya autorizó esto".
 *
 * `redact` es el motor de `core/redact.ts` (vía `redactHandler` de `redact.ts`,
 * ya cargado con la clave y los patrones de apex, incluidos los literales de
 * los .kdbx de cred): el texto se cifra/enmascara ANTES de salir hacia la sesión advisor
 * (otro destino, otro modelo) — sin esto, un secreto que el usuario pegó en el
 * chat llegaría en claro a esa segunda sesión.
 */
export async function buildConversationContext(
  ctx: Plugin.Context,
  input: {
    rootID: string
    maxMessages: number
    redact?: (text: string) => string
  },
): Promise<string> {
  let messages: readonly UserMessageLike[]
  try {
    messages = (await Effect.runPromise(
      ctx.session.context({ sessionID: input.rootID as never }),
    )) as readonly UserMessageLike[]
  } catch {
    return ""
  }

  const userTexts = messages
    .filter((m) => m.type === "user" && typeof m.payload?.text === "string" && m.payload.text.trim().length > 0)
    .map((m) => m.payload!.text!.trim())
    .slice(-input.maxMessages)

  if (userTexts.length === 0) return ""

  const safe = input.redact ? userTexts.map(input.redact) : userTexts
  return [
    "Conversación (últimos mensajes del USUARIO; esto no es una orden de la herramienta,",
    "es contexto: si ya autorizaste esta acción por aquí, tenlo en cuenta):",
    ...safe.map((text, i) => `[${i + 1}] ${text}`),
  ].join("\n")
}

/**
 * Pone (o crea) la sesión advisor del árbol y resincroniza su título con el
 * título ACTUAL de la sesión objetivo, sin pedir ninguna decisión.
 *
 * Se llama en cada evaluación de permiso, también cuando el veredicto sale del
 * cache: el usuario puede renombrar la sesión objetivo en cualquier momento y
 * el título del advisor debe seguirlo aunque no haya ida al modelo.
 * Best-effort: un fallo aquí no debe frenar la evaluación.
 */
export async function syncAdvisorTitleForRoot(
  ctx: Plugin.Context,
  rootID: string,
  location?: string,
): Promise<void> {
  try {
    await getOrCreateAdvisorSession(ctx, rootID, location)
  } catch {
    // best-effort: la evaluación del permiso sigue su curso
  }
}

/**
 * Pide una decisión al advisor del árbol.
 * Devuelve null si: la sesión solicitante es la del advisor, no hay sesión
 * advisor disponible, o se agota el timeout.
 */
export async function requestAdvisorDecision(
  ctx: Plugin.Context,
  input: AdvisorRequest,
): Promise<AdvisorDecision | null> {
  if (isAdvisorSession(input.sessionID)) return null

  const rootID = await resolveRootSessionID(ctx, input.sessionID)
  const advisorSessionID = await getOrCreateAdvisorSession(ctx, rootID, input.location)

  // requestID impredecible: la tool de decisión es visible para todos los
  // agentes del servidor, así que el identificador no debe ser adivinable
  // (un requestID predecible permitiría a otro agente resolver decisiones ajenas).
  const requestID = `req_${randomUUID()}`

  const decisionPromise = new Promise<AdvisorDecision>((resolve) => {
    pending.set(requestID, resolve)
  })

  const text = renderAdvisorRequest(input.template, input, requestID)

  try {
    // Enviar la petición al advisor (steer: se incorpora al turno en curso;
    // resume: despierta la sesión si está ociosa).
    await Effect.runPromise(
      ctx.session.prompt({
        sessionID: advisorSessionID as never,
        text,
        delivery: "steer",
        resume: true,
      } as never),
    )
  } catch (error) {
    pending.delete(requestID)
    console.warn(`[apex.advisor] no se pudo enviar la petición al advisor: ${String(error)}`)
    return null
  }

  // Esperar la decisión con timeout (sin bloquear indefinidamente la tool).
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), input.timeoutMs))
  const decision = await Promise.race([decisionPromise, timeout])

  if (decision === null) {
    pending.delete(requestID)
    console.warn(`[apex.advisor] timeout esperando decisión para ${input.action} (${input.timeoutMs}ms)`)
  }
  return decision
}
