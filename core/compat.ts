/**
 * Compatibilidad con la versión de OpenCode que carga el plugin.
 *
 * Dos capas. (1) Dependencias desalineadas: ver abajo. (2) Capacidades del host (`hostHas`, `isolate`): apex carga y
 * funciona en OpenCode 2.6.0 y posteriores; lo que falta apaga solo la función que lo necesita, con UNA línea de log,
 * nunca el plugin entero. Se detecta por capacidad (¿existe la función, el hook?), no por versión, salvo donde no hay
 * forma de mirar (`jobCancelIsQuiet`: es un parámetro de una ruta HTTP). No se envuelven las APIs que son iguales en
 * todas las versiones: los tipos publicados de `@opencode/plugin` 2.6.0, 2.6.3 y 2.6.7 son idénticos, y el `host.ts`
 * que arma el `ctx` no cambia entre v2.6.0 y v2.6.6 (inventario en docs/COMPAT.md).
 *
 * Desde 2.1, OpenCode sirve a los plugins `effect` y `@opencode/plugin` desde SU copia
 * (packages/plugin/src/runtime.ts): esos dos nunca se desalinean. Lo que sí viene del
 * node_modules de apex son los demás `@opencode/*` (`@opencode/schema`, `@opencode/client`,
 * `@opencode/plugin-browser`), que corren sobre el `effect` del host: si son de una versión
 * anterior, el fallo llega críptico (`Schema.isStartsWith is not a function`).
 * Aquí se detecta al cargar (OpenCode más nuevo que el `@opencode/plugin` instalado, o dos
 * copias de `effect` en disco) y se dice qué hacer.
 *
 * La caché npm de plugins de OpenCode no se refresca sola: tras actualizar OpenCode,
 * apex sigue con las dependencias de cuando se instaló hasta que se reinstala.
 */

import { readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Cause, Effect } from "effect"
import { pluginLog } from "./plugin-log.js"

interface Resolved {
  readonly dir: string
  readonly version: string
}

/**
 * Directorio y versión del paquete `name` tal como lo encuentra un módulo de `fromDir`:
 * el primer `node_modules/<name>` subiendo de directorio (la búsqueda de Node). No se usa
 * `require.resolve` porque los paquetes de OpenCode solo exportan la condición `import`.
 */
