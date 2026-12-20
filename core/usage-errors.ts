/**
 * Error classes for the usage metrics (docs/design/WORKBENCH.md D3, W1). The rollup stores the class of
 * each tool call and step error, never the message. Pure and table-driven: the first rule that matches
 * wins, so the order of RULES is the policy. Messages are matched as they come from OpenCode (apex guard
 * text is Spanish or English; both are covered).
 */

export const ERROR_CLASSES = ["policy", "tool-misuse", "env", "provider", "aborted", "other"] as const
export type ErrorClass = (typeof ERROR_CLASSES)[number]
/** What a completed tool call is stored as: `ok`, or one of the error classes. */
export type ToolOutcome = "ok" | ErrorClass

export interface ErrorInput {
  /** `state.error.type` of a tool part, or `error.type` of a step. */
  type?: unknown
  message?: unknown
  /** HTTP-like status of a provider error (`error.status`). Not used by the rules yet; kept for the record. */
  status?: unknown
}

/** apex guard and swarm refusals, plus OpenCode's own non-interactive restriction. */
const POLICY_TEXT = /prompt was refused|was refused|fuera del alcance|demasiado amp|se deniega|no ejecuta|solo ejecuta|managed by the person|may only run read-only|belongs to git-ops|cannot ask the user|non-interactive run/i
/** Provider or transport failures reported by the model layer. */
const PROVIDER_TEXT = /API Error|Upstream request failed|Provider request failed|Provider reported|Cannot connect to API|Streaming response failed|rate limit|overloaded|quota/i
/** The model sent arguments the tool cannot use (edit with a missing or identical oldString). */
const MISUSE_TEXT = /oldString|newString|Invalid arguments|Missing key|Invalid (input|parameter)|expected exactly one/i
/** The environment: missing paths, timeouts, network. */
const ENV_TEXT = /does not exist|not found|no such file|ENOENT|EACCES|EPERM|timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|Unable to fetch|status code|fetch failed|network/i
/** Cancellation by the person or by the runtime. */
const ABORT_TEXT = /interrupted|cancel+ed|dismissed|shut down|will not be resumed|aborted/i

interface Rule {
  cls: ErrorClass
  test: (type: string, message: string) => boolean
}

const RULES: readonly Rule[] = [
  { cls: "aborted", test: (type) => type === "aborted" },
  { cls: "policy", test: (type, message) => type === "permission.rejected" || /⛔\s*apex\./.test(message) || POLICY_TEXT.test(message) },
  { cls: "provider", test: (type, message) => type.startsWith("provider.") || PROVIDER_TEXT.test(message) },
  { cls: "tool-misuse", test: (_type, message) => MISUSE_TEXT.test(message) },
  { cls: "env", test: (_type, message) => ENV_TEXT.test(message) },
  { cls: "aborted", test: (_type, message) => ABORT_TEXT.test(message) },
]

const text = (value: unknown): string => (typeof value === "string" ? value : value == null ? "" : String(value))

/** Class of one error. Unknown shapes fall through to `other`. */
export function classifyError(input: ErrorInput): ErrorClass {
  const type = text(input.type)
  const message = text(input.message)
  for (const rule of RULES) if (rule.test(type, message)) return rule.cls
  return "other"
}

/**
 * Outcome of a tool part's `state`: `ok` when completed, the error class when it failed, and undefined
 * while it is still running, pending or streaming (not a finished call, not counted yet).
 */
export function classifyToolState(state: unknown): ToolOutcome | undefined {
  const s = (state ?? {}) as { status?: unknown; error?: { type?: unknown; message?: unknown } | null }
  if (s.status === "completed") return "ok"
  if (s.status === "error") return classifyError(s.error ?? {})
  return undefined
}

/** Class of a step (assistant message) error, or undefined when the step had no error. */
export function classifyStepError(data: unknown): ErrorClass | undefined {
  const d = (data ?? {}) as { error?: { type?: unknown; message?: unknown; status?: unknown } | null; finish?: unknown }
  if (d.error && typeof d.error === "object") return classifyError(d.error)
  if (d.finish === "error") return "other"
  return undefined
}
