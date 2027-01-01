/**
 * What an MCP tool does, from its name: for the risk classes `mcp-write`, `mcp-unknown` and `external-messaging`
 * (core/risk-classes.ts). Pure.
 */

/** Verbs of a tool that writes, changes or starts something. Any of them in the name makes it a writer. */
const WRITE_VERBS = new Set(
  (
    "send create update delete remove edit write post archive unarchive move upload set clear start stop invite mark reply forward publish " +
    "push run execute exec call trigger cancel approve reject revoke grant rename copy add insert append put patch save import sync reset " +
    "restart kill disable enable toggle assign unassign pin unpin react like follow unfollow block unblock mute unmute leave join login " +
    "logout pay charge refund deploy install uninstall reboot restore rollback merge close reopen submit apply commit confirm cancel " +
    "schedule snooze dismiss resolve transfer attach detach tag untag label share unshare ban kick promote demote reorder replace " +
    "reply respond email text notify dispatch emit write_file destroy drop purge wipe erase truncate overwrite modify change convert " +
    "generate fork star unstar subscribe unsubscribe register unregister rotate revoke reveal unlock lock mount unmount"
  ).split(" "),
)
/** Verbs of a tool that only looks. Without a writer verb, one of these makes it free. */
const READ_VERBS = new Set(
  (
    "get list search read find fetch view describe status show query lookup count check inspect browse info ping preview " +
    "whoami health version stats summary summarize history recent latest peek exists has is can validate verify diff compare " +
    "retrieve load poll watch tail export_status help capabilities schema"
  ).split(" "),
)

export type McpKind = "read" | "write" | "unknown"

/**
 * Reads or writes? OpenCode does not hand the MCP annotation to plugins (readOnlyHint is read in tool/mcp.ts:93-97 only to
 * derive Code Mode's `idempotent` flag, which `idempotentHint` also sets, and destructiveHint is dropped; the plugin API's
 * ToolDomain exposes `Tool.Info` without it), so the verb in the tool's name decides. A writer verb anywhere wins
 * (`mark_read` writes), then a reader verb frees it; no known verb is "unknown", which asks.
 */
export function classifyMcpTool(tool: string): McpKind {
  const tokens = tokensOf(tool)
  if (tokens.some((token) => WRITE_VERBS.has(token))) return "write"
  if (tokens.some((token) => READ_VERBS.has(token))) return "read"
  return "unknown"
}

/** OpenCode's permission action for an MCP tool: `<namespace>_<tool>` (tool/mcp.ts `name`, tool/runtime.ts `effectiveName`). */
export const mcpNamespace = (server: string): string => server.replace(/[^a-zA-Z0-9_-]/g, "_").replaceAll(".", "_")

/** Verbs that reach other people, or move their money, whatever else is in the name. */
const MESSAGING_VERBS = new Set("send reply respond forward tweet dm broadcast notify pay charge refund".split(" "))
/** Words that are a message only when the tool does not just read them: `post_status` does, `get_post` does not. */
const MESSAGING_WORDS = new Set("post email mail sms text message share publish invite comment".split(" "))

const tokensOf = (tool: string): string[] =>
  tool
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

/** The word that makes a tool a messaging one, if any. */
export function messagingVerb(tool: string): string | undefined {
  const tokens = tokensOf(tool)
  const verb = tokens.find((token) => MESSAGING_VERBS.has(token))
  if (verb) return verb
  return tokens.some((token) => READ_VERBS.has(token)) ? undefined : tokens.find((token) => MESSAGING_WORDS.has(token))
}
