/**
 * Procesos de fondo que arrancan las herramientas de shell de una tarea (plan.ts, cambio 5 de 2.1).
 *
 * Qué registra: los procesos que siguen vivos al terminar una llamada `shell` y que no existían antes
 * de ella, con la misma cabeza de comando. Se atribuyen a la sesión que llamó (la raíz o una hija) y,
 * por ella, a la raíz del árbol. Sin /proc (no Linux) no se registra nada.
 *
 * Qué permite: que el panel los liste y los pare (RPC `plan.stopProcess`, sin modelo) y que el guard
 * deje matar a la propia tarea un PID suyo (`kill <pid>`, core/guard.ts). Nada más se permite. Ese permiso
 * exige la huella registrada (isOwnedProcess: arranque, línea de comando, sesión y padre si es detectable).
 *
 * Límite: la atribución al registrar es por cabeza de comando y momento, no por lineaje de procesos. Dos
 * llamadas simultáneas con la misma cabeza pueden cruzarse al registrar; la huella impide que el `kill`
 * alcance a otro proceso después (PID reutilizado u otra orden), pero no corrige una atribución cruzada.
 *
 * Estado en globalThis (`Symbol.for`): varias instancias del plugin en un proceso comparten el registro.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"

export interface TaskProcess {
  pid: number
  /** Primeras palabras del comando, ya redactadas por quien registra. */
  head: string
  /** Sesión que llamó a la herramienta de shell (la raíz o una hija). */
  sessionID: string
  startedAt: number
  /** Puertos que el comando menciona (`-p 8080`, `:3000`). Vacío si no hay ninguno. */
  ports: number[]
  /** Huella del proceso al registrarlo (processIdentity). Sin ella nunca se permite matarlo. */
  identity?: ProcIdentity
}

/** Huella de un proceso: quién es y de qué arranque, para no confundirlo con otro que reutilice su PID. */
export interface ProcIdentity {
  /** Campo 22 de /proc/<pid>/stat (starttime, en ticks desde el arranque del sistema). */
  startTime: string
  /** Línea de comando completa (argv unido por espacios). */
  cmdline: string
  ppid: number
  /** Sesión de shell (campo 6 de stat). */
  session: number
}

const CELL = Symbol.for("apex.plan.processes.v1")

interface Store {
  /** Raíz → procesos registrados por PID. */
  byRoot: Map<string, Map<number, TaskProcess & { stoppedAt?: number }>>
  /** Sesión (raíz o hija) → raíz de su árbol, para que el guard responda sin esperar. */
  sessionRoot: Map<string, string>
}

function store(): Store {
  const bag = globalThis as Record<symbol, Store | undefined>
  bag[CELL] ??= { byRoot: new Map(), sessionRoot: new Map() }
  return bag[CELL]!
}

/** Tabla de procesos del sistema: pid → línea de comando. Lee /proc; sin /proc, vacía. */
export function processTable(procRoot = "/proc"): Map<number, string> {
  const out = new Map<number, string>()
  let names: string[]
  try {
    names = readdirSync(procRoot)
  } catch {
    return out
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      out.set(Number(name), readFileSync(`${procRoot}/${name}/cmdline`, "utf8").split("\0").join(" ").trim())
    } catch {
      // El proceso terminó entre el listado y la lectura.
    }
  }
  return out
}

interface ProcStat {
  state: string
  ppid: number
  session: number
  startTime: string
}

/** /proc/<pid>/stat: formato "pid (comando) estado ppid pgrp sesión …". Undefined si no se puede leer. */
function readStat(pid: number, procRoot: string): ProcStat | undefined {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8")
    // El comando puede traer paréntesis: se corta en el último ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    // fields[0] es el campo 3 (estado): starttime es el campo 22, fields[19].
    return { state: fields[0] ?? "", ppid: Number(fields[1]), session: Number(fields[3]), startTime: fields[19] ?? "" }
  } catch {
    return undefined
  }
}

function readCmdline(pid: number, procRoot: string): string | undefined {
  try {
    return readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").split("\0").join(" ").trim()
  } catch {
    return undefined
  }
}

/** Vivo = existe y no es zombi. */
export function isAlive(pid: number, procRoot = "/proc"): boolean {
  if (!existsSync(`${procRoot}/${pid}`)) return false
  const stat = readStat(pid, procRoot)
  return stat !== undefined && stat.state !== "Z" && stat.state !== "X"
}

/** Huella actual de un proceso (undefined si no existe o no se puede leer). */
export function processIdentity(pid: number, procRoot = "/proc"): ProcIdentity | undefined {
  const stat = readStat(pid, procRoot)
  const cmdline = readCmdline(pid, procRoot)
  if (!stat || cmdline === undefined) return undefined
  return { startTime: stat.startTime, cmdline, ppid: stat.ppid, session: stat.session }
}

/**
 * ¿Sigue siendo el proceso registrado? Solo si: vivo, mismo arranque (starttime), misma línea de comando
 * completa y misma sesión de shell. El padre se compara cuando es detectable: si el padre registrado sigue
 * vivo y el proceso ya no cuelga de él, no casa. Si el padre murió (el shell de `cmd &` terminó), el
 * proceso quedó huérfano y eso no es detectable: no bloquea. Sin huella registrada, nunca casa.
 */
