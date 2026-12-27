/**
 * The rules of the spoken yes, of reading a permission and of `voice.call.crossServer` are the same whatever the call is about (2.4.42): the
 * suites that hold them run in scope global by themselves; here each one runs again with a butler of scope session.
 * Run: bun test/call-scopes-rules.test.ts
 */
const SUITES = ["wb-voice-answer", "wb-voice-consent", "call-yes-helper", "call-federation", "call-review-server"]
let failed = 0
await Promise.all(
  SUITES.map(async (name) => {
    const run = Bun.spawn([process.execPath, new URL(`${name}.test.ts`, import.meta.url).pathname], { env: { ...process.env, APEX_TEST_CALL_SCOPE: "session" }, stdout: "pipe", stderr: "pipe" })
    const out = await new Response(run.stdout).text()
    const code = await run.exited
    if (code !== 0) failed++
    console.log(`  ${code === 0 ? "✓" : "✗"} ${name}, scope session: ${out.trim().split("\n").at(-1)}`)
    if (code !== 0) console.log(out.split("\n").filter((l) => l.includes("✗")).join("\n"))
  }),
)
console.log(`\n${SUITES.length - failed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
