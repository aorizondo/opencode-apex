/**
 * Prompt changes of 2.4.8 for explore and researcher (no switch).
 * Run: bun test/swarm-prompts.test.ts
 */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const PROMPTS = await import(`${APEX}/swarm-prompts.ts`)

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

console.log("\n## Prompts (always, no switch)")
{
  const { RESEARCHER_PROMPT, ORCHESTRATOR_PROMPT, EXPLORE_PROMPT } = PROMPTS
  check("researcher checks how the project uses the library first", /how the project uses the library/.test(RESEARCHER_PROMPT) && RESEARCHER_PROMPT.indexOf("how the project uses") < RESEARCHER_PROMPT.indexOf("Before the web"))
  check("build sends a mixed question to researcher alone", /mixing local code and external docs/.test(ORCHESTRATOR_PROMPT) && /alone/.test(ORCHESTRATOR_PROMPT))
  check("build continues the open researcher session with explore's paths", /continuing the session already open on that topic and passing the paths `explore` found/.test(ORCHESTRATOR_PROMPT))
  check("explore's prompt is unchanged in meaning (still no web, NEEDS research)", /NEEDS block, kind research/.test(EXPLORE_PROMPT))
  check("the prompts stay short (orchestrator under 12k chars)", ORCHESTRATOR_PROMPT.length < 12_000, ORCHESTRATOR_PROMPT.length)
}


console.log(`\n${passed} ok, ${failed} fallos`)
if (failed) process.exit(1)
