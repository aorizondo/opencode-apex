/**
 * Mid-turn prompts for the advisor (core/queued-prompts.ts): a queued prompt shows as "(queued)" before the
 * step boundary, is not duplicated once it is in session.context, ignores apex-origin and automation prompts,
 * stays bounded and expires, and never shows a secret value.
 * Run: bun test/queued-prompts.test.ts
 */

import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const SESSION = await import(`${APEX}/core/advisor-session.ts`)
const QUEUED = await import(`${APEX}/core/queued-prompts.ts`)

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

/** A plugin context whose session.context returns `messages` (the step boundary has not passed for queued ones). */
function ctxWith(messages: unknown[]) {
  return { session: { context: () => Effect.succeed(messages) } } as never
}

const block = (messages: unknown[], rootID: string, maxMessages = 4) =>
  SESSION.buildConversationContext(ctxWith(messages), { rootID, maxMessages })

const prompt = (sessionID: string, messageID: string | undefined, text: string, metadata?: Record<string, unknown>) => ({
  sessionID,
  messageID,
  prompt: { text },
  metadata,
})

QUEUED.resetQueuedPrompts(4)

console.log("\n## a queued prompt is visible to the advisor before the step boundary")
{
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q1", "cambia el plan a dos pasos"))
  const out = await block([{ id: "msg_old", type: "user", text: "hola" }], "ses_root")
  check("the queued prompt is the newest line, marked (queued)", out.endsWith("[2] [unmarked] cambia el plan a dos pasos (queued)"), out)
  check("the context line stays first", out.includes("[1] [unmarked] hola\n") && !out.includes("hola (queued)"), out)
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## not duplicated once it appears in session.context")
{
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q2", "usa el modelo rápido"))
  const admitted = [
    { id: "msg_old", type: "user", text: "hola" },
    { id: "msg_q2", type: "user", text: "usa el modelo rápido" },
  ]
  const once = await block(admitted, "ses_root")
  check("shown once as a context line", once.split("usa el modelo rápido").length === 2 && !once.includes("(queued)"), once)
  const later = await block([], "ses_root")
  check("the buffer dropped it: a later call with no context does not repeat it", later === "", later)
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## without message IDs the text matches")
{
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q3", "revisa el lint"))
  const noIDs = [{ type: "user", text: "revisa el lint" }]
  const out = await block(noIDs, "ses_root")
  check("text match removes the queued entry", !out.includes("(queued)") && out.includes("revisa el lint"), out)
  check("the entry is gone afterwards", (await block([], "ses_root")) === "")
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## either the message ID or the text removes the entry")
{
  // The context carries IDs, but the admitted message has another ID: the text still matches.
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q8", "añade un test"))
  const byText = await block([{ id: "msg_other", type: "user", text: "añade un test" }], "ses_root")
  check("same text under another ID: shown once, not queued", byText.split("añade un test").length === 2 && !byText.includes("(queued)"), byText)
  check("the entry is gone afterwards (text)", (await block([], "ses_root")) === "")
  QUEUED.resetQueuedPrompts(4)

  // The ID matches although the admitted text differs (the host rewrote it): the ID still removes it.
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q9", "añade un test"))
  const byID = await block([{ id: "msg_q9", type: "user", text: "añade un test (editado)" }], "ses_root")
  check("same ID with other text: not shown as queued", !byID.includes("(queued)"), byID)
  check("the entry is gone afterwards (ID)", (await block([], "ses_root")) === "")
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## a messageID already buffered is skipped")
{
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_d1", "primera vez"))
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_d1", "primera vez"))
  const out = await block([], "ses_root")
  check("a repeated hook for one message shows one queued line", out.split("primera vez").length === 2, out)
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## synthetic and automation prompts are ignored")
{
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q4", "nota de apex", { apexDelivered: "note" }))
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q5", "respuesta de sayHidden", { apexHidden: true }))
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_aut_9", "tarea programada"))
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q6", "lanzada por una automatización", { automation: { id: "a1" } }))
  QUEUED.noteQueuedPrompt(prompt("ses_root", "msg_q7", "   "))
  check("apex-origin, automation and empty prompts never reach the block", (await block([], "ses_root")) === "")
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## the buffer stays bounded")
{
  QUEUED.resetQueuedPrompts(2)
  for (let i = 1; i <= 5; i++) QUEUED.noteQueuedPrompt(prompt("ses_b", `msg_b${i}`, `mensaje ${i}`))
  const out = await block([], "ses_b", 10)
  check("only the newest 2 are kept (limit from advisor.conversationMessages)", out.includes("mensaje 4") && out.includes("mensaje 5") && !out.includes("mensaje 3"), out)
  check("the shown block carries the (queued) marker on each line", out.split("(queued)").length === 3, out)
  check("max argument caps the shown queued lines", (await block([], "ses_b", 1)).includes("mensaje 5") && !(await block([], "ses_b", 1)).includes("mensaje 4"))
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## stale entries expire")
{
  QUEUED.noteQueuedPrompt(prompt("ses_t", "msg_t1", "de hace una hora"), 1)
  check("an entry older than the TTL is not shown", (await block([], "ses_t")) === "")
  QUEUED.resetQueuedPrompts(4)
}

console.log("\n## a secret value never reaches the advisor's block")
{
  QUEUED.noteQueuedPrompt(prompt("ses_s", "msg_s1", "usa token=[secret:abc123] para la API"))
  const out = await SESSION.buildConversationContext(ctxWith([]), { rootID: "ses_s", maxMessages: 4 })
  check("the value abc123 is not in the block", !out.includes("abc123"), out)
  check("the reference is kept", out.includes("token=[secret:token]"), out)
  QUEUED.resetQueuedPrompts(4)

  // A malformed marker drops the prompt: nothing is buffered, so no value can leak through it.
  QUEUED.noteQueuedPrompt(prompt("ses_s", "msg_s2", "token=[secret:abc123 sin cerrar"))
  const malformed = await block([], "ses_s")
  check("a malformed marker is dropped, the value is not shown", malformed === "" && !malformed.includes("abc123"), malformed)
  QUEUED.resetQueuedPrompts(4)
}

console.log(`\n${passed} ok, ${failed} failed`)
if (failed) process.exit(1)
