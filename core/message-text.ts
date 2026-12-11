/**
 * Text of a user message from `ctx.session.context` (OpenCode 2.4: `text` at the top level, see
 * `@opencode/schema/session-message` `User`). `payload.text` is read too, for older servers and
 * inbox items (`@opencode/schema/session-inbox`). Returns undefined for anything that is not a user
 * message with text.
 */
export function userMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined
  const m = message as { type?: unknown; text?: unknown; payload?: { text?: unknown } }
  if (m.type !== "user") return undefined
  if (typeof m.text === "string") return m.text
  if (typeof m.payload?.text === "string") return m.payload.text
  return undefined
}
