> Internal design notes, not user documentation. Built: phases F1 to F4 ship; the status line below is out of date. For users: [SWARM.md](../SWARM.md).

# Design: swarm metrics (attempt log, statistics and playbook)

Status: **design, no code** (2026-12-09). None of this is implemented. It relies on
`docs/design/PLAN.md` (the list of steps that gives the unit of measure),
`docs/design/LEARN.md` (advisor and librarian) and `docs/design/ROADMAP.md` (common phase 0).

> Note (2.0): METRICS phases F1–F4 are implemented in 2.0; the status line above predates that.

The `file:line` references point to the current code in `/workspace/opencode-apex`.

## 1. Goal and non-goals

Goal: that `build` and `plan`, as team leads, choose **agent, model and effort** for each task
with the project's own data, and that the person sees it. A team lead knows how to estimate
complexity, who will do it well and how long it will take because they keep a record: proven
capabilities, finished tasks, estimated versus actual effort and time, and similar tasks already
done. The swarm has the same structure but not that record. It is added here.

Yes: record each attempt (a plan step delegated to a child) with its estimate and its actual
result; measure quality only with objective signals (§5); calibrate estimates per member and class
(§6); give `build` and `plan` a short recommendation with cases (§8); a panel for the person and
team-lead metrics (§9); propose level changes with their data, which the person approves (§10).

No: automatic routing without enough samples (§7); per-turn analytics; self-assessment by the
agents (Goodhart); a single figure per model without separating the class; replacing `plan`, the
advisor or the librarian (the record feeds them, it does not replace them).

## 2. The member

The member (`member`) is the combination:

```
member = role × model × variant (effort)
```

| Dimension | Origin in the code today |
|---|---|
| `role` | `ROLES`, `swarm.ts:119-127`. `PlanStep.specialist` stores it, `plan.ts:48`. |
| `model` | `candidatesFor` and `pickModel`, `swarm.ts:140-142` and `core/model-tiers.ts:75-89`. |
| `variant` | `#low/#medium/#high…` suffix of the candidate, `parseModel` in `core/model-tiers.ts:54-61`. |

**Panel segments.** `promptHash` (hash of `ROLES[i].system`, `swarm.ts:120-127`), `briefTpl` and
`catalogFP` (fingerprint of `ModelCard`, `swarm.ts:261-290`) are not part of the member: they are
views ("since prompt X"). **They only split the history when the person decides**, with
`/apex-swarm baseline <member>`, which writes a `baseline` line. Without that command, the history
stays joined.

`briefTpl` is the **ID of the brief template** (the five parts of `swarm-prompts.ts:105-111`), not a
hash of the text, because each brief is different. `briefLen` is stored separately.

**Who sets the model.** Build does not choose a model in each delegation. The tier sets the first
available candidate (`pickModel`, `core/model-tiers.ts:75-89`). Build only changes it when escalating,
with `apex_swarm_models` (`tune`, or `model:` in that action; `swarm-prompts.ts:104`; implementation in
`swarm.ts:683-694`). The level change is decided by the person (§10). The only exception is the
exploration in §7, which the plugin chooses.

**Requested versus effective.** The model can change midway through a quota failover
(`swarm.ts:501`, `core/model-tiers.ts:115-117`). The record stores `requestedModel` and
`actualModel`. The member is the **effective** one; the requested one serves to see the deviations
in the panel.

## 3. Task attempt

**Unit:** a plan step delegated to a child session. A continuation that answers a NEEDS is the same
attempt. A retry after a failure opens a new attempt; an escalation (`tune`) is recorded as a `tune`
line of the same attempt.

