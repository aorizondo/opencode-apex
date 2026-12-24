/**
 * The window's call model (gui/call-model.ts, gui/call-text.ts): reading the plugin's replies, texts in both languages,
 * and that its clock and codes agree with core. Pure: no host.
 * Run: bun test/wb-voice-call-gui.test.ts
 */
import { clock, endedUnlessActive, errorLine, inCall, phaseWord, sameSnapshot, snapshotOf, statusOf } from "../gui/call-model"
import { callWord, CODE_WORD, type CallWord } from "../gui/call-text"
import { clock as coreClock } from "../core/voice/call"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

const snap = { phase: "listening", muted: false, elapsedMs: 1, heard: "a", said: "b", model: "M" }
check("a snapshot is read from the reply", snapshotOf({ snapshot: snap, active: true })?.phase === "listening")
check("a call that is no longer active has ended, whatever its last phase", endedUnlessActive({ active: false }, snapshotOf({ snapshot: snap }))?.phase === "ended" && endedUnlessActive({ active: true }, snapshotOf({ snapshot: snap }))?.phase === "listening" && endedUnlessActive({ active: false }, null) === null)
check("junk is not a snapshot", snapshotOf(null) === null && snapshotOf({ snapshot: { phase: "weird" } }) === null && snapshotOf({ snapshot: null }) === null)
check("status is read", statusOf({ enabled: true, available: true, name: "N", protocol: "openai-realtime" })?.name === "N" && statusOf({}) === null)
check("clock agrees with core", [0, 999, 1000, 61_000, 3_599_000, 3_600_000, 7_325_000].every((ms) => clock(ms) === coreClock(ms)))
check("every phase has a word in both languages", ["connecting", "listening", "hearing", "thinking", "speaking", "ended"].every((p) => callWord("es", phaseWord(p as never)) !== callWord("en", phaseWord(p as never))))
check("es and en texts all exist and differ", (Object.keys(CODE_WORD) as string[]).every((c) => callWord("es", CODE_WORD[c] as CallWord) !== "" && callWord("es", CODE_WORD[c] as CallWord) !== callWord("en", CODE_WORD[c] as CallWord)))
check("anything but es reads English", callWord("fr", "hangUp") === "Hang up" && callWord("es-ES", "hangUp") === "Colgar")
check("known error codes use the interface language", errorLine("busy", "x", (w) => callWord("es", w)).includes("servidor de voz") && errorLine("busy", "x", (w) => callWord("en", w)).includes("voice server"))
check("an unknown code shows the server's short text, bounded", errorLine("zzz", "boom", (w) => callWord("en", w)) === "boom" && errorLine(undefined, "x".repeat(500), (w) => callWord("en", w)).length === 200)
check("no text at all reads as a failed start", errorLine(undefined, "", (w) => callWord("en", w)) === "The call could not start.")
const a = snapshotOf({ snapshot: snap })!
check("same snapshot ignores the clock only", sameSnapshot(a, { ...a, elapsedMs: 9 }) && !sameSnapshot(a, { ...a, said: "c" }) && !sameSnapshot(a, { ...a, muted: true }) && !sameSnapshot(a, null))
check("in call until ended", inCall(a) && !inCall({ ...a, phase: "ended" }) && !inCall(null))
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
