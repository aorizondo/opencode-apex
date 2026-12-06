---
name: apex-swarm-models
description: Re-pick the models of the apex swarm (build, plan, explore, researcher, fixer, oracle, git-ops, observer) when the model catalog changes. Use it when your instructions say swarm model maintenance is pending, or when the user asks to review, retune or change the swarm's models or effort levels. Tool apex_swarm_models.
---

# Swarm model maintenance

The swarm runs each agent on a model **tier**. A tier is an ordered list of candidates
`provider/model#variant`; apex uses the first one that is in OpenCode's catalog. Models on
OpenCode Go and Zen come and go, so a tier can lose its first choice (degraded) and new models
can appear that fit a tier better. Your job: pick 2–3 good candidates per affected tier, prove
they work, and save them.

You are authorized to do this without asking. When done, tell the user in one line what changed
and why.

## 1. Read the state

`apex_swarm_models({ action: "status" })` returns:
- **PENDING**: what triggered the maintenance.
- **TIERS**: each tier's candidates in order, ✓ in catalog / ✗ missing, where each comes from
  (`learned` = saved by you before, `config`, `default`), and the model in use.
- **QUOTA** (when present): providers the swarm took out of rotation after a quota or balance error
  (`provider.quota`, or a 402 "balance is empty"), with the UTC time they come back. Their candidates
  are skipped until then. `waiting for a decision` means no replacement was saved yet: run the
  "Quota failover" section below. `handled` means it was already resolved: nothing to do.
- **CATALOG**: every model with tool calling: context, cost in $ per million tokens (input/output,
  `0/0` = free), variants (effort levels), input types, `NEW` for models not seen at the last review.

Only touch the tiers that need it: the degraded ones, and the ones a NEW model could improve.

## 2. Shortlist by role

| Tier | Agents | What it needs | Variant |
| --- | --- | --- | --- |
| `orchestrator` | build | Reliable tool calling, follows long instructions, delegates well. Mid price (about ≤ $5/M output). Context ≥ 200k. | medium (or low) |
| `fast` | explore, git-ops | The cheapest model that calls tools correctly. Free or ≤ $1/M output. Speed over depth. | low / none / minimal |
| `specialist` | researcher, fixer | Cheap but good at code. ≤ $2/M output. | high |
| `deep` | plan, oracle | The strongest reasoning available at an acceptable price (about ≤ $15/M output). | xhigh, else high |
| `vision` | observer | `image` in input (`pdf` is a plus). Cheap. | low / none |

Rules:
- Order candidates: paid subscription provider first (`opencode-go/…`), free Zen (`opencode/…`) last
  as fallback. Free models have daily limits and vanish without notice; never make one the only
  candidate.
- Use only variants the catalog lists for that model. A model with no variants takes no `#…`.
- Prefer `active` models; `beta` only as a fallback.
- Do not put the same model first in every tier: `deep` must be clearly stronger than `fast`.
- Names hint at size: `flash`, `lite`, `mini`, `nano` are fast tiers; `max`, `pro`, `ultra`
  deep ones. When unsure between two, probe both.

## 3. Probe before saving

A model in the catalog can still fail (no quota, broken tool calls). Probe each new first-choice
candidate by launching a subagent with that model. This is the one case where you set the
`subagent` tool's `model` parameter without the user naming a model: maintenance authorizes it.

```
subagent({
  agent: "explore",
  description: "Probe <model>",
  model: "<provider/model#variant>",
  prompt: "Model probe. Use grep to find one file in the current directory that contains the word 'function' (or any word if none). Reply with only its path and the line number."
})
```

- Launch all probes in the same response, in parallel. At most 8 probes per maintenance.
- Pass: the child finishes with a path. Fail: an error, no tool call, or an invented path.
- A model that fails is not saved as a first choice.

## 4. Save

```
apex_swarm_models({
  action: "set",
  tiers: { "fast": ["opencode-go/<model>#low", "opencode/<free-model>#low"] },
  note: "fast: <old> disappeared; <new> passed the probe"
})
```

- Pass only the tiers you changed. Each list replaces that tier's learned list; `config` and
  `default` candidates stay behind it as further fallbacks.
- `set` validates every candidate against the catalog and refuses the whole call on any error;
  fix it and call again.
- Saving marks the review done and clears the pending note once nothing is degraded.

## 4a. Quota failover

A provider ran out of quota or balance. Its candidates are out of rotation, so the agents on its tiers
run on the next candidate of another provider, or on the session's model if nothing is left. The plugin
already switched the interrupted build session and woke it. The order matters: the session must keep working
without a person watching, so the subagents and the task come first, and the decision comes before the turn ends.

1. Re-launch every subagent that failed with a quota error, and finish the user's task. Do not re-launch the
   build session itself: the plugin already resumed it. Then, before you end the turn:
2. Read `status`: the QUOTA lines and the affected tiers. A block marked `no tier affected` needs nothing.
3. Per affected tier, pick 1–2 replacements from the shortlist table in step 2, from providers that are
   not blocked. Prefer subscription or free providers already in the catalog.
4. Ask the user with one `question` that lists the proposal per tier, plus the options
   "only free models from the catalog (cost 0/0)" and "don't change anything". If the moves landed on real
   candidates, offer "keep the current fallback" first. Skip the question only if every replacement comes
   from a provider listed in `swarm.fallbackProviders` (`status` shows them).
5. Once the user approves, probe the new first choices as in step 3.
6. Save with `set`. In each tier keep the blocked provider's candidates first and put the replacements after
   them: when the block ends, the blocked provider comes first again and the models revert by themselves.
   `set` also marks the block handled, so the note goes away.
7. If the user declines, or picks "keep the current fallback", call `apex_swarm_models({ action: "ack" })`.
   Nothing changes; the note goes away.
8. Tell the user in one line, for example: `Swarm: opencode-go out of balance until 14:30 UTC; fast and
   specialist now on claude-acp (haiku, sonnet); deep unchanged.`

## 4b. Quota is back

When the user says they added balance or the provider's quota reset, do not wait for the cooldown:

```
apex_swarm_models({ action: "unblock", provider: "opencode-go" })
```

- Use the provider named under QUOTA. The call clears its block and reloads the agents at once.
- If the provider is not blocked, the report says so and nothing changes.

## 5. Tell the user

One line, for example: `Swarm: fast → opencode-go/hy4-flash#none (deepseek-v4.1-flash gone); deep unchanged.`
After an unblock: `Swarm: opencode-go back in rotation; explore, git-ops return to it.`
If a tier has no working candidate at all, say so plainly and which agents fall back to the
session's model.
