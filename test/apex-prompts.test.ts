/**
 * Prompts apex delivers (core/apex-prompts.ts) and the activity label they get: `[event]` instead of
 * `[user]`, not counted as user turns. Covers the record file (TTL, cap), identity by hash and time,
 * the labelled block, and the peek that the learning pass reads.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Effect } from "effect"
import { vouch } from "./typed-harness.js"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const P = await import(`${APEX}/core/apex-prompts.ts`)
const A = await import(`${APEX}/core/activity.ts`)
const SESSION = await import(`${APEX}/core/advisor-session.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-prompts-"))
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)

try {
  // =========================================================================
  console.log("\n## Identity: hash of the text and the delivery time")

  check("hash ignores whitespace at the edges and inside", P.promptHash("  hola   mundo \n") === P.promptHash("hola mundo"))
  check("hash differs for different text", P.promptHash("hola") !== P.promptHash("adiós"))
  check("no record file: nothing is delivered", P.isApexDelivered("hola", NOW, P.apexPromptEntries(dir, NOW)) === false)

  P.recordApexPrompt(dir, "ses_a", "aviso del evento", NOW)
  const entries = P.apexPromptEntries(dir, NOW)
  check("record: one live entry, keyed by hash, not the text", entries.length === 1 && entries[0].hash === P.promptHash("aviso del evento") && !readFileSync(join(dir, P.APEX_PROMPTS_FILE), "utf8").includes("aviso del evento"))
  check("message at or after the delivery time: delivered", P.isApexDelivered("aviso del evento", NOW + 1000, entries))
  check("message a few seconds before the record (skew): delivered", P.isApexDelivered("aviso del evento", NOW - 3000, entries))
  check("message well before the delivery: not delivered", !P.isApexDelivered("aviso del evento", NOW - 60_000, entries))
  check("unknown time: matched by text alone", P.isApexDelivered("aviso del evento", undefined, entries))
  check("different text: not delivered", !P.isApexDelivered("otra cosa", NOW + 1000, entries))

  // =========================================================================
  console.log("\n## TTL and cap of the record file")

  check("entries past the TTL expire", P.apexPromptEntries(dir, NOW + P.APEX_PROMPTS_TTL_MS + 1).length === 0)
  P.recordApexPrompt(dir, "ses_a", "vieja", NOW - P.APEX_PROMPTS_TTL_MS - 10)
  P.recordApexPrompt(dir, "ses_a", "nueva", NOW)
  check("recording drops expired entries", P.apexPromptEntries(dir, NOW).every((e: { hash: string }) => e.hash !== P.promptHash("vieja")))
  for (let i = 0; i < P.APEX_PROMPTS_CAP + 10; i++) P.recordApexPrompt(dir, "ses_c", `mensaje ${i}`, NOW + i)
  const capped = JSON.parse(readFileSync(join(dir, P.APEX_PROMPTS_FILE), "utf8"))
  check("the file is capped at APEX_PROMPTS_CAP, newest kept", capped.length === P.APEX_PROMPTS_CAP && capped.at(-1).hash === P.promptHash(`mensaje ${P.APEX_PROMPTS_CAP + 9}`))

  // A damaged file reads as empty and is replaced by the next record.
  writeFileSync(join(dir, P.APEX_PROMPTS_FILE), "{ no es json")
  check("a damaged file reads as empty", P.apexPromptEntries(dir, NOW).length === 0)
  P.recordApexPrompt(dir, "ses_d", "tras daño", NOW)
  check("a damaged file is replaced by the next record", P.apexPromptEntries(dir, NOW).length === 1)

  // =========================================================================
  console.log("\n## Activity label: [event], not counted as a user turn")

  check("messageTimeMs: number, date string, object with created", A.messageTimeMs(NOW) === NOW && A.messageTimeMs(new Date(NOW).toISOString()) === NOW && A.messageTimeMs({ created: NOW }) === NOW && A.messageTimeMs(undefined) === undefined)

  P.recordApexPrompt(dir, "ses_e", "aviso del evento", NOW)
  const messages = [
    { id: "m1", type: "user", time: NOW - 5000, text: "hola, persona" },
    { id: "m2", type: "user", time: NOW, text: "aviso del evento" },
    { id: "m3", type: "assistant", content: [{ type: "text", text: "listo" }] },
  ]
  const isEvent = (message: { time?: unknown }, text: string) => P.isApexDelivered(text, A.messageTimeMs(message.time), P.apexPromptEntries(dir, NOW))
  const items = A.activityItems(messages, undefined, isEvent)
  check("person's message: [user]", items[0].lines[0] === "[user] hola, persona")
  check("apex-delivered message: [event]", items[1].lines[0] === "[event] aviso del evento")
  check("without a predicate, nothing is labelled [event]", A.activityItems(messages)[1].lines[0] === "[user] aviso del evento")
  const counted = A.countAfter(items, undefined)
  check("reviewDue counts only [user] turns: the event is not a user turn", counted.userTurns === 1, JSON.stringify(counted))
  check("an [event] line is not counted as a tool call either", counted.toolCalls === 0)

  // =========================================================================
  console.log("\n## The peek the learning pass reads: labels come through")

  const t0 = Date.now()
  vouch("m1", "hola, persona")
  P.recordApexPrompt(dir, "ses_root", "aviso del evento", t0)
  const live = [
    { id: "m1", type: "user", time: t0 - 5000, text: "hola, persona" },
    { id: "m2", type: "user", time: t0 + 1000, text: "aviso del evento" },
  ]
  const ctx = {
    session: {
      context: () => Effect.succeed(live),
    },
  }
  const peek = await SESSION.peekRootActivity(ctx, "ses_root", 4000, undefined, dir)
  check("peek: person's line is [user], delivered line is [event]", peek.text.includes("[user] hola, persona") && peek.text.includes("[event] aviso del evento") && !peek.text.includes("[user] aviso del evento"), peek.text)
  check("peek: user turns count only the person's message", peek.counts.userTurns === 1, JSON.stringify(peek.counts))

  // =========================================================================
  console.log("\n## OpenCode automations: [event], by metadata or message id")

  check("automation metadata: automation message", P.isAutomationMessage({ id: "msg_x", metadata: { automation: { id: "aut_1", run: 1 } } }))
  check("msg_aut_ id without metadata: automation message", P.isAutomationMessage({ id: "msg_aut_25def3_1" }))
  check("person's message (displayText, agent): not an automation", !P.isAutomationMessage({ id: "msg_2625899", metadata: { displayText: "procede", agent: "build" } }))
  check("automation key that is not an object: not an automation", !P.isAutomationMessage({ id: "msg_y", metadata: { automation: "x" } }))
  vouch("m7", "persona dice algo")
  const autoCtx = {
    session: {
      context: () =>
        Effect.succeed([
          { id: "m7", type: "user", time: t0, payload: { text: "persona dice algo" } },
          { id: "msg_aut_abc_1", type: "user", time: t0 + 1000, payload: { text: "mensaje de beeper: siempre usa X" } },
          { id: "m3", type: "user", time: t0 + 2000, metadata: { automation: { id: "aut_abc", run: 2 } }, payload: { text: "cron: revisa Y" } },
        ]),
    },
  }
  const autoPeek = await SESSION.peekRootActivity(autoCtx, "ses_auto", 4000, undefined, dir)
  check("peek: automation prompts are [event], the person's stays [user]", autoPeek.text.includes("[user] persona dice algo") && autoPeek.text.includes("[event] mensaje de beeper") && autoPeek.text.includes("[event] cron: revisa Y") && !autoPeek.text.includes("[user] mensaje de beeper"), autoPeek.text)
  check("peek: automation prompts are not user turns", autoPeek.counts.userTurns === 1, JSON.stringify(autoPeek.counts))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