export function isOwnedProcess(proc: TaskProcess, procRoot = "/proc"): boolean {
  const recorded = proc.identity
  if (!recorded || !isAlive(proc.pid, procRoot)) return false
  const now = processIdentity(proc.pid, procRoot)
  if (!now) return false
  if (now.startTime !== recorded.startTime) return false // PID reutilizado: otro arranque
  if (now.cmdline !== recorded.cmdline) return false // misma PID, otra orden
  if (now.session !== recorded.session) return false // otra sesión de shell
  if (now.ppid !== recorded.ppid && isAlive(recorded.ppid, procRoot)) return false // cadena de padres distinta
  return true
}

/** Procesos nuevos desde `before` cuya línea de comando contiene la cabeza de `command` y que siguen vivos. */
export function newProcesses(before: Map<number, string>, after: Map<number, string>, command: string, procRoot = "/proc"): { pid: number; cmd: string }[] {
  const needle = commandNeedle(command)
  if (!needle) return []
  const out: { pid: number; cmd: string }[] = []
  for (const [pid, cmd] of after) {
    if (before.has(pid) || pid === process.pid || !cmd.includes(needle)) continue
    // El propio shell que envuelve el comando no es el proceso de fondo.
    if (/^(\S*\/)?(ba|z|da|k)?sh(\s|$)/.test(cmd)) continue
    if (isAlive(pid, procRoot)) out.push({ pid, cmd })
  }
  return out
}

/** Las dos primeras palabras del comando: lo que identifica el proceso en la línea de comando. */
export function commandNeedle(command: string): string {
  return String(command ?? "")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(" ")
}

/** Cabeza para el panel: primeras palabras, cortada a `max` caracteres. Quien llama la redacta antes. */
export function commandHead(command: string, max = 60): string {
  const text = String(command ?? "").replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Puertos que el comando menciona: `-p 8080`, `--port=3000`, `:5173`. Solo números válidos. */
export function portsIn(command: string): number[] {
  const out = new Set<number>()
  for (const match of String(command ?? "").matchAll(/(?:^|\s)(?:-p|--port)(?:\s+|=)(\d{2,5})\b|:(\d{2,5})\b/g)) {
    const port = Number(match[1] ?? match[2])
    if (Number.isInteger(port) && port > 0 && port <= 65535) out.add(port)
  }
  return [...out].sort((a, b) => a - b)
}

/** La sesión pertenece al árbol de `rootID`: todas sus llamadas de shell quedan ligadas a esa raíz. */
export function linkSession(sessionID: string, rootID: string): void {
  if (sessionID && rootID) store().sessionRoot.set(sessionID, rootID)
}

export function rootOfSession(sessionID: string): string | undefined {
  return store().sessionRoot.get(sessionID)
}

/** Registra un proceso de la raíz (si el PID ya estaba, no se cambia). */
export function recordProcess(rootID: string, proc: TaskProcess): void {
  const map = store().byRoot.get(rootID) ?? new Map()
  store().byRoot.set(rootID, map)
  if (!map.has(proc.pid)) map.set(proc.pid, { ...proc })
}

/**
 * Procesos vivos y no parados de una raíz. Los muertos salen del registro al leerlo.
 * `procRoot` inyectable en tests.
 */
function liveRecords(rootID: string, procRoot: string): (TaskProcess & { stoppedAt?: number })[] {
  const map = store().byRoot.get(rootID)
  if (!map) return []
  const out: (TaskProcess & { stoppedAt?: number })[] = []
  for (const [pid, proc] of [...map]) {
    if (proc.stoppedAt !== undefined || !isAlive(pid, procRoot)) {
      map.delete(pid)
      continue
    }
    out.push(proc)
  }
  return out
}

export function taskProcesses(rootID: string, procRoot = "/proc"): TaskProcess[] {
  return liveRecords(rootID, procRoot).map((proc) => ({
    pid: proc.pid,
    head: proc.head,
    sessionID: proc.sessionID,
    startedAt: proc.startedAt,
    ports: proc.ports,
  }))
}

/**
 * PIDs que el árbol de `rootID` puede parar: vivos, no parados y que siguen siendo el proceso registrado
 * (isOwnedProcess). Un PID reutilizado o con otra orden no entra. Se calcula en cada decisión.
 */
export function ownedPIDs(rootID: string, procRoot = "/proc"): Set<number> {
  return new Set(liveRecords(rootID, procRoot).filter((proc) => isOwnedProcess(proc, procRoot)).map((proc) => proc.pid))
}

/** Marca un proceso como parado por la persona o por la tarea. Devuelve false si no es suyo. */
export function markStopped(rootID: string, pid: number, now: number = Date.now()): boolean {
  const entry = store().byRoot.get(rootID)?.get(pid)
  if (!entry) return false
  entry.stoppedAt = now
  return true
}

/** Tests: vacía el registro. */
export function resetProcessesForTest(): void {
  store().byRoot.clear()
  store().sessionRoot.clear()
}

/**
 * `kill <pid>` (o `kill -9 <pid>`) de un PID del árbol de `owned`. Una sola orden, sin encadenar:
 * cualquier otra cosa no es un `kill` de la tarea y sigue su camino. Devuelve el PID, o null.
 */
export function killedPID(resource: string): number | null {
  const match = String(resource ?? "").match(/^\s*kill(?:\s+-[A-Za-z0-9]+)?\s+(\d+)\s*$/)
  if (!match) return null
  const pid = Number(match[1])
  return Number.isInteger(pid) && pid > 0 ? pid : null
}
