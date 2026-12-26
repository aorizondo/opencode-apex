> Internal design notes, not user documentation. Built: `/apex-tour` ships; the status line below is out of date.

# Design: apex welcome tour (`/apex-tour`)

Status: **design, no code** (2026-12-08). None of this is implemented. It ships in
**2.0.0**, together with what is in `docs/design/LEARN.md`.

> Note (2.0): the tour counters are implemented in 2.0; the status line above predates that.

## Goal

That whoever installs or updates apex sees in a few minutes, in their own environment, what it
does and what they gain from it. **Show instead of tell**: each advantage is demonstrated live and
comes with the person's own figures.

## Decisions (the maintainer, 2026-12-08)

| Topic | Decision |
|---|---|
| Format | Guided tour run by an agent: command `/apex-tour`, which sends the script itself (`core/tour-script.ts`; it was a packaged skill until 2.4.28). Prompt and tools, like the rest of apex. |
| Proof | Live demonstrations in the person's environment and figures of what apex has already done for them. |
| Notice | Once per machine and version, after installing or updating. |
| Version | Inside 2.0.0, with a "What changed" step for those who update. |
| Scope now | Design only. |
| Where it runs (implementation, 2026-12-08) | **Current session.** There is no new-session option: `/apex-tour` sends the script to the person's session, with their model. `tour.session` does not exist and `tour.model` stays **inert** (documented in `core/config.ts`). |
| Demos (implementation, 2026-12-08) | `tour.demos.webhook` active (`apex_tour_webhook`, with consent; `off` blocks it). `tour.demos.cred` **inert**: the credentials demo is only explained. |

## Principles

- **Show, don't tell**: no "apex is amazing"; the person sees the effect.
- **Their environment, their figures**: the numbers are theirs and do not leave their machine (no
  telemetry).
- **Short**: 3 to 5 minutes; each step can be skipped; `/apex-tour <step>` teaches one.
- **Safe**: demonstrations do not touch real data and undo themselves; anything published on the
  Internet, only with consent.
- **Cheap**: few model calls, with a fast model.
- **Honest**: if a module is off or something cannot be demonstrated, it says what it would do and
  what is needed, without simulating it.
- **In the person's language**, with the same rule as the swarm prompts (`LANGUAGE_RULE` in
  `swarm-prompts.ts`).

## Pieces

### Command `/apex-tour`

- Registered with `ctx.command.transform` → `editor.add({ name: "apex-tour", … })`, the same way as
  `/browser-target` in `browser.ts`.
- Optional argument: the step (`/apex-tour redact`, `/apex-tour news`, `/apex-tour stats`; the Spanish names `novedades` and `cifras` are silent aliases).
- When run, it prepares the state (modules, version, new install or update, figures) and starts the
  tour with the script as a message (`tourScript` in `core/tour-script.ts`): the rules, then every step, or only the step asked for. A whole tour skips `stats` on a first run and shows `news` only after an update.
- Where it runs (see "Open questions"):
  - **New session** "apex · tour" with `tier:fast` (recommended): does not dirty the working session
    and does not spend its model, which may be expensive.
  - **Current session**, loading the skill: no friction, but with the person's model.
- The tour session is marked with `metadata.apexTour`: the advisor, the session registry and learning
  do not watch it (`LEARN.md`), so the fake secret and the demo webhook do not end up in cards or
  proposals.

### Script (`core/tour-script.ts`)

- Not a skill since 2.4.29: a command that already knows the mode and the step has no use for a skill the model must load first, and the message carries only the step asked for.
- `test/skills-names.test.ts` checks every tool, command, config key and skill it names against the code.
- Holds the script: order of steps, what to say (little), which tool to use in each demonstration,
  how to check that it worked and what to do if a module is off.
- Carries no figures or state: `apex_stats` provides those at the moment.

### Tools

