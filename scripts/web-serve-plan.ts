/**
 * `--plan` of web-serve.ts: a demo plan for the session the script prints, written through the plan store (core/plan-store.ts)
 * into the isolated state folder, so the plan panel draws every state. Invented titles and data only.
 */
import { join } from "node:path"
import { commitPlan, writePlanDetail } from "../core/plan-store.js"
import { createPlan, checkTree, type PlanState, type PlanStep } from "../core/plan-tree.js"
import { registryDirectory } from "../core/registry.js"

const MIN = 60_000

const GOAL = [
  "Redesign the plan panel so every state of a plan reads at a glance in the Desktop window.",
  "Change only the view and the panel: the plan store, the plan tools and the step statuses keep their meaning.",
  "No commit and no push until the panel has been looked at in a real window.",
].join("\n")

const DETAIL = [
  "# Plan panel redesign",
  "",
  "## Notes",
  "",
  "- The status strip counts the six states of a step.",
  "- Durations come from `startedAt` and `finishedAt`; a blocked wait is not counted.",
  "- Dependency chips link steps through `dependsOn`.",
  "",
  "## Check",
  "",
  "```sh",
  "bun test/plan-panel-model.test.ts",
  "```",
  "",
].join("\n")

/**
 * Writes the demo plan for `rootID` (the session) under `stateRoot` (the isolated XDG state folder, with `opencode` inside)
 * and its detail file under `directory` (the project). Returns the number of steps.
 */
export function seedDemoPlan(args: { rootID: string; directory: string; stateRoot: string }): number {
  const { rootID, directory, stateRoot } = args
  const now = Date.now()
  const ago = (minutes: number): number => now - minutes * MIN
  // A finished step: started `minutes` ago and took `took` ms.
  const finished = (minutes: number, took: number, extra: Partial<PlanStep> = {}): Partial<PlanStep> => ({
    status: "delivered",
    startedAt: ago(minutes),
    finishedAt: ago(minutes) + took,
    ...extra,
  })
  const verified = (note: string, child: string): Partial<PlanStep> => ({ childSessionID: child, verifiedNote: note })

  // Positions (1..n) are the step IDs: parent and dependsOn refer to them.
  const steps: { title: string; specialist: string; parent?: number; dependsOn?: number[]; state: Partial<PlanStep> }[] = [
    { title: "Read the panel and its model", specialist: "explore", state: finished(130, 40_000, verified("grep finds every PlanViewStep field: 14 of 14", "ses_demo_read")) },
    { title: "Map the plan.view fields in rpc-ui.ts", specialist: "explore", state: finished(120, 190_000, verified("rpc-ui.ts lists every field the panel reads", "ses_demo_map")) },
    {
      title: "Clamp the goal to three lines",
      specialist: "fixer",
      state: finished(95, 12 * MIN, { ...verified("done-when: model test passes", "ses_demo_clamp"), check: "bun test/plan-panel-model.test.ts", checkBy: { sessionID: rootID, agent: "build" }, checked: { state: "pass", at: ago(83) } }),
    },
    {
      title: "Draw the status strip counts",
      specialist: "fixer",
      state: finished(80, 25 * MIN, { ...verified("strip counts reviewed by eye", "ses_demo_strip"), check: "bun test/plan-status.test.ts", checkBy: { sessionID: rootID, agent: "build" }, checked: { state: "fail", at: ago(55), exit: 1, tail: "1 failing: blocked counted as failed", fails: 1 } }),
    },
    { title: "Add the duration bar to each row", specialist: "fixer", state: finished(60, 6 * MIN) },
    { title: "Retire the old card layout", specialist: "build", state: { status: "skipped", finishedAt: ago(50), note: "replaced by step 9" } },
    { title: "Unfold the row with times and dependency chips", specialist: "fixer", state: finished(40, 9 * MIN, verified("chips link to the right rows", "ses_demo_chips")) },
    { title: "Review the panel for accessibility", specialist: "oracle", state: finished(30, 18 * MIN, verified("contrast checked on both themes", "ses_demo_review")) },
    { title: "Wire the detail card to the plan's Markdown file", specialist: "fixer", state: { status: "in-progress", startedAt: ago(4), childSessionID: "ses_demo_detail" } },
    { title: "Cap the detail file at 200 KB in the card", specialist: "fixer", parent: 9, state: { status: "pending" } },
    { title: "Show the detail file's update time", specialist: "fixer", parent: 9, dependsOn: [10], state: { status: "pending" } },
    {
      title: "Choose the wording of the empty state",
      specialist: "build",
      state: { status: "blocked", startedAt: ago(15), blockedAt: ago(2), question: 'Keep "No plan in this task" or show the last closed plan here?', note: "user" },
    },
    { title: "Commit the panel rewrite", specialist: "git-ops", state: { status: "failed", startedAt: ago(20), finishedAt: ago(10), note: "pre-commit: lint failed in plan-panel-model.ts" } },
    { title: "Add the Background card for live processes", specialist: "fixer", dependsOn: [12], state: { status: "pending" } },
    { title: "Check the unfolded row in OpenCode Web", specialist: "observer", dependsOn: [14], state: { status: "pending" } },
    { title: "Write the release note for the panel", specialist: "build", dependsOn: [15, 13], state: { status: "pending" } },
  ]

  const plan: PlanState = createPlan({
    goal: GOAL,
    steps: steps.map(({ title, specialist, parent, dependsOn }) => ({ title, specialist, parent, dependsOn })),
  }, now)
  plan.steps = plan.steps.map((step, index) => ({ ...step, ...steps[index]!.state, updatedAt: now }))
  const problem = checkTree(plan.steps)
  if (problem) throw new Error(`demo plan is not a valid tree: ${problem}`)

  const detailPath = writePlanDetail(directory, rootID, DETAIL)
  commitPlan(rootID, () => ({ ...plan, detailPath }), registryDirectory(join(stateRoot, "opencode")))
  return plan.steps.length
}
