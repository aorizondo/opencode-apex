/**
 * Handler map of the workbench methods of the `apex-ui` RPC (docs/design/WORKBENCH.md §2 "New RPC methods").
 *
 * Each core/wb-<group>-rpc.ts owns one group. ui.ts spreads the merged map through `effectHandlers`, so every
 * handler may return a plain Promise. Stubs answer `{ error, code: "not-implemented" }` until their lane lands.
 * Only `plan.gantt` is real in phase 0: it is a pure view → layout call (core/plan-gantt.ts).
 */

import { maintHandlers } from "./wb-maint-rpc.js"
import { memoryHandlers } from "./wb-memory-rpc.js"
import { planHandlers, type PlanDeps } from "./wb-plan-rpc.js"
import { proposalsHandlers } from "./wb-proposals-rpc.js"
import { usageHandlers } from "./wb-usage-rpc.js"
import { voiceHandlers } from "./wb-voice-rpc.js"

/** One RPC handler: input from the client, reply as a plain object (the reply is `{ error, code }` on failure). */
export type WbHandler = (input: any) => Promise<Record<string, unknown>>

export type WbHandlers = Record<string, WbHandler>

/** Input of a method with no fields. */
export type EmptyInput = Record<string, unknown>

export interface WorkbenchDeps {
  plan: PlanDeps
}

/** Every workbench method, merged. ui.ts registers them next to the settings and plan methods. */
export function workbenchHandlers(deps: WorkbenchDeps): WbHandlers {
  return {
    ...usageHandlers(),
    ...planHandlers(deps.plan),
    ...maintHandlers(),
    ...memoryHandlers(),
    ...proposalsHandlers(),
    ...voiceHandlers(),
  }
}