function resolvePackage(name: string, fromDir: string): Resolved | null {
  let dir = fromDir
  for (;;) {
    const candidate = join(dir, "node_modules", name)
    const pkg = readPackage(candidate)
    if (pkg?.name === name) return { dir: realpathSafe(candidate), version: pkg.version ?? "?" }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function readPackage(dir: string): { name?: string; version?: string } | null {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
  } catch {
    return null
  }
}

/** Cómo forzar que OpenCode reinstale apex y sus dependencias. */
const REINSTALL =
  "stop OpenCode, delete ~/.cache/opencode/npm/opencode-apex@* and start it again " +
  "(in 2.1 `opencode plugin update` only handles TUI plugins)"

/** major.minor numérico, o null si no se puede leer. */
function minor(version: string | undefined): [number, number] | null {
  const match = /^(\d+)\.(\d+)/.exec(version ?? "")
  return match ? [Number(match[1]), Number(match[2])] : null
}

/** true si `a` (major.minor) es posterior a `b`. */
export function newerMinor(a: string | undefined, b: string | undefined): boolean {
  const x = minor(a)
  const y = minor(b)
  if (!x || !y) return false
  return x[0] > y[0] || (x[0] === y[0] && x[1] > y[1])
}

/**
 * Avisos de compatibilidad (vacío = todo bien).
 * @param hostVersion versión de OpenCode (`ctx.app.version`)
 */
export function compatibilityWarnings(
  hostVersion: string | undefined,
  apexDir: string = dirname(dirname(fileURLToPath(import.meta.url))),
): string[] {
  const warnings: string[] = []
  const plugin = resolvePackage("@opencode/plugin", apexDir)
  const ownEffect = resolvePackage("effect", apexDir)
  const pluginEffect = plugin ? resolvePackage("effect", plugin.dir) : null

  if (ownEffect && pluginEffect && ownEffect.dir !== pluginEffect.dir) {
    warnings.push(
      `two copies of effect: apex uses ${ownEffect.version} and @opencode/plugin ${pluginEffect.version}. ` +
        `Reinstall the plugin: ${REINSTALL}.`,
    )
  }
  if (plugin && newerMinor(hostVersion, plugin.version)) {
    warnings.push(
      `OpenCode ${hostVersion} is newer than the @opencode/plugin ${plugin.version} installed with apex. ` +
        `Reinstall it to realign versions: ${REINSTALL}.`,
    )
  }
  return warnings
}

// ---------------------------------------------------------------------------
// Capacidades del host
// ---------------------------------------------------------------------------

/**
 * ¿`path` (p. ej. `experimental.push.hook`) es una función en el `ctx` del host? Mira el objeto vivo, no la versión.
 * Ningún tramo intermedio que falte lanza.
 */
export function hostHas(ctx: unknown, path: string): boolean {
  let node: unknown = ctx
  for (const key of path.split(".")) {
    if ((typeof node !== "object" && typeof node !== "function") || node === null) return false
    node = (node as Record<string, unknown>)[key]
  }
  return typeof node === "function"
}

const NOTED_KEY = Symbol.for("apex.compat.noted.v1")

/** Líneas ya escritas (ámbito de proceso: cada instancia del plugin carga su propia copia del módulo). */
function noted(): Set<string> {
  const holder = globalThis as Record<symbol, Set<string> | undefined>
  return (holder[NOTED_KEY] ??= new Set())
}

/** Escribe `text` una sola vez por `key` y proceso (un fallo que se repite en cada uso no llena el log). */
export function logOnce(key: string, level: "info" | "warn", text: string): void {
  if (noted().has(key)) return
  noted().add(key)
  pluginLog(level, text)
}

/** Una función queda apagada en este OpenCode: UNA línea de log por función y proceso, y el resto sigue. */
export function featureOff(feature: string, reason: string): void {
  failedFeatures().add(feature)
  logOnce(feature, "warn", `[apex] ${feature} is off: ${reason}`)
}

const FAILED_KEY = Symbol.for("apex.compat.failed.v1")

/** Names of the features that turned themselves off (process-wide, like the log lines). Lets a report not count them as on. */
export function failedFeatures(): Set<string> {
  const holder = globalThis as Record<symbol, Set<string> | undefined>
  return (holder[FAILED_KEY] ??= new Set())
}

/**
 * Registra una función del plugin sin que su fallo tumbe a las demás: un fallo o defecto al registrarla (una API del
 * host que falta o cambió) apaga ESA función con una línea de log y devuelve `fallback`. Las interrupciones no se
 * capturan (el cierre del scope sigue funcionando).
 */
export function isolate<R>(feature: string, effect: Effect.Effect<void, never, R>): Effect.Effect<void, never, R>
export function isolate<A, R>(feature: string, effect: Effect.Effect<A, never, R>, fallback: A): Effect.Effect<A, never, R>
export function isolate<A, R>(feature: string, effect: Effect.Effect<A, never, R>, fallback?: A): Effect.Effect<A | undefined, never, R> {
  return effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync(() => {
            featureOff(feature, `could not register on this OpenCode (${firstLine(Cause.pretty(cause))})`)
            return fallback
          }),
    ),
  )
}

function firstLine(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim().length > 0) ?? text
  return line.trim().slice(0, 200)
}

/** Compara `a` y `b` (`major.minor.patch`, sufijos ignorados). Undefined si alguna no se lee. */
export function compareVersions(a: string | undefined, b: string | undefined): number | undefined {
  const parse = (version: string | undefined) => {
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version ?? "")
    return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : undefined
  }
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return undefined
  for (let index = 0; index < 3; index++) {
    const delta = (x[index] ?? 0) - (y[index] ?? 0)
    if (delta !== 0) return delta < 0 ? -1 : 1
  }
  return 0
}

/**
 * `POST /api/experimental/job/:id/cancel?quiet=true` existe desde OpenCode 2.6.4 (protocol/groups/job.ts `CancelQuery`,
 * ausente en v2.6.0 a v2.6.3). Antes, el parámetro se ignora y la cancelación manda además su aviso a la sesión.
 * No hay forma de detectarlo sin una llamada, así que es la única función que se decide por versión. Versión
 * desconocida: se supone que sí.
 */
export const JOB_CANCEL_QUIET_SINCE = "2.6.4"

export function jobCancelIsQuiet(hostVersion: string | undefined): boolean {
  const order = compareVersions(hostVersion, JOB_CANCEL_QUIET_SINCE)
  return order === undefined || order >= 0
}
