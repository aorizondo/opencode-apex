/**
 * Órdenes permanentes de memoria («cuando encuentres algo de X, grábatelo»).
 *
 * Viven en `<wiki>/orders.json` (la wiki de core/wiki.ts). Escritura bajo el bloqueo de fichero
 * de core/registry.ts (`withFileLock`) y volcado atómico, como el registro de la máquina.
 *
 * Ámbitos:
 *   - session: solo para el árbol de sesiones que la creó (`rootID`).
 *   - project: solo para el directorio de proyecto donde se creó (`project`).
 *   - global: siempre.
 */

import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "./registry.js"
import { followMemory, withWikiLock, writeAtomic } from "./wiki.js"
import { liveDir } from "./memory-home.js"

export type OrderScope = "session" | "project" | "global"
export const ORDER_SCOPES: readonly OrderScope[] = ["session", "project", "global"]

export interface MemoryOrder {
  id: string
  topic: string
  instruction: string
  scope: OrderScope
  /** Solo en ámbito session. */
  rootID?: string
  /** Solo en ámbito project. */
  project?: string
  createdAt: number
}

/** Lo que pide quien crea la orden (sin id ni fecha). */
export interface OrderDraft {
  topic: string
  instruction: string
  scope: OrderScope
  rootID?: string
  project?: string
}

const MAX_TEXT = 500

/** Texto de una línea, sin espacios sobrantes y acotado. */
function clean(text: unknown): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT)
}

export function ordersFile(dir: string): string {
  return join(liveDir(dir), "orders.json")
}

function isOrder(value: unknown): value is MemoryOrder {
  if (typeof value !== "object" || value === null) return false
  const order = value as Partial<MemoryOrder>
  return (
    typeof order.id === "string" &&
    typeof order.topic === "string" &&
    typeof order.instruction === "string" &&
    typeof order.scope === "string" &&
    (ORDER_SCOPES as readonly string[]).includes(order.scope) &&
    typeof order.createdAt === "number"
  )
}

/** Lee el fichero; un fichero corrupto lanza (las escrituras no lo pisan en silencio). */
function loadStrict(dir: string): MemoryOrder[] {
  const file = ordersFile(dir)
  if (!existsSync(file)) return []
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
  if (!Array.isArray(raw)) throw new Error(`orders.json is not a list: ${file}`)
  return raw.filter(isOrder)
}

/** Every order, whatever its scope. Throws when the file is corrupt: for a caller that must not take "unreadable" for "none". */
export function readOrders(dir: string): MemoryOrder[] {
  return loadStrict(dir)
}

/** Lectura para consultas: un fichero corrupto da lista vacía y avisa. */
function loadLenient(dir: string): MemoryOrder[] {
  try {
    return loadStrict(dir)
  } catch (error) {
    console.error(`[apex.memory] could not read the orders in ${dir}, ignored: ${String(error)}`)
    return []
  }
}

/** Crea una orden y la guarda. Valida el ámbito: session exige rootID, project exige project. */
export function addOrder(dir: string, draft: OrderDraft, now: number = Date.now()): MemoryOrder {
  return followMemory(dir, (live) => addOrderIn(live, draft, now))
}

function addOrderIn(dir: string, draft: OrderDraft, now: number): MemoryOrder {
  const topic = clean(draft.topic)
  const instruction = clean(draft.instruction)
  if (!topic) throw new Error("topic required")
  if (!instruction) throw new Error("instruction required")
  if (!ORDER_SCOPES.includes(draft.scope)) throw new Error(`invalid scope: "${draft.scope}"`)
  if (draft.scope === "session" && !draft.rootID) throw new Error("scope session needs rootID")
  if (draft.scope === "project" && !draft.project) throw new Error("scope project needs project")
  const order: MemoryOrder = {
    id: randomUUID().slice(0, 8),
    topic,
    instruction,
    scope: draft.scope,
    ...(draft.scope === "session" ? { rootID: draft.rootID } : {}),
    ...(draft.scope === "project" ? { project: draft.project } : {}),
    createdAt: now,
  }
  const file = ordersFile(dir)
  withWikiLock(dir, () => withFileLock(file, () => {
    const orders = loadStrict(dir)
    orders.push(order)
    writeAtomic(file, `${JSON.stringify(orders, null, 2)}\n`)
  }))
  return order
}

/** Quita una orden por id. Devuelve true si existía. */
export function removeOrder(dir: string, id: string): boolean {
  return followMemory(dir, (live) => removeOrderIn(live, id))
}

function removeOrderIn(dir: string, id: string): boolean {
  const file = ordersFile(dir)
  return withWikiLock(dir, () => withFileLock(file, () => {
    const orders = loadStrict(dir)
    const kept = orders.filter((order) => order.id !== id)
    if (kept.length === orders.length) return false
    writeAtomic(file, `${JSON.stringify(kept, null, 2)}\n`)
    return true
  }))
}

/**
 * Órdenes que aplican a una sesión: las de su raíz (session), las de su proyecto (project) y
 * todas las globales. Sin `project`, las de ámbito project no aplican.
 */
export function ordersFor(dir: string, scope: { rootID?: string; project?: string }): MemoryOrder[] {
  return loadLenient(dir).filter((order) => {
    if (order.scope === "global") return true
    if (order.scope === "session") return scope.rootID !== undefined && order.rootID === scope.rootID
    return scope.project !== undefined && order.project === scope.project
  })
}

/** Texto de las órdenes para meter en el contexto: «- <topic>: <instruction>» por línea, o "" si no hay. */
export function ordersText(orders: readonly MemoryOrder[]): string {
  return orders.map((order) => `- ${order.topic}: ${order.instruction}`).join("\n")
}
