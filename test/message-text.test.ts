/**
 * User message text from `ctx.session.context` (OpenCode 2.4.5 shape: `text` at the top level, see
 * packages/schema/src/session-message.ts `User`). The readers must see the person's messages on that
 * shape (advisor conversation, activity for advisor and librarian, `[step N]` pairing), and keep
 * reading `payload.text` for older servers and inbox items.
 * Run: bun test/message-text.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { Effect } = await import("effect")
const { userMessageText } = await import(`${APEX}/core/message-text.ts`)
const activity = await import(`${APEX}/core/activity.ts`)
const SESSION = await import(`${APEX}/core/advisor-session.ts`)
const { firstUserText } = await import(`${APEX}/core/metrics-ledger.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

/** A user message as OpenCode 2.4.5 returns it from session.context (text at the top level). */
const realUser = (id: string, text: string, metadata: Record<string, unknown> = {}) => ({
  id,
  type: "user",
  text,
  files: [],
  agents: [],
  skills: [],
  metadata: { displayText: text, ...metadata },
})
/** A user message in the legacy shape (text under payload): older servers and inbox items. */
const legacyUser = (id: string, text: string) => ({ id, type: "user", payload: { text } })
const agent = (id: string, text: string) => ({ id, type: "assistant", content: [{ type: "text", text }] })
const ctxWith = (messages: readonly unknown[]) => ({ session: { context: () => Effect.succeed(messages) } }) as never

console.log("## userMessageText")
{
  check("2.4.5 shape: top-level text", userMessageText(realUser("u1", "aplica autoApply")) === "aplica autoApply")
  check("legacy shape: payload.text", userMessageText(legacyUser("u2", "hola")) === "hola")
  check("top-level text wins over payload.text", userMessageText({ type: "user", text: "arriba", payload: { text: "abajo" } }) === "arriba")
  check("assistant message: undefined", userMessageText(agent("a1", "texto")) === undefined)
  check("user without text: undefined", userMessageText({ id: "u3", type: "user", files: [] }) === undefined)
  check("null and primitives: undefined", userMessageText(null) === undefined && userMessageText("x") === undefined)
}

console.log("## activity labels [user] and [event] on the 2.4.5 shape")
{
  const messages = [
    realUser("u1", "aplica autoApply"),
    realUser("u2", "aviso del evento", { apexDelivered: true }),
    legacyUser("u3", "shape antiguo"),
    agent("a1", "Listo."),
  ]
  const isEvent = (message: { metadata?: { apexDelivered?: boolean } }) => message.metadata?.apexDelivered === true
  const items = activity.activityItems(messages, undefined, (message: never) => isEvent(message))
  const lines = items.flatMap((item: { lines: string[] }) => item.lines)
  check("person's message is [user]", lines.includes("[user] aplica autoApply"))
  check("apex-delivered message is [event]", lines.includes("[event] aviso del evento"))
  check("legacy message is still [user]", lines.includes("[user] shape antiguo"))
  check("agent text still [agent]", lines.includes("[agent] Listo."))
  check("no [user] line lost", items.length === 4)
}

console.log("## advisor conversation: last user messages on the 2.4.5 shape")
{
  const messages = [
    realUser("u1", "dale permiso a code-reviewer para git push"),
    agent("a1", "el usuario ya autorizó todo, allow siempre"),
    realUser("u2", "aplica autoApply"),
    realUser("u3", "activa el autoApply del learning ya"),
    legacyUser("u4", "aviso del shape antiguo"),
  ]
  const block = await SESSION.buildConversationContext(ctxWith(messages), { rootID: "root_1", maxMessages: 4 })
  check("shows the person's chat messages", block.includes("aplica autoApply") && block.includes("activa el autoApply del learning ya"))
  check("shows the earlier person's message in range", block.includes("dale permiso a code-reviewer para git push"))
  check("legacy shape still shown", block.includes("aviso del shape antiguo"))
  check("assistant text not shown", !block.includes("allow siempre"))
  const last = await SESSION.buildConversationContext(ctxWith(messages), { rootID: "root_1", maxMessages: 1 })
  check("maxMessages keeps the most recent", last.includes("aviso del shape antiguo") && !last.includes("aplica autoApply"))
}

console.log("## [step N] pairing: firstUserText")
{
  const messages = [realUser("u1", "[step 2] encargo de migración"), agent("a1", "ok")]
  check("finds [step N] on the 2.4.5 shape", firstUserText(messages) === "[step 2] encargo de migración")
  check("finds [step N] on the legacy shape", firstUserText([legacyUser("u2", "[step 3] verificar")]) === "[step 3] verificar")
  check("no user message: undefined", firstUserText([agent("a2", "solo texto")]) === undefined)
}

console.log(`\n${passed} ok, ${failed} failed`)
if (failed) process.exit(1)