| Field | What it is | How it is captured |
|---|---|---|
| `attemptID` | `<rootID>:<stepID>:<n>`; `n` counts every open of the root's step, so ids stay unique across plans | plugin |
| `planGen` | plan generation: the plan's `createdAt` (2.5.2). Absent on older rows (legacy) | plugin |
| `attempt` | delegation number of the step within its plan generation (2.5.2; before, within the root) | plugin |
| `rootID`, `stepID` | plan root and step (`plan.ts:45-64`) | plugin (`beforeDelegation`, `plan.ts:1365`) |
| `goalVersion` | `PlanState.version` (`plan.ts:72`) | plugin |
| `taskClass`, `risk` | class (§4) and risk | Build, on the `[step N]` line |
| `expectedMin`, `size` | estimated minutes; `size` (S/M/L) is derived by the plugin from `expectedMin` | Build and plugin |
| `rationale` | one line, ≤ 120 characters | Build, on the `[step N]` line |
| `reviews` | `stepID` reviewed, only if the class is `review` | Build, on the `[step N]` line |
| `advice` | ID and confidence of the query (§8) | plugin |
| `role` | requested subagent on the open row (2.5.2, when the call names one); the child's own on the link row | plugin (`execute.before` of `subagent`; link at the child's start) |
| `requestedModel`, `actualModel`, `variant` | requested and effective model | requested: the call's `model` on the open row (2.5.2, when named) and the child's model on the link row; effective: child messages (§13) |
| `promptHash`, `briefTpl`, `briefLen`, `catalogFP` | panel segments (§2) | plugin and Build |
| `propensity` | probability of the assignment if it was exploration (§7) | plugin |
| `childSessionID` | linked child | plugin (`plan.ts:1446`) |
| `startedAt`, `finishedAt`, `blockedMs` | step times (`plan.ts:60-62`, `timed`, `plan.ts:108-116`). `blockedMs` is new in F1. `wallMin` on the close row is this clock | plugin |
| `memberMin` | the member's own minutes: from the link to the child's first report (2.5.2) | plugin (below) |
| `busyMin`, `idleMin` | child execution time (`session.time.busy/idle`, `@opencode/schema/dist/session.d.ts:141-148`) | plugin (`session.get`) |
| `turns` | assistant replies in the child | plugin |
| `tokens`, `costUSD` | input, output, reasoning, cache and cost | plugin (`session.step.ended`, §13) |
| `needs`, `needsKinds` | number of NEEDS in the report and their type | plugin (`parseNeeds`, `plan.ts:142-146`) |
| `corrections` | continuations on a `delivered` or `in-progress` step, each with its `phase` (2.5.2) | plugin (rule below) |
| `escalations` | `tune` of the child or change of member on the same step | plugin (`tune` line) |
| `verified`, `verifiedNote` | did the done-when pass on first delivery? and the command with its result | Build, with `apex_plan_update` |
| `closeNote` | approach and traps, ≤ 300 characters | Build, with `apex_plan_update` |
| `oracle` | `{ verdict: go \| no-go, blockers }`, from the `oracle` report, on the reviewer's attempt; every one kept (2.5.2) | plugin (requires a `VERDICT` block, below) |
| `review` | `{ verdict, blockers, by, round }` on the reviewed attempt (2.5.2) | plugin (`reviews=N` join, below) |
| `personCorrections` | times the person corrected; informative only | Build |
| `outcome` | `delivered`, `failed`, `blocked`, `skipped`, `interrupted` | plugin (`plan.ts:1449-1465`) |

**`corrections` rule.** A continuation on a `blocked` step is the answer to a NEEDS. A continuation on
`delivered` or `in-progress` is a correction (`core/plan-tracking.ts`, continuation branch). Build does not
mark anything for this. Since 2.5.2 the correction row carries `phase`: `delivered` or `running` (the step was
in progress). Older rows have none: the view derives it from row order (after the attempt's first close it is
`delivered`, before it `running`).

**`[step N]` line.** Build declares `class`, `risk`, `min`, `rationale` and, if it is `review`,
`reviews`: `[step 4] class=bounded-edit risk=low min=20 reviews=… — rationale`. The plugin reads it with
the same kind of parser as `parseStepMark` (`plan.ts:126-132`) and derives `size`. It costs about 25 to
35 tokens.

**Where it lives.** `<stateDirectory>/apex/swarm/ledger-AAAA-MM.jsonl` (`server-endpoint.ts:59-62`), one
file per month and one line per event, with a `v` field. Only the owning process writes (`owned()`,
`plan.ts:1092`), with appends under 2 KB. Retention of 12 months. Rotation is the only thing that runs
under the lock (`withFileLock`, `core/registry.ts:118`). On startup, open attempts of processes that are gone
move to `interrupted` (see Sweep below). If the classes change, the `v` field indicates which map to apply when reading old lines.

**Child → step link (2.5.2).** The link is a `link` row, so it survives restarts; only the queue of delegations
waiting for their child lives in memory (`core/metrics-attempts.ts`, `link`). OpenCode puts its own line before
the brief in a child's first text (`You are a subagent spawned by another session.`), so the `[step N]` mark is
looked for in the first 5 non-empty lines (`findStepLine`); the prefix's wording is not matched. `parseStepLine`
stays strict (first non-empty line) for Build's own brief.

- A mark that no waiting entry of the parent has: no link (not one of our delegations).
- Several entries for that step: the one whose requested role is the child's agent first, then the oldest.
- No mark: linked only when exactly one entry waits and it is younger than 60 s; otherwise no link (2.5.1 took
  the oldest entry, which paired children with the wrong delegation).
