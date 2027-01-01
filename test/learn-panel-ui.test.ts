/**
 * Learn proposals in the Desktop window (2.5.4), pure parts: the learn section of the Proposals tab
 * (gui/wb-learn-model.ts: parsing, loading, error, empty and items, the card lines) and the OS notice
 * (gui/learn-notify-model.ts: parsing of `learn.pending`, the 30-minute throttle that adds counts up, the words).
 * No RPC, no UI. Run: bun test/learn-panel-ui.test.ts
 */
import { describeLearn, learnReplyText, learnSection, learnStateOf, toLearnItem } from "../gui/wb-learn-model.js"
import { createThrottle, learnPendingOf, NOTICE_GAP_MS, noticeText } from "../gui/learn-notify-model.js"
import { pinLocale } from "../gui/i18n.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

pinLocale(undefined)
const NOW = Date.UTC(2026, 11, 20, 12)
const raw = (over: Record<string, unknown> = {}) => ({
  id: "prop_1",
  type: "lesson",
  title: "Check the gateway first",
  body: "Line one\n\nLine two",
  evidence: "«quote»",
  confidence: "high",
  flags: [],
  action: "create",
  target: "log",
  createdAt: NOW - 86_400_000,
  sightings: { count: 3, sessions: 2, first: NOW - 86_400_000, last: NOW },
  ...over,
})

console.log("\n## The learn section of the Proposals tab")
{
  check("toLearnItem drops what is not a learn proposal", toLearnItem(null) === undefined && toLearnItem({ id: "x", type: "route", title: "t" }) === undefined)
  const item = toLearnItem(raw())
  check("toLearnItem keeps type, title, body and sightings", item?.type === "lesson" && item.title === "Check the gateway first" && item.sightings.count === 3 && item.sightings.sessions === 2, item)

  const loading = learnSection("en", { loaded: false, items: [] })
  check("not read yet: a loading line", loading.status === "loading" && loading.text.includes("Loading"), loading)

  const failedRead = learnStateOf({ error: "workbench is off", code: "disabled" }, "no answer")
  const error = learnSection("en", failedRead)
  check("a failed read is an error line with its words, never an empty list", error.status === "error" && error.text.includes("workbench is off"), error)
  const silent = learnSection("en", learnStateOf(undefined, "apex did not answer"))
  check("no answer at all is an error too", silent.status === "error" && silent.text.includes("apex did not answer"), silent)

  const none = learnSection("es", learnStateOf({ items: [], total: 0 }, "x"))
  check("an empty list says so (Spanish)", none.status === "empty" && none.text === "No hay propuestas de aprendizaje esperándote.", none)

  const state = learnStateOf({ items: [raw({ id: "prop_s", type: "skill", title: "A skill" }), raw(), { junk: true }], total: 3 }, "x")
  check("items keep the server's ranked order; junk is dropped", state.items.map((i) => i.id).join(",") === "prop_s,prop_1", state.items)
  const count = learnSection("en", state)
  check("the count line", count.status === "items" && count.text.startsWith("2 learn proposals wait for you"), count)

  const closed = describeLearn("en", state.items[1]!, false)
  check("a card: type, title and sightings (count, sessions, dates)", closed.type === "Lesson" && closed.title === "Check the gateway first" && closed.seen.startsWith("Seen 3 times in 2 sessions,") && closed.seen.includes(" – "), closed)
  check("the body is hidden until expanded", closed.body === undefined && closed.evidence === undefined)
  const open = describeLearn("en", state.items[1]!, true)
  check("expanded: the body lines and the evidence", JSON.stringify(open.body?.lines) === JSON.stringify(["Line one", "Line two"]) && open.evidence === "Evidence: «quote»", open)
  const once = describeLearn("es", toLearnItem(raw({ type: "skill.suggest", sightings: { count: 1, sessions: 1, first: NOW, last: NOW } }))!, false)
  check("seen once, in Spanish, with the type's name", once.type === "Sugerencia de skill" && once.seen.startsWith("Vista una vez,"), once)
  const flagged = describeLearn("en", toLearnItem(raw({ flags: ["directive"] }))!, false)
  check("scanner flags are shown", flagged.flags === "Flagged by the scanner: directive", flagged)

  const waits = describeLearn("en", toLearnItem(raw({ why: "only on a tool line" }))!, false)
  check("why it was not written alone is shown, and only when there is a reason", waits.why === "Why it waits for you: only on a tool line" && flagged.why === undefined, waits)

  check("a decide reply: the controller's words", learnReplyText("en", { status: "rejected", text: "[apex · learn]\nrejected: X" }) === "[apex · learn]\nrejected: X")
  check("a decide reply: the error's words", learnReplyText("en", { error: "id must be a learn proposal id", code: "bad-input" }) === "id must be a learn proposal id")
  check("a decide reply: learning off, in the window's language", learnReplyText("es", { error: "learning is off", code: "learn-off" }).startsWith("El aprendizaje está apagado"))
  check("a decide reply: no answer", learnReplyText("es", undefined) === "apex no respondió. Inténtalo de nuevo.")
}

