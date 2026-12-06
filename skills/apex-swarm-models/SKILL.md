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
- **QUOTA** (when present): providers the swarm took out of rotation after a quota error
  (`provider.quota`), with the UTC time they come back. Their candidates are skipped until then,
  so the agents listed run on another provider. Do not replace those candidates; wait or unblock.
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