- A waiting entry leaves the queue, closed `interrupted` with `error: "no child"`, when its `subagent` (or
  `apex_agent`) call ends in error (`execute.after`, by the call id), and after 10 minutes unlinked.

**Member minutes (2.5.2).** The close row carries `memberMin`: from the link to the child's first report in the
parent's inbox; when no report came, to the end of the child's run; when neither is known (a restart), to the
close. Every close of the attempt repeats the first value. `wallMin` stays the step's clock
(`finishedAt − startedAt − blockedMs`), which includes the report wait and Build's own time on the step. Older rows
have no `memberMin`: the view derives it from `link.at` to the first close.

**Plan generation (2.5.2).** A new plan of the same root restarts its step ids (`createPlan`, `core/plan-tree.ts`),
so the open row carries `planGen` (the plan's `createdAt`). `attempt`, the `reviews=N` join and the card key use
root, generation and step. The attemptID format stays: its number counts every open of the root's step, so ids
do not collide. Rows without `planGen` are legacy.

**Sweep.** On startup an unclosed attempt of another process is closed `interrupted` when it has no child, or when
it has a child and was opened more than 24 h ago (the count runs from the open, not the link), but never while that process is alive (signal 0): it may still link or
close it (2.5.1 closed them).

**Decisions outside the list:** Build's fields go on the `[step N]` line (four or five, not "about 3");
`verified`, `verifiedNote` and `closeNote` go in `apex_plan_update` (`plan.ts:1182-1215`), which Build
calls when closing each step. What the plugin can derive is not asked of Build.

**Oracle.** `ORACLE_PROMPT` ends a review with `VERDICT: go|no-go` and `BLOCKERS: n`. Changing the prompt changes
`promptHash`, but it no longer resets anything: the history stays joined and the panel shows the new segment.

**Verdicts (2.5.2).** `parseVerdict` takes the last `VERDICT:` line of a report (a report may quote an earlier
review) and the first `BLOCKERS:` after it. The inbox handler resolves only the reporting child's own session
(`reporterOf`: `metadata.childID` of a subagent report; with no metadata, a `ses_…` id on the report's first
line), never an id quoted in the body. An `oracle` child's verdict is written on its own attempt as a `note` with
`oracle`; every one is kept, in order (`view.verdicts`). When the review's open row has `reviews=N`, the verdict is
also written on the reviewed attempt as a `note` with `review: { verdict, blockers, by, round }`: the latest attempt
of step N in the same root and generation opened before the review (a legacy review, with no generation, takes the
latest earlier attempt of that step). `by` is the reviewer's attemptID; `round` is 1 for the first verdict on that
step in its plan. No attempt of step N in the generation: nothing is written on a target. Build's `verified`,
`verifiedNote` and `closeNote` keep landing on the step's newest attempt only (`core/plan-tools.ts`).

**Rows and view fields added in 2.5.2.** Every field is optional on the rows, so 2.5.1 rows load unchanged.

| Field | Type | Row | Meaning |
|---|---|---|---|
| `planGen` | `number` | open | plan generation (`PlanState.createdAt`); absent = legacy |
| `attempt` | `number` (changed) | open | delegation number within root, generation and step |
| `role` | `string` | open | subagent the call asked for (`agent`), when named |
| `requestedModel` | `string` | open | model the call asked for (`model`), when named |
| `phase` | `"running" \| "delivered"` | correction | step state when the correction came |
| `memberMin` | `number` | close | minutes from the link to the first report |
| `review` | `{ verdict: "go" \| "no-go"; blockers: number; by: string; round: number }` | note | verdict received by the reviewed attempt |
| `verdicts` | `{ verdict, blockers, at }[]` | view | every `oracle` note of the attempt, in order (`oracle` stays the last) |
| `reviews` | `{ verdict, blockers, by, round, at }[]` | view | every `review` note received, in order |
| `correctionPhases` | `("running" \| "delivered")[]` | view | phase of each correction; legacy from row order |
| `linkAt`, `firstCloseAt` | `number` | view | `at` of the link row and of the first close |
| `memberMin` | `number` | view | first close's `memberMin`; legacy: link to first close |

### Record schema (JSONL)

```ts
type TaskClass =
  | "read-only-investigation" | "bounded-edit" | "mechanical-refactor" | "integration-test"
  | "review" | "external-research" | "git-ops" | "visual"
type Size = "S" | "M" | "L"
type Risk = "low" | "medium" | "high"

/** When delegating. Everything Build decides goes here, before assigning. */
interface AttemptOpen {
  t: "open"; v: 1
  attemptID: string; rootID: string; stepID: number; goalVersion: number; attempt: number; at: number
  planGen?: number                       // 2.5.2: PlanState.createdAt
  taskClass: TaskClass; size: Size; risk: Risk
  expectedMin: number; rationale: string; reviews?: number
  briefTpl: string; briefLen: number
  delegatedBy: "build" | "plan"
  role: string
  requestedModel: string                 // "provider/model#variant"
  promptHash: string; catalogFP?: string
  propensity?: number                    // only in exploration (§7)
  advice?: { id: string; confidence: "prior" | "low" | "medium" | "high" }
  childSessionID: string
}

/** Escalation: tune of the child or change of member on the same step. */
interface AttemptTune {
  t: "tune"; v: 1
  attemptID: string; at: number
  from: string; to: string                // "provider/model#variant"
  by: "build" | "plugin"
}

/** When closing the step (or when the attempt fails). */
interface AttemptClose {
  t: "close"; v: 1
  attemptID: string; at: number
  outcome: "delivered" | "failed" | "blocked" | "skipped" | "interrupted"
  actualModel: string; actualVariant?: string
  wallMin: number                         // finishedAt − startedAt, without blockedMs
  memberMin?: number                      // 2.5.2: link → the child's first report
  blockedMin: number                      // blockedMs of the step
  busyMin?: number
  turns?: number
  tokens?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
  costUSD?: number
  needs: number; needsKinds: string[]
  corrections: number; escalations: number
  verified?: boolean; verifiedNote?: string
  closeNote?: string
  oracle?: { verdict: "go" | "no-go"; blockers: number }
  personCorrections?: number              // informative only
}

/** Build and plan decisions: what was recommended, what was chosen and what remained at the end. */
interface Decision {
  t: "decision"; v: 1; at: number; rootID: string; stepID: number
  by: "build" | "plan"
  recommended?: string; chosen: string; final?: string; reason?: string
}

/** The person sets the start of a member's segment (§2), or (2.5.2) the tiers were saved (§7). */
interface Baseline {
  t: "baseline"; v: 1; at: number
  member?: string                         // role|model|variant; cuts that member's earlier history
  scope?: "tiers"; tiers?: string[]       // apex_swarm_models action=set: cuts nothing (§7)
  segment?: "prompt" | "brief" | "catalog"; value?: string
}
```

## 4. Classes

Eight classes. Build declares the class per step; there are no mixing rules.

| Class | What it is | Main success signal |
|---|---|---|
| `read-only-investigation` | Read and answer; no writing | The done-when accepts the answer on the first try |
| `bounded-edit` | Bounded change in a few files | Done-when passes on the first try |
| `mechanical-refactor` | Rename, move, repeated replacements | Compiles and tests pass on the first try |
| `integration-test` | Live or integration test | Passes without intervention and without effects outside the test |
| `review` | Code or security review (go/no-go) | No first-try of its own: `n`, minutes, cost, go and no-go counts, round of the go (§5) |
| `external-research` | Documentation, libraries, versions (`researcher`) | Verifiable sources, no NEEDS |
| `git-ops` | Commits, branches, PR, CI | Applied without rework |
| `visual` | Screenshots, diagrams, images (`observer`) | What was asked appears without the person redoing it |

**Size (proposal, to confirm):** S = up to 10 min; M = 10 to 40; L = more than 40, derived from `min`.
**Risk** (declared by Build): high if it touches production, real data, money or credentials; medium if
it touches shared files; low otherwise.

## 5. Quality

Objective signals only. No agent grades its own result.

1. **`verified`** (Build, with the result of the done-when command).
2. **`corrections`** (plugin, §3).
3. **`escalations`** (plugin): Build escalating (tune, another member or a retry) is an objective
   failure of the initial member. It costs nothing.
4. **`oracle`** (plugin): the `review` verdict counts against the reviewed attempt (`reviews`), never against
   the reviewer. Since 2.5.2 the verdict reaches the reviewed attempt itself (`review` note, §3). For rows before
   2.5.2 the statistics derive it: a verdict on a review whose open has `reviews=N` goes to the latest attempt of step
   N in the same root and plan generation opened before the review. A verdict with no `reviews=` reaches no step.

`firstTry` has three values (since 2.5.2):

- **false** when any of these holds: the last close is not `delivered`; a `failed` close at any point (failed then
  delivered is not first); `verified === false` at any point (false then true is not first); a correction in phase
  `delivered` (one in phase `running` does not count: it may be scope the person added); an escalation (tune); the
  first verdict the attempt received (`reviews[0]`) is a no-go. A go first and a no-go later leaves it accepted at
  first review.
- **true** when none holds and `verified === true`.
- **unjudged** otherwise (no `verified`, nothing against it). It leaves both k and n and is printed as its own count.

It is charged to the **initial member**: the model of an exploration draw (§7: the child is switched at the link, before any work; a later tune's `from` may name the tier's model), else `tunes[0].from`, else the requested model, else the actual one. Minutes
and cost stay with the effective model (`actualModel`). An `oracle` attempt has **no first-try**: a correct no-go
lowers nothing of the reviewer's. Its line shows `n` (reviews, that is attempts), member minutes, cost, the go and
no-go **verdicts given** (every verdict, so a review that said no-go and then go counts one of each; rows before 2.5.2
included, and for a reviewer with no verdict of its own the ones the reviewed side recorded) and the round of its first go. Not shown: whether a no-go was upheld (a fix followed) or a go escaped (a no-go,
`verified: false` or rework followed): that needs step sequences the statistics do not build yet.

A **flagged** attempt (§7) has no first-try either: it is out of k and n in every reader.

The case card computes the same rule from the joined view only, so a failed close before the last one and an
earlier `verified: false` are not seen there; a card with no verdict says `unjudged`. A card written before 2.5.2 has
no `unjudged` field: the advice says "retried" for it only when the card shows a failure, a correction or an
escalation, else "first try unknown".

**Every reader applies the same rule.** `doneList` requires the history read from the rows (`historyOf`), so the
advice, `/apex-swarm stats`, the tier proposals, the workbench watch, the usage view and `apex_stats` give the same
first-try for the same attempts.

Outside `firstTry`: `personCorrections` (informative only) and the rework. The rework (`fix:` commits or
`revert` commits that touch the same files within N days, with line overlap or trailer) moves to F3 as
experimental: without known files, the field is "no data", not success.

A NEEDS is not a failure: it is a cost, and it is counted in `needs`. A `failed` outcome does enter
quality.

## 6. Estimation and calibration

- **Member minutes:** `memberMin` (§3), from the link to the child's first report. Used for the median of
  `/apex-swarm stats` and the p50 of the advice. They end at the first report, a NEEDS included, so a member that
  asks early looks fast: the NEEDS count on its advice line is there to read the p50 with that in mind. `busyMin` is
  in the schema and not written.
- **Step clock:** `wallMin` = `finishedAt − startedAt − blockedMs`, the plan step's time without NEEDS waits; it
  includes Build's own turns and later closes. Used for calibration (below), the case cards' `minutes` and the
  workbench usage view (`wallMin` p50).
- **Estimated versus applied effort:** estimated = the requested variant (`requestedModel`); applied =
  the effective one (`actualModel`, `actualVariant`), with tokens and cost.
- **Calibration per member and class:** `ratio = wallMin / expectedMin`. The factor is the geometric mean
  shrunk towards 1:

  ```
  calib = exp( Σ ln(ratio_i) / (n + k) )      with k = 5 (pseudo-observations of ratio 1)
  ```

  It is shown as "estimates 1.4× more than actual (n = 7)". Calibration is aggregated by
  `role × model × variant`, without segments.
- **Precision:** with a spread of the log of the ratio of about 0.4 (assumption, to measure in F1),
  n ≈ 15–20 per cell gives ±20 %. With fewer, the panel shows the factor but does not use it to estimate.
- **Estimate for a new task:** p50 and p80 of `wallMin` of similar cases × `calib`. Without cases:
  S = 10 min, M = 30, L = 60 (proposal, to confirm).

## 7. Statistics and biases

- **Small samples.** Each figure is shown as raw "k of n" over the **judged** attempts (unjudged apart, §5), with
  its 80 % credible interval from the posterior Beta(4m + k, 4(1 − m) + n − k), where m is the judged class rate
  across all members. No bare percentages and no Wilson. With n < 5 the panel does not recommend the member.
- **Lean (`apex_swarm_advice`, since 2.5.2).** Members with n ≥ 5 judged are listed first, then by posterior
  mean. A lean is printed only when the leader has n ≥ 15 judged **and** its 80 % interval does not overlap the
  runner-up's; otherwise "no lean" with the reason (leader n < 15, no other member, intervals overlap). The
  `review` class never leans (no first-try); it prints the share of reviewed steps accepted at their first
  review (the earliest reviewed attempt of each step, any class). Each worker line shows its unjudged and NEEDS
  counts and the p50 of the member's own minutes (`memberMin`, §3); calibration stays on `wallMin` (§6).
- **Window and baseline.** The advice reads the **last 30 days** (as `/apex-swarm stats` does by default) and says
  so in its header, with the size filter ("M and adjacent"). Saving the tiers (`apex_swarm_models` action=set)
  writes a `baseline` row with `scope: "tiers"` (§3); it cuts nothing, and the advice prints each member's
  attempts since the last one and its date.
- **Flagged history.** Left out of the advice and counted on its own line: an attempt whose link came more than
  120 s after its open (`late link`); an open and a link whose roles differ (`role mismatch`); for rows with no
  plan generation (before 2.5.2), a class and role that cannot go together (`class/role`: `git-ops` by a role other
  than git-ops, `review` other than oracle, `visual` other than observer, the three edit classes other than fixer).
  Since 2.5.2 `late link` applies to those rows only too: a newer child is paired by its mark. Flagged attempts are
  out of every first-try figure in every reader: `/apex-swarm stats` leaves them out and counts them on one line, as
  the advice does; the tier proposals and the workbench watch drop them; the usage view stores them as not judged
  (their tokens and cost stay). `apex_stats` computes its `firstTry` from the ledger when read, with unjudged and
  flagged apart. A legacy verdict joined by `reviews=N` never lands on a reviewer's attempt.
- **Limit: provider aliases.** The member key keeps the provider, so one model reached through two providers is two
  members. Merging them needs a map only the owner can state; not done in 2.5.2.
- **Arithmetic of what can be seen.** To separate `firstTry` 0.70 from 0.85 with α = 0.05 two-sided and
  power 0.80, about **120 attempts per arm** are needed. With n = 10 per arm, the typical error of the
  difference is about 0.2: only differences of 30 points or more are visible.
- **Conclusion:** live data **detects bad members**; it **does not pick the best one**. To compare
  models the paired canary (§10) is used. Live data serves to calibrate times and to watch that a member
  does not get worse against its own baseline.
- **Selection and exploration.** Build does not choose a model: the tier sets it. In every `low` risk, the
  plugin picks at random among `candidatesFor(role)` (`swarm.ts:140-142`), also `fixer` in `bounded-edit`,
  and records `propensity`. Only those assignments allow inverse-weighting estimates; the rest is
  descriptive. Exploration in F4. Class, size and risk go in the `open` line, before assigning.
- **Non-stationarity.** Proposed: a member's data decays with a half-life of 45 days over time (not over the
  number of attempts). Not built: 2.5.2 uses the 30-day window above. The segments (§2) are shown separately.

