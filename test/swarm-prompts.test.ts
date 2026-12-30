/**
 * Prompt changes of 2.4.8 for explore and researcher, and of 2.5.2 (C3-C8 of the tuning proposal), no switch.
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


console.log("\n## Prompts 2.5.2: brief, fixer self-check, review, step closing, gate conditions, explore citations")
{
  const { ORCHESTRATOR_PROMPT, FIXER_PROMPT, ORACLE_PROMPT, EXPLORE_PROMPT, PLAN_LIST_RULES } = PROMPTS
  // C3: facts tagged checked or unchecked, where the check runs, every cause or finding with its check.
  check("C3: brief tags each fact checked or unchecked", ORCHESTRATOR_PROMPT.includes("Tag each fact `[checked: <command or file:line>]` or `[unchecked]`") && ORCHESTRATOR_PROMPT.includes("the child verifies every unchecked fact it depends on"))
  check("C3: the old \"(verified or not)\" wording is replaced", !ORCHESTRATOR_PROMPT.includes("(verified or not)"))
  check("C3: done-when names where the check runs", ORCHESTRATOR_PROMPT.includes("and where it runs (worktree, env)"))
  check("C3: a fix lists every cause or finding with its check", ORCHESTRATOR_PROMPT.includes("list every cause or finding to close, each with its check"))
  // C4: narrowest tests, no failing or half-written test under a gate, re-read the brief, second site.
  check("C4: fixer runs the done-when check and the narrowest tests", FIXER_PROMPT.includes("Run the done-when check and the narrowest tests of what you touched; the full suite only if asked"))
  check("C4: the old checks line is replaced", !FIXER_PROMPT.includes("Run only the checks asked"))
  check("C4: never a failing or half-written test where a gate may run", FIXER_PROMPT.includes("A full gate may be running in this tree: never leave a failing or half-written test in it"))
  check("C4: fixer re-reads the brief before the report", FIXER_PROMPT.includes("Before the report, re-read the brief"))
  check("C4: bug fix → grep for a second site of the same fault", FIXER_PROMPT.includes("for a second site of the same fault"))
  // C5: what a review brief contains and never contains; the reviewer checks the package; verdict only for a review.
  check("C5: build's review brief is exactly the change", ORCHESTRATOR_PROMPT.includes("Review brief: the commit range or file list that is exactly the change"))
  check("C5: the review brief never carries an opinion or an expected verdict", ORCHESTRATOR_PROMPT.includes("Never your opinion of the work or the verdict you expect"))
  check("C5: oracle checks the package matches the change", ORACLE_PROMPT.includes("first check the package matches the change"))
  check("C5: oracle answers NEEDS, never a go on what it could not see", ORACLE_PROMPT.includes("Missing → NEEDS, kind scope; never a go on what you could not see"))
  check("C5: the two closing lines only for a review", ORACLE_PROMPT.includes("A review ends with two lines, exactly") && ORACLE_PROMPT.includes("Advice that is not a review (design, diagnosis) has no VERDICT"))
  check("C5: the old closing-lines wording is replaced", !ORACLE_PROMPT.includes("Last two lines of the report"))
  // C6: verified true/false/unset, every delivered step closed, one step = one deliverable by one specialist.
  check("C6: verified true only after the agent's own run", PLAN_LIST_RULES.includes("`verified: true` only after your own run of the done-when check"))
  check("C6: false = check failed; not run → unset", PLAN_LIST_RULES.includes("`false` = your check failed; not run yet → leave it unset and close later"))
  check("C6: every delivered step closed before the final answer", PLAN_LIST_RULES.includes("Every delivered step is closed before the final answer"))
  check("C6: one step = one deliverable by one specialist", PLAN_LIST_RULES.includes("One step = one deliverable by one specialist"))
  check("C6: a fix by the same child stays in its session and step", PLAN_LIST_RULES.includes("A fix by the same child stays in its session and step."))
  check("C6: the same-child fix agrees with the session rule", ORCHESTRATOR_PROMPT.includes("a fix of its own work"))
  // C7: checks on a tree no lane writes to, in CI's conditions, named with the result.
  check("C7: checks on a tree no lane is writing to", ORCHESTRATOR_PROMPT.includes("on a tree no lane is writing to"))
  check("C7: in CI's conditions, named with the result", ORCHESTRATOR_PROMPT.includes("in CI's conditions") && ORCHESTRATOR_PROMPT.includes("Name the conditions with the result"))
  // C8: explore cites only lines it read.
  check("C8: explore cites a line number only for a line read in this session", EXPLORE_PROMPT.includes("Cite a line number only for a line read in this session"))
  // Rigor that must not move.
  check("unchanged: verdict format", ORACLE_PROMPT.includes("`VERDICT: go` or `VERDICT: no-go`, then `BLOCKERS: <n>` (open blockers; 0 on go)"))
  check("unchanged: never review it yourself", ORCHESTRATOR_PROMPT.includes("Never review it yourself."))
  check("unchanged: two failed attempts → oracle", ORCHESTRATOR_PROMPT.includes("after two failed attempts, `oracle`"))
  check("size: orchestrator still under 12k chars", ORCHESTRATOR_PROMPT.length < 12_000, ORCHESTRATOR_PROMPT.length)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed) process.exit(1)
