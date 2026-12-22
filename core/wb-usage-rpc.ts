/**
 * `usage.*` methods of `apex-ui` (WORKBENCH.md §2, W1 usage store; W8 adds `usage.failures`).
 * The reads go to the apex daemon (daemon/usage.ts) through core/usage-client.ts. Errors come back as `{error, code}`.
 */
import type { WbHandlers } from "./workbench-rpc.js"
import { DEFAULT_USAGE_SETTINGS, usageClient, UsageClientError, type UsageClient, type UsageMethod, type UsageSettings } from "./usage-client.js"
import { APEX_VERSION } from "./version.js"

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

export interface UsageHandlerDeps {
  /** Replaces the daemon client (tests). */
  readonly client?: UsageClient
  /** The `usage` settings of this plugin instance (read per request). Unset: the defaults. */
  readonly settings?: () => UsageSettings | null | undefined
}

export function usageHandlers(deps: UsageHandlerDeps = {}): WbHandlers {
  const client =
    deps.client ??
    usageClient({
      version: APEX_VERSION,
      settings: () => deps.settings?.() ?? DEFAULT_USAGE_SETTINGS,
    })

  const read = (method: UsageMethod) => async (input: object) => {
    try {
      return await client.call(method, input as Record<string, unknown>)
    } catch (error) {
      if (error instanceof UsageClientError) return { error: error.message, code: error.code }
      return { error: "usage store failed", code: "internal" }
    }
  }

  return {
    "usage.summary": read("summary") satisfies (input: UsageSummaryInput) => Promise<Record<string, unknown>>,
    "usage.models": read("models") satisfies (input: UsageModelsInput) => Promise<Record<string, unknown>>,
    "usage.tools": read("tools") satisfies (input: UsageToolsInput) => Promise<Record<string, unknown>>,
    "usage.failures": read("failures") satisfies (input: UsageFailuresInput) => Promise<Record<string, unknown>>,
    "usage.timeseries": read("timeseries") satisfies (input: UsageTimeseriesInput) => Promise<Record<string, unknown>>,
    "usage.audit": read("audit") satisfies (input: UsageAuditInput) => Promise<Record<string, unknown>>,
  }
}