## 8. Playbook and query

### Case card

It is written when closing a **step** (delivered, skipped, or failed without retry), not per attempt.

```ts
interface CaseCard {
  t: "card"; v: 1
  id: string                              // rootID:planGen:stepID (2.5.2); rootID:stepID with no generation
  taskClass: TaskClass; size: Size; risk: Risk
  summary: string                         // goal of the step, ≤ 200 characters
  approach: string                        // from closeNote, ≤ 300 characters
  traps: string[]                         // ≤ 3, from NEEDS, escalations and corrections
  member: string                          // final member
  attempts: number
  minutes: number; costUSD?: number
  outcome: "delivered" | "failed" | "skipped"
  firstTry: boolean                       // false when unjudged
  unjudged?: true                         // 2.5.2: no verdict on first-try (§5)
  createdAt: number
}
```

- A `card` line in the record; the narrative text goes to apex memory (`apex_memory_save`,
  `memory.ts:92`). All text passes through `redact.ts` before being written. Without a `closeNote` there
  is no `approach` and the card does not enter the query.

### Query: `apex_swarm_advice`

Build and `plan` call it when delegating or planning. No model, no network.

```ts
interface AdviceInput {
  taskClass: TaskClass
  size: Size
  risk: Risk
  text: string                            // step title and goal, ≤ 500 characters
}

interface AdviceCase {
  attemptID: string
  member: string                          // role|model|variant
  minutes: number                         // wallMin
  firstTry: boolean
  costUSD?: number
  similarity: number                      // 0..1
  note: string                            // approach or trap, ≤ 140 characters
}

interface AdviceOutput {
  confidence: "prior" | "low" | "medium" | "high"
  n: number                               // cases behind the recommendation
  pick: { role: string; model: string; variant?: string } | null   // null if confidence = prior
  minutes: { p50: number; p80: number } | null
  cases: AdviceCase[]                     // ≤ 3
  text: string                            // ≤ 7 lines (2.5.2: + flagged line), English, terse
}
```

