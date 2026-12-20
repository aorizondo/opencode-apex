/**
 * `maint.*` methods of `apex-ui` (WORKBENCH.md §2; W5 stuck detector). Stubs until maintenance.ts is built.
 */
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

export interface MaintActInput {
  sessionID: string
  /** Ladder actions only (rungs 1–3); rungs 4–6 are never run from here. */
  action: string
}

export interface MaintHistoryInput {
  days: number
}

export function maintHandlers(): WbHandlers {
  return {
    "maint.stuck": async (_input: EmptyInput) => ({ error: "not implemented", code: "not-implemented" }),
    "maint.act": async (_input: MaintActInput) => ({ error: "not implemented", code: "not-implemented" }),
    "maint.history": async (_input: MaintHistoryInput) => ({ error: "not implemented", code: "not-implemented" }),
  }
}