| Tool | What for |
|---|---|
| `apex_stats` | Read only: modules on and off, version, figures per module, model in use per role. Used by the tour and by `/advisor-stats` (`LEARN.md`). |
| `apex_tour_probe` | Does nothing. apex puts it at `ask` with its permission hook (as guard does) for the advisor demonstration; it goes before the advisor in the hook order (the real chain is swarm → guard → tempAccess → advisor, in registration order). |
| `apex_tour_fake_secret` | Two modes. `create`: generates a fake token in a format redact recognizes, stores it in `<tmpdir>/opencode/apex-tour/` and returns its hash. `hash`: receives a value and returns its hash, to show that the tool received the real value even though the model only saw `[SECRET:…]`. |

### Welcome notice

- State in `<stateDirectory>/apex-tour.json`: last version seen, whether the tour was done and
  which steps.
- In the first root session after installing, or after updating to a version with news, apex writes a
  single line to the plugin log (`[apex.tour]`): no message reaches the session or the model. The texts
  below are the notice's content:
  - install: "apex 2.0 is active. `/apex-tour` shows you in 3 minutes what it does in your
    environment."
  - update to 2.0: "apex 2.0: the swarm comes on by default and the advisor gives hints.
    `/apex-tour news` (1 min). To turn the swarm off: `"modules": { "swarm": false }`."
- Never in subagents, advisor sessions, the librarian's session, `apex-runner` or sessions woken by
  events.
- Once per machine and version; `tour.notice: false` turns it off. The state is claimed atomically
  (create the file with `wx` or equivalent): with several instances or several servers at once, only
  one wins and the notice is not sent twice.

### Figures: "what apex has already done for you"

Local store `<stateDirectory>/apex-stats.json`, with counters per module and per day. Only numbers
and names of tools or models, never content. Today only the advisor audit (last 100 decisions, in
`ctx.storage`) and the guard report exist; the other counters have to be added.

| Module | Figure | Where it is counted |
|---|---|---|
| Redact | Distinct secrets hidden and times they were restored for a tool | `context` hook and `tool.hook("execute.before")` of `redact.ts` |
| Cred | Secrets of the `.kdbx` watched | When the file loads |
| Advisor | Permissions resolved without asking (allow/deny), from cache and with no answer | `permission.hook("evaluate")`, which already audits |
| Swarm | Tasks delegated per role and model; tokens processed by lower-tier models | Events of the child sessions |
| Idle compact | Sessions compacted before the cache expired | The compactor |
| Guard | Calls stopped or allowed by rule | Already recorded by `apex_guard_report` |
| Events / Endpoints | Events delivered; webhooks verified and rejected by signature | `events.ingest` and the daemon |
| Extended advisor (2.0) | Hints given, queries, clashes stopped, lessons saved | According to `LEARN.md` |

- **Money**: only as an estimate and marked as such: subagent tokens × (price of the build model −
  price of the model used), with the catalog prices if it provides them. Without prices, it is not
  shown.
- **Time**: not estimated. It says "N times you did not have to answer".

## Walkthrough