Process:

1. Filter cases by class; size equal or adjacent; the last 30 days; flagged attempts out (§7).
2. Score similarity with the keywords of `text` (Jaccard over normalized terms, without stop words).
   No embeddings: see §13.
3. List members with n ≥ 5 judged first, then by posterior mean of `firstTry`; lean only as §7 says.
4. Return up to 3 cases. **With `prior` confidence there is no `pick`**: only estimate and traps.

Confidence: `prior` if n < 3; `low` for 3 to 4; `medium` for 5 to 9; `high` if n ≥ 10 and the chosen one's
interval does not overlap the second one's. It is printed only next to a lean; with no lean the line gives the judged
n and the reason.

Example of `text` (what Build reads):

```
[apex · swarm] bounded-edit/M (M and adjacent), last 30 days: 21 closed, 17 judged, 4 unjudged, 12 similar
left out: 2 flagged (1 late link, 0 role mismatch, 1 class/role)
fixer · p/m#high: 9 of 14 first-try (80%: 45-74%), 3 unjudged, 1 NEEDS, p50 6 min, real 0.7x est (n 17)
fixer · p/x#low: 1 of 3 first-try (80%: 19-62%), 1 unjudged, 0 NEEDS, p50 4 min
judged n 17. no lean: leader n < 15
```

