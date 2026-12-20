/**
 * `usage.*` methods of `apex-ui` (WORKBENCH.md §2, W1 usage store; W8 adds `usage.failures`).
 * Stubs until the daemon usage store lands: each returns a fixed error reply.
 */
import type { WbHandlers } from "./workbench-rpc.js"

export interface UsageSummaryInput {
  days: number
  projectID?: string
}

export interface UsageModelsInput {
  days: number
  projectID?: string
  by: ("model" | "variant" | "agent" | "taskClass")[]
}

export interface UsageToolsInput {
  days: number
  projectID?: string
  agent?: string
}

export interface UsageFailuresInput {
  days: number
  by: "instruction" | "agent" | "tool"
}

export interface UsageTimeseriesInput {
  metric: "steps" | "tokens" | "costUSD" | "toolCalls" | "toolErrors"
  days: number
  bucket: "hour" | "day"
  by?: string
}

export interface UsageAuditInput {
  days: number
}

export function usageHandlers(): WbHandlers {
  return {
    "usage.summary": async (_input: UsageSummaryInput) => ({ error: "not implemented", code: "not-implemented" }),
    "usage.models": async (_input: UsageModelsInput) => ({ error: "not implemented", code: "not-implemented" }),
    "usage.tools": async (_input: UsageToolsInput) => ({ error: "not implemented", code: "not-implemented" }),
    "usage.failures": async (_input: UsageFailuresInput) => ({ error: "not implemented", code: "not-implemented" }),
    "usage.timeseries": async (_input: UsageTimeseriesInput) => ({ error: "not implemented", code: "not-implemented" }),
    "usage.audit": async (_input: UsageAuditInput) => ({ error: "not implemented", code: "not-implemented" }),
  }
}
