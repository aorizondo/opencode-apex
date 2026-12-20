/**
 * `plan.gantt` of `apex-ui` (WORKBENCH.md §2, D5). The only real workbench method in phase 0: the layout is the pure
 * `planGantt` (core/plan-gantt.ts) over the live plan view. Clients only draw it.
 */
import type { PlanView } from "../rpc-ui.js"
import { planGantt } from "./plan-gantt.js"
import type { WbHandlers } from "./workbench-rpc.js"

export interface PlanDeps {
  /** The root of `sessionID` and its live plan view (null when the root has no plan). */
  view(sessionID: string): Promise<{ rootID: string; view: PlanView | null }>
}

export function planHandlers(deps: PlanDeps): WbHandlers {
  return {
    "plan.gantt": async (input: { sessionID?: unknown }) => {
      const sessionID = String(input?.sessionID ?? "")
      if (!sessionID) return { error: "missing sessionID" }
      const { rootID, view } = await deps.view(sessionID)
      if (!view) return { error: "this session has no plan", code: "no-plan" }
      // Closed blocked time per step (plan.ts `blockedMs`). The open wait (`blockedAt`) is read from the view by planGantt.
      const blockedMs: Record<number, number> = {}
      for (const step of view.steps) if (step.blockedMs !== undefined) blockedMs[step.id] = step.blockedMs
      return { ...planGantt(view, view.now, { rootID, blockedMs }) }
    },
  }
}
