/**
 * `proposals.*` methods of `apex-ui` (WORKBENCH.md §2, D10; W12 proposals engine). Stubs until it lands.
 */
import type { WbHandlers } from "./workbench-rpc.js"

export interface ProposalsListInput {
  status?: string
  kind?: string
}

export interface ProposalsDecideInput {
  id: string
  decision: string
}

export interface ProposalsRevertInput {
  id: string
}

export function proposalsHandlers(): WbHandlers {
  return {
    "proposals.list": async (_input: ProposalsListInput) => ({ error: "not implemented", code: "not-implemented" }),
    "proposals.decide": async (_input: ProposalsDecideInput) => ({ error: "not implemented", code: "not-implemented" }),
    "proposals.revert": async (_input: ProposalsRevertInput) => ({ error: "not implemented", code: "not-implemented" }),
  }
}
