/**
 * `memory.*` methods of `apex-ui` (WORKBENCH.md §2; W10 memory backend, W14 embeddings).
 * Stubs until core/memory-admin.ts and core/memory-effect.ts land.
 */
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

export interface MemoryListInput {
  scope: "global" | "project"
  q?: string
  state?: string
  sort?: string
}

export interface MemoryGetInput {
  id: string
}

export interface MemoryUpdateInput {
  id: string
  text: string
}

export interface MemorySupersedeInput {
  id: string
  by?: string
}

export interface MemoryRestoreInput {
  id: string
  version: number
}

export interface MemoryEffectInput {
  days: number
}

export interface MemoryLabelInput {
  deliveryAt: number
  sessionID: string
  id: string
  relevant: boolean
}

export function memoryHandlers(): WbHandlers {
  return {
    "memory.list": async (_input: MemoryListInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.get": async (_input: MemoryGetInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.update": async (_input: MemoryUpdateInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.supersede": async (_input: MemorySupersedeInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.restore": async (_input: MemoryRestoreInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.effect": async (_input: MemoryEffectInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.label": async (_input: MemoryLabelInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.embeddings.status": async (_input: EmptyInput) => ({ error: "not implemented", code: "not-implemented" }),
    "memory.embeddings.eval": async (_input: EmptyInput) => ({ error: "not implemented", code: "not-implemented" }),
  }
}