| Step | What the person sees | If the module is off |
|---|---|---|
| 0. Welcome | What apex is in one sentence, how long it takes, how to skip steps | — |
| 1. What it has already done for you | Their figures (table above). On a new install it is skipped: "come back in a week with `/apex-tour stats`" | The row is omitted |
| 2. Redact | `apex_tour_fake_secret` (`create`) creates a fake token; the agent reads the file and only sees `[SECRET:…]`; it passes it to `apex_tour_fake_secret` (`hash`), which returns a hash that matches the one in the file: the tool received the real value and the model never saw it | Explained, and it says how to turn it on |
| 3. Advisor | `apex_tour_probe` asks for permission and the advisor resolves it with a reason, without asking (`decisive: true`, the 2.0.0 default; with `decisive: false` the tour shows the annotation and explains the difference) | The question reaches the person: exactly what the advisor would have saved them |
| 4. Swarm | A small, read-only question about the project, delegated to `explore` with a fast model; model table per role (`apex_swarm_models`); what only `autoAllow` permits; the plan list (`/apex-plan`) if one is active (`docs/design/PLAN.md`) | Explained; in 2.0 it comes on |
| 5. Automations (optional) | With consent: `apex_callback_create` (HMAC, public) creates a verified callback; the tour's own tool signs and sends the test request (the HMAC secret never goes through the model or `shell`) and an automation wakes the agent in this same session; both are deleted when done | Without consent or endpoints: an explained example |
| 6. Credentials (if credential-use is present; 2.1 note: apex's own `apex_cred_*` tools replace it, see docs/CRED.md) | A form with a fake secret that the agent never sees; it is deleted afterwards | Omitted |
| 7. What's new (only when updating) | Swarm on by default with `autoAllow` (what is now allowed alone and how to go back); advisor with hints, query and related sessions; model failures | — |
| 8. Your configuration | Modules off, what they would gain with each and what they cost or risk (includes idle compact and guard, which have no demonstration); an OpenCode form with a yes/no per module (`docs/design/UI.md`); changes only with a diff and approval, warning that applying the change asks to reload the plugin or restart the server | — |
| 9. Close | Where to read more, `/apex-tour <step>`, `/advisor-stats` | — |

- **New install**: 0, 2, 3, 4, 5, 6, 8, 9.
- **Update**: 0, 1, 7, 8, 9; the demonstrations, on request.

## README: "Why apex"

Before "What is this, in plain words":

- One sentence.
- Five results, not modules. Draft:
  - Your secrets never reach the model.
  - Fewer permission prompts, each decision with its reason.
  - Cheap models do the legwork; the strong one orchestrates.
  - Scripts, webhooks and schedules can wake your agent.
  - It learns from your sessions and tells you when another session is on the same thing.
- A short recording of the tour (redact, advisor and webhook).
- "Try it: `/apex-tour`".

Incidentally: since 2.4.29 apex ships six skills (`apex-automation`, `apex-setup`, `opencode-config`, `apex-credentials`,
`apex-swarm-models`, `apex-fanout`); the tour is no longer one of them.

## Cost and risks

- **Tokens**: the tour uses the model. With `tier:fast` and a short script, few calls per step; it
  is measured in phase 0.
- **Demonstrations**: nothing real; files in OpenCode's temp directory; webhook with TTL; fake secret
  deleted when done.
- **Public URL**: only with explicit consent at the moment.
- **Notice**: once, and can be turned off.
- **Instruction injection**: the tour reads no external content except the demonstration webhook,
  which carries a fixed text.

## Planned configuration

```jsonc
{
  "tour": {
    "notice": true,              // notice after install or update
    "model": "tier:fast",
    "session": "new",            // "new" | "current"
    "demos": { "webhook": "ask", "cred": "ask" }
  }
}
```

## Phases

0. **Checks**: consolidated with those of the other documents in `docs/design/ROADMAP.md` (common
   phase 0). The hook-order check is no longer needed: the host walks the `permission.evaluate`
   hooks in registration order (comment in `index.ts`), so apex can register the tour's hook before
   the advisor's.
1. **Figures**: `apex-stats.json`, counters in each module, `apex_stats`.
2. **Tour**: command, skill, `apex_tour_probe`, `apex_tour_fake_secret`, notice, new-install and
   update walkthroughs. Tests of the script with modules on and off, with injected dependencies.
3. **README** "Why apex" and recording.

## Open questions

- Where the tour runs: new session with a fast model (recommended) or the current session.
- Whether `apex_tour_probe` and `apex_tour_fake_secret` exist always or only during the tour.
- Whether the money-saving estimate is shown, or only tokens.
- Script language: skill in English with the rule to answer in the person's language (as the swarm
  prompts do), or translations.

## History

- **2026-12-08**: first version. The maintainer asks for a tour that shows users what apex gives them; it is
  designed as a guided walkthrough with live demonstrations and their own figures, shipped in 2.0.0.
- **2026-12-08 (revision)**: `apex_tour_fake_secret` with two modes (`create`/`hash`); the webhook
  request is signed and sent by the tool, not by an agent `curl`; hook chain corrected (swarm → guard
  → tempAccess → advisor); notice with atomic claim; tour session marked with `metadata.apexTour` and
  excluded from watching; step 3 conditioned on `decisive` (new default `true`); step 8 warns that the
  change asks for a reload; common phase 0 in `docs/design/ROADMAP.md`.