Target latency: under 50 ms, with the record in memory. No model tokens.

## 9. Surfaces

- **`apex_swarm_advice`** (tool): used by `build` and `plan`. Read only.
- **`/apex-swarm stats`** (command; text in English), table like `renderStats` (`core/grants-stats.ts:166-189`)
  and `/advisor-stats` (`advisor.ts:1279`). Columns: member, class, tasks, first try (`k of n` with
  interval, judged only), unjudged, escalations, median minutes (`memberMin`), cost, calibration. Flagged attempts
  are left out and counted under the table (§7). Options: `class=…`, `days=…`,
  `segment=prompt|brief|catalog`, and `exploration` separately.
- **`/apex-swarm baseline <member>`**: writes the `baseline` line (§2).
- **Counters** (`apex-stats`, `core/tour-stats.ts`, `STAT_LABELS`; each rendered sentence names what it counts:
  swarm `attempts` are delegations opened, including interrupted and never closed; `firstTry` comes from the ledger;
  `repicks` and `tierSwitches` are no longer counted or shown, since they counted plugin loads) and **decisions** of build and plan (`decision`
  lines; `plan` when setting the plan, `apex_plan_set` in `plan.ts:1117`; `build` when delegating).
- **Team-lead metrics** (per goal, that is, per `rootID`):
  - re-plan rate: steps added or removed after `apex_plan_set` (`goalVersion` goes up);
  - accuracy of the plan's estimates: sum of `wallMin` against the sum of `expectedMin`;
  - cost and accumulated tokens, with a warning when a configurable cap is exceeded (no cap by default);
  - delegations in progress at the same time, as a work-in-progress (WIP) limit;
  - `review` verdicts against the reviewed steps (`reviews`).
- **Build and plan do not read tables:** they only receive the summarized query.

## 10. Maintenance and canary battery

- **Today:** `assess()` (`swarm.ts:172-190`) warns about new models every `reviewDays`
  (`swarm.ts:186-187`, default 7). The warning has no data.
- **With data:** the review proposes level changes with the table of the level's members (n,
  `firstTry`, calibration, cost) and the proposal. The maintainer approves with `apex_swarm_models`
  (`swarm.ts:728-730`, action `set`). It is never applied on its own.
- **Paired canary: the main route to compare models.** 5 to 10 past real tasks, with a known result,
  anonymized and stored in the repository (proposed folder `canary/`), with an executable done-when.
  Each task runs with each model, with the same input, in an **isolated OpenCode instance**, never on the
  server in use. Result: `firstTry`, minutes and cost.
- **Live data:** calibrates times (§6) and watches that each member does not get worse against its own
  baseline. A drop is warned about, not applied.
- **Change rule:** a level change needs canary data and at least 15 live attempts of the proposed member
  (§13, risk 1), or explicit approval from the maintainer.

## 11. Cost

- **Subagents:** zero new tokens. Everything from the child is captured by the plugin and the events (§3).
  Escalations and exploration are plugin calls: zero Build tokens.
- **Build, per step:**
  - the `[step N]` line with its fields: about 25 to 35 tokens per delegation;
  - `apex_plan_update` with `verified`, `verifiedNote` and `closeNote` on closing: about 40 to 60 tokens;
  - the `apex_swarm_advice` query: input of up to 500 characters (about 120 tokens) and output of up to
    5 lines (about 80 tokens). Mandatory for M and L; optional for S.
  - Total: about 200 tokens per step, against briefs of hundreds of tokens and results of thousands.
- **Persistence:** about 1 KB per attempt. **Canary:** 10 tasks × 3 models × about 50 k tokens ≈ 1.5 M
  tokens per comparison, only when a new model appears.
- **Measurement:** in F2, `firstTry` and estimation error, with query versus without query, for two weeks.
  If the query does not improve either, it stays optional per class.

## 12. Phases with exit criteria

**F1. Record and estimates in the plan.**

- Build: `[step N]` line, and `apex_plan_update` with `verified`, `verifiedNote` and `closeNote`.
  `ORACLE_PROMPT` with a `VERDICT` block.
- Plugin: attempts from the events (`plan.ts:1422-1465`), `tune` lines, `blockedMs` (new in `timed`).
- **Exit:** 30 real attempts; 0 orphans left open; tokens per attempt and event order verified (§13,
  risks 4 and 8); at least 95 % with `expectedMin`; 100 % match with the plan's steps; 60 tokens or fewer
  of Build cost per delegation.

**F2. Panel and query.** `/apex-swarm stats` with segments and baseline; `apex_swarm_advice` without cards
(class, size and keywords).

- **Exit:** `k of n` with intervals; query in under 50 ms; two weeks with and without query, comparing
  `firstTry` and estimation error.

**F3. Cards, proposals and rework.** Cards at close; level proposals from data; rework as an experimental
measure.

- **Exit:** at least 20 cards; one proposal decided by the maintainer; the calibration error goes down or is
  explained in the proposal.

**F4. Paired canary and exploration.** Battery of 5 to 10 tasks; random exploration at low risk.

- **Exit:** the canary gives stable results; a new model is compared against it before being proposed;
  exploration appears separately in the panel.

## 13. Risks and open questions

**Main risks (from the oracle)**

1. **`n` atomized.** A member is `role × model × variant`; with the segments, each cell ends up with n
   of 0 to 5 for months. Mitigation: segments are views, not partitions. Calibration is aggregated per
   member; no decision comes from a cell with n < 15.
2. **Selection confusion.** The tier, not Build, sets the model, but the order of the tiers is decided
   by the person and the data. Only exploration has `propensity`. Mitigation: outside exploration,
   everything is descriptive, and the panel marks it.
3. **Signals that depend on Build.** `verified`, `verifiedNote`, `closeNote`, `rationale`. Mitigation:
   what the plugin can derive is not asked of Build; `verifiedNote` must carry the command and its
   result, and a sample is audited every week.

**Other risks**

4. **Session fields (resolved).** The session's `tokens` has no `total` and is accumulated over the whole
   session (checked in the database: it matches the sum of the assistant messages), not the size of the
   context. Each assistant message carries its own `tokens` (null while it runs);
   `idleCompact.minContextTokens` already uses the last completed one (`contextTokensOf`). In F1 the record
   adds up the `tokens` of the child session's messages, or `session.step.ended`
   (`@opencode/client/dist/effect/generated/client.d.ts:1081-1110`).
5. **Cost 0 is not cheap.** `cost: 0` is authoritative: free or covered by a subscription
   (`@opencode/ai/dist/schema/events.d.ts:19-22`). A free model shows 0 even though it consumes quota;
   a cost-based decision also needs tokens.
6. **Failover.** A model change midway changes the member; the panel marks the deviations between
   requested and effective.
7. **Privacy and similarity.** Goals and notes pass through `redact.ts`. Keywords do not find similar tasks
   with other words; local embeddings, if needed, in F3.
8. **Unverified in F1:** tokens and cost from `session.get` (accumulated or from the last step?) and the
   order of `session.execution.*` against `session.step.ended` with dependencies.

**Open questions for the maintainer**

- Do case cards go to apex memory (wiki), to Hindsight, or to both?
- Size thresholds (S ≤ 10 min, M 10–40, L > 40) and default minutes?
- Is the panel's cost in USD, in tokens, or both? Cost cap per goal, and how much?
- Random exploration at low risk: agreed?
- Which 5 to 10 past tasks form the canary? Keywords in F2 or embeddings from the start?

## History

- **2026-12-09**: first version, from the swarm metrics initiative.
- **2026-12-30 (2.5.2, recording)**: pairing finds the mark past OpenCode's first line and no longer pairs an
  unmarked child by queue order; every verdict kept and written on the reviewed attempt; plan generation,
  requested role and model on the open row; `memberMin` on the close row; correction `phase`; the sweep spares
  live processes.
- **2026-12-09 (oracle review)**: identity `role × model × variant` with view segments; exploration in the
  plugin; paired canary as the main route; escalations as signals; sample arithmetic; query without `pick`
  with `prior`; monthly rotation of the record.