console.log("\n## The OS notice: parsing, throttle and words")
{
  check("learn.pending is read, also wrapped in data", learnPendingOf({ data: { added: 2, skills: 1, pending: 9, id: "a" } })?.added === 2 && learnPendingOf({ added: 1, skills: 0, pending: 1, id: "b" })?.pending === 1)
  check("nothing added, or no counts: no notice", learnPendingOf({ added: 0, skills: 0, pending: 4, id: "c" }) === undefined && learnPendingOf({ title: "x" }) === undefined && learnPendingOf(null) === undefined)
  const parsed = learnPendingOf({ added: 1, skills: 0, pending: 1, id: "d", title: "secret" })
  check("only the counts are kept", JSON.stringify(parsed) === JSON.stringify({ added: 1, skills: 0, pending: 1, id: "d" }), parsed)

  const throttle = createThrottle()
  const t0 = NOW
  const first = throttle.offer({ added: 2, skills: 1, pending: 5, id: "e1" }, t0)
  check("the first announcement is told at once", JSON.stringify(first.notice) === JSON.stringify({ added: 2, skills: 1, pending: 5 }), first)
  const repeat = throttle.offer({ added: 2, skills: 1, pending: 5, id: "e1" }, t0 + 1000)
  check("the same announcement heard again is dropped", repeat.notice === undefined && repeat.due === undefined, repeat)
  const second = throttle.offer({ added: 1, skills: 0, pending: 6, id: "e2" }, t0 + 60_000)
  check("within 30 minutes: no notice, a time to look again", second.notice === undefined && second.due === t0 + NOTICE_GAP_MS, second)
  const third = throttle.offer({ added: 3, skills: 2, pending: 9, id: "e3" }, t0 + 10 * 60_000)
  check("still within the gap: nothing", third.notice === undefined)
  check("flush before the gap ends: nothing", throttle.flush(t0 + NOTICE_GAP_MS - 1) === undefined)
  const summed = throttle.flush(t0 + NOTICE_GAP_MS)
  check("after the gap: one notice with the counts added up and the latest total", JSON.stringify(summed) === JSON.stringify({ added: 4, skills: 2, pending: 9 }), summed)
  check("nothing left to flush", throttle.flush(t0 + 2 * NOTICE_GAP_MS) === undefined)
  const late = throttle.offer({ added: 1, skills: 0, pending: 10, id: "e4" }, t0 + 2 * NOTICE_GAP_MS)
  check("after another gap: told at once again", late.notice?.added === 1, late)

  // Every window shares the last notice (the host's global Store.Value in gui/wb-panel.ts).
  let stored: { at: number; ids: readonly string[] } | null = null
  const shared = { get: () => stored, set: (state: { at: number; ids: readonly string[] }) => void (stored = state) }
  const firstWindow = createThrottle(NOTICE_GAP_MS, shared)
  check("a window tells the first announcement", firstWindow.offer({ added: 2, skills: 0, pending: 2, id: "w1" }, t0).notice?.added === 2)
  const reloaded = createThrottle(NOTICE_GAP_MS, shared)
  const fresh = reloaded.offer({ added: 1, skills: 1, pending: 3, id: "w2" }, t0 + 60_000)
  check("a second listener created inside the window does not notify within the gap", fresh.notice === undefined && fresh.due === t0 + NOTICE_GAP_MS, fresh)
  const heardAgain = reloaded.offer({ added: 2, skills: 0, pending: 2, id: "w1" }, t0 + 61_000)
  check("nor tells again what another listener told", heardAgain.notice === undefined && heardAgain.due === undefined, heardAgain)
  firstWindow.offer({ added: 1, skills: 1, pending: 3, id: "w2" }, t0 + 60_500)
  const later = reloaded.flush(t0 + NOTICE_GAP_MS)
  check("after the gap it tells only what nobody told", JSON.stringify(later) === JSON.stringify({ added: 1, skills: 1, pending: 3 }), later)
  check("the first listener has nothing left: the other told it", firstWindow.flush(t0 + 3 * NOTICE_GAP_MS) === undefined)

  const en = noticeText("en", { added: 3, skills: 1, pending: 12 })
  check("English words", en.title === "3 new learn proposals (1 skill)" && en.body.startsWith("12 wait for you"), en)
  const es = noticeText("es", { added: 1, skills: 0, pending: 1 })
  check("Spanish words, no skills part", es.title === "1 propuesta de aprendizaje nueva" && es.body.startsWith("1 te espera"), es)
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)