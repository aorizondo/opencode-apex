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
| `attemptID` | `<rootID>:<stepID>:<attempt>` | plugin |
| `rootID`, `stepID` | plan root and step (`plan.ts:45-64`) | plugin (`beforeDelegation`, `plan.ts:1365`) |
| `goalVersion` | `PlanState.version` (`plan.ts:72`) | plugin |
| `taskClass`, `risk` | class (§4) and risk | Build, on the `[step N]` line |
| `expectedMin`, `size` | estimated minutes; `size` (S/M/L) is derived by the plugin from `expectedMin` | Build and plugin |
| `rationale` | one line, ≤ 120 characters | Build, on the `[step N]` line |
| `reviews` | `stepID` reviewed, only if the class is `review` | Build, on the `[step N]` line |
| `advice` | ID and confidence of the query (§8) | plugin |
| `role` | chosen subagent | plugin (`execute.before` of `subagent`, `plan.ts:1365-1412`) |
| `requestedModel`, `actualModel`, `variant` | requested and effective model | requested: config (`swarm.ts:374-378`); effective: child messages (§13) |
| `promptHash`, `briefTpl`, `briefLen`, `catalogFP` | panel segments (§2) | plugin and Build |
| `propensity` | probability of the assignment if it was exploration (§7) | plugin |
| `childSessionID` | linked child | plugin (`plan.ts:1446`) |
| `startedAt`, `finishedAt`, `blockedMs` | step times (`plan.ts:60-62`, `timed`, `plan.ts:108-116`). `blockedMs` is new in F1 | plugin |
| `busyMin`, `idleMin` | child execution time (`session.time.busy/idle`, `@opencode/schema/dist/session.d.ts:141-148`) | plugin (`session.get`) |
| `turns` | assistant replies in the child | plugin |
| `tokens`, `costUSD` | input, output, reasoning, cache and cost | plugin (`session.step.ended`, §13) |
| `needs`, `needsKinds` | number of NEEDS in the report and their type | plugin (`parseNeeds`, `plan.ts:142-146`) |
| `corrections` | continuations on a `delivered` or `in-progress` step | plugin (rule below) |
| `escalations` | `tune` of the child or change of member on the same step | plugin (`tune` line) |
| `verified`, `verifiedNote` | did the done-when pass on first delivery? and the command with its result | Build, with `apex_plan_update` |
| `closeNote` | approach and traps, ≤ 300 characters | Build, with `apex_plan_update` |
| `oracle` | `{ verdict: go \| no-go, blockers }`, from the `oracle` report | plugin (requires a `VERDICT` block, below) |
| `personCorrections` | times the person corrected; informative only | Build |
| `outcome` | `delivered`, `failed`, `blocked`, `skipped`, `interrupted` | plugin (`plan.ts:1449-1465`) |

**`corrections` rule.** A continuation on a `blocked` step is the answer to a NEEDS. A continuation on
`delivered` or `in-progress` is a correction (`plan.ts:1374-1380`, continuation branch). Build does not
mark anything for this.

**`[step N]` line.** Build declares `class`, `risk`, `min`, `rationale` and, if it is `review`,
`reviews`: `[step 4] class=bounded-edit risk=low min=20 reviews=… — rationale`. The plugin reads it with
the same kind of parser as `parseStepMark` (`plan.ts:126-132`) and derives `size`. It costs about 25 to
35 tokens.

**Where it lives.** `<stateDirectory>/apex/swarm/ledger-AAAA-MM.jsonl` (`server-endpoint.ts:59-62`), one
file per month and one line per event, with a `v` field. Only the owning process writes (`owned()`,
`plan.ts:1092`), with appends under 2 KB. Retention of 12 months. Rotation is the only thing that runs
under the lock (`withFileLock`, `core/registry.ts:118`). On startup, open attempts move to
`interrupted`. If the classes change, the `v` field indicates which map to apply when reading old lines.

**Child → step link.** Today the link lives only in memory and is paired FIFO by `parentID`
(`plan.ts:1434-1445`). Before attributing a line, the plugin checks that the child matches the step's
`childSessionID` in the plan registry (`plan.ts:1446`).

**Decisions outside the list:** Build's fields go on the `[step N]` line (four or five, not "about 3");
`verified`, `verifiedNote` and `closeNote` go in `apex_plan_update` (`plan.ts:1182-1215`), which Build
calls when closing each step. What the plugin can derive is not asked of Build.

**Oracle.** `ORACLE_PROMPT` has no verdict format today. A `VERDICT: go|no-go` and `BLOCKERS: n` block
must be added. Changing the prompt changes `promptHash`, but it no longer resets anything: the history
stays joined and the panel shows the new segment.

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

/** The person sets the start of a member's segment (§2). */
interface Baseline {
  t: "baseline"; v: 1; at: number
  member: string                          // role|model|variant
  segment: "prompt" | "brief" | "catalog"; value: string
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
| `review` | Code or security review (go/no-go) | No own signal: only `n` and cost (§5) |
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
4. **`oracle`** (plugin): the `review` verdict counts against the reviewed step (`reviews`). The
   `review` class has no own signal.

`firstTry` = `verified === true` and `corrections === 0` and `escalations === 0` and (no `oracle`, or
`verdict === go`). It is attributed to the **initial member** of the attempt.

Outside `firstTry`: `personCorrections` (informative only) and the rework. The rework (`fix:` commits or
`revert` commits that touch the same files within N days, with line overlap or trailer) moves to F3 as
experimental: without known files, the field is "no data", not success.

A NEEDS is not a failure: it is a cost, and it is counted in `needs`. A `failed` outcome does enter
quality.

## 6. Estimation and calibration

- **Member time:** `busyMin`, the child's execution time. It is what the model costs.
- **Plan time:** `wallMin` = `finishedAt − startedAt − blockedMs`. It is what the person waits for,
  without counting NEEDS waits. It is the main measure for estimating.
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

- **Small samples.** Each figure is shown as raw "k of n", with its 80 % credible interval from the
  posterior Beta(4m + k, 4(1 − m) + n − k), where m is the class rate across all members. No bare
  percentages and no Wilson. With n < 5 the panel does not recommend the member.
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
- **Non-stationarity.** A member's data decays with a half-life of 45 days over time (not over the number
  of attempts). The segments (§2) are shown separately.

## 8. Playbook and query

### Case card

It is written when closing a **step** (delivered, skipped, or failed without retry), not per attempt.

```ts
interface CaseCard {
  t: "card"; v: 1
  id: string                              // rootID:stepID
  taskClass: TaskClass; size: Size; risk: Risk
  summary: string                         // goal of the step, ≤ 200 characters
  approach: string                        // from closeNote, ≤ 300 characters
  traps: string[]                         // ≤ 3, from NEEDS, escalations and corrections
  member: string                          // final member
  attempts: number
  minutes: number; costUSD?: number
  outcome: "delivered" | "failed" | "skipped"
  firstTry: boolean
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
  text: string                            // ≤ 5 lines, English, terse
}
```

Process:

1. Filter cases by class; size equal or adjacent.
2. Score similarity with the keywords of `text` (Jaccard over normalized terms, without stop words).
   No embeddings: see §13.
3. Choose the member with the best posterior mean of `firstTry` and the best calibration; break ties by cost.
4. Return up to 3 cases. **With `prior` confidence there is no `pick`**: only estimate and traps.

Confidence: `prior` if n < 3; `low` for 3 to 4; `medium` for 5 to 9; `high` if n ≥ 10 and the chosen one's
interval does not overlap the second one's.

Example of `text` (what Build reads):

```
[apex · swarm] bounded-edit / M · pick fixer / deepseek-v4.1-flash#high · confidence medium (n=7)
p50 14 min, p80 22 min (calib 1.3×). 6 of 7 first-try.
trap: the test fixture reads the state file; set swarm.stateFile in the temp dir.
```

Target latency: under 50 ms, with the record in memory. No model tokens.

## 9. Surfaces

- **`apex_swarm_advice`** (tool): used by `build` and `plan`. Read only.
- **`/apex-swarm stats`** (command; text in English), table like `renderStats` (`core/grants-stats.ts:166-189`)
  and `/advisor-stats` (`advisor.ts:1279`). Columns: member, class, tasks, first try (`k of n` with
  interval), escalations, median minutes, cost, calibration. Options: `class=…`, `days=…`,
  `segment=prompt|brief|catalog`, and `exploration` separately.
- **`/apex-swarm baseline <member>`**: writes the `baseline` line (§2).
- **Counters** (`apex-stats`, `core/tour-stats.ts:36-44`) and **decisions** of build and plan (`decision`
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
- **2026-12-09 (oracle review)**: identity `role × model × variant` with view segments; exploration in the
  plugin; paired canary as the main route; escalations as signals; sample arithmetic; query without `pick`
  with `prior`; monthly rotation of the record.
