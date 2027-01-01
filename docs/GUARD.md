# Guard: per-agent permission rules

The guard lets you say, per agent, which tools and paths are allowed, denied or must be asked about. It decides inside
OpenCode's permission check (the `permission.evaluate` hook) and keeps a report of every decision. It also keeps apex's own
hidden helper agents (the advisor and the librarian) from writing to your workspace.

## Turn it on or off

- **Default: on**, in `enforce` mode. With no rules of your own, only the [built-in rules](#built-in-rules) act, and
  `fallback: "keep"` leaves every other decision as OpenCode made it.
- Switch: `modules.guard` (`true` or `false`). `"modules": { "guard": false }` turns it off.
- `modules.guard` and the whole `guard` block are sensitive: they count only from your global config or your personal project
  file, never from a repository. See [CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only).
- Write your rules in `mode: "report"` first, read the report, and only then switch to `enforce`.

## Example

A code reviewer that can read everything but may only write to its own folder:

```jsonc
{
  "guard": {
    "agents": {
      "code-reviewer": [
        { "action": "write", "effect": "deny", "reason": "the reviewer does not modify the project" },
        { "action": "edit", "effect": "deny", "reason": "the reviewer does not modify the project" },
        { "action": "shell", "effect": "deny", "reason": "the reviewer does not run commands" },
        { "action": "write", "resource": ".opencode/code-reviewer/**", "effect": "allow" },
        { "action": "edit", "resource": ".opencode/code-reviewer/**", "effect": "allow" }
      ]
    }
  }
}
```

When the guard denies a call in `enforce` mode, the agent sees `⛔ apex.guard: <reason> [<rule>]`.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `guard.mode` | `"enforce"` | `enforce` applies decisions. `report` only records what would have happened. |
| `guard.fallback` | `"keep"` | What happens when no rule matches: `keep` leaves the permission as it is; `allow`, `deny` or `ask` rewrite it for every agent. |
| `guard.keep` | `500` | Decisions kept in the in-memory report. |
| `guard.agents` | `{}` | Rules per agent name. The key `"*"` holds rules for every agent. |

Each rule is `{ action, resource?, effect, reason? }`. `effect` is `allow`, `deny` or `ask`. All keys:
[CONFIG.md](CONFIG.md#all-settings).

### How rules match

- **The last matching rule wins**, as in OpenCode's own rules. That is what makes "nothing, except this path" possible: a broad
  `deny`, then a narrow `allow`.
- **`"*"` rules** are checked before the agent's own rules, so an agent's rules can override them.
- **`action` and `resource` are patterns.** `*` matches anything, `/` included. `resource` defaults to `"*"`.
- **Each resource is evaluated on its own.** OpenCode sends one resource per parsed shell sub-command and one per file of an
  edit. For each, the last matching rule decides; a resource no rule covers gets the `fallback`. The results combine as
  **deny > ask > allow**, so one `allow` never hides a `deny` on another resource of the same call.
- **An `allow` upgrades an `ask`** only when a rule explicitly allows **every** resource of the call. It never comes from the
  fallback.
- **Unparsed commands.** When OpenCode cannot split a shell command (`git log; echo a b; rm -rf foo`, or a line ending in an
  open `\`), it sends the whole line as one resource. The guard then ignores `allow` rules whose resource is not `*`, so the
  result is never more permissive than OpenCode's own. `deny` and `ask` rules still apply.
- **Relative paths** in `resource` are tested as written and expanded against the project directory (`~/…` expands to your
  home). Patterns with spaces, such as shell commands, are never expanded.

With these rules:

```jsonc
{
  "guard": {
    "agents": {
      "build": [
        { "action": "shell", "effect": "deny", "reason": "no shell" },
        { "action": "shell", "resource": "git *", "effect": "allow" }
      ]
    }
  }
}
```

| Command | Resources OpenCode sends | Result |
| --- | --- | --- |
| `git log` | `["git log"]` | `allow` |
| `git log && git status` | `["git log", "git status"]` | `allow` |
| `git log && rm -rf foo` | `["git log", "rm -rf foo"]` | **`deny`** (`no shell`, on `rm -rf foo`) |

### `fallback`

Keep `keep`. Any other value rewrites every unmatched decision for every agent. With `fallback: "allow"` every `ask` becomes
`allow`, your own `shell` rules stop prompting and the advisor has nothing left to judge.

## Limits

- **It only sees permission checks.** A tool call that OpenCode does not send through `permission.evaluate` is not judged.
- **A config `deny` is final and never reaches the guard.** OpenCode stops before the plugin hooks, so such a call cannot be
  refined per path, logged or reported (see below).
- **No rule, no change.** With `fallback: "keep"`, a call no rule matches keeps OpenCode's decision (the advisor may judge it).
- **It does not hide tools.** Every tool stays visible to the model, so the model does not know what the guard will block and
  may waste turns. End each agent's prompt with a short "your toolset" section that mirrors its guard rules. apex does not
  write it for you.
- **The report lives in memory** and is lost when OpenCode restarts.
- **Report mode protects nothing.** It records only.
- A repository cannot add or loosen guard rules: only your own config counts.
- Cost: no model call. A rule check is a few string matches.

## Built-in rules

These act when you wrote none:

- **`apex-advisor`**: deny everything except `execute` and its own tools (`apex_advisor_decide`, `apex_advisor_answer`,
  `apex_advisor_hint`, `apex_advisor_card`). It does not touch the workspace.
- **`apex-librarian`**: deny everything except `execute`, `apex_librarian_stage`, `apex_librarian_learn` and
  `apex_librarian_rewrite`, plus reading the wiki: `read`, `glob`, `grep`, `list` and `external_directory` under
  `advisor.learn.wiki.dir`. It never writes.
- **Both hidden agents:** `apex_swarm_advice` is denied (swarm advice is for `build` and `plan`).
- **The butler of a voice call** (the default `apex-call`): every tool is denied. It only answers text. A permission the guard forces to ask can still be answered aloud in a call, once, with a yes the code understands after the call read what will run (`voice.call.forcedOnScreen` keeps those for the screen).
- **Every agent (`*`):** allow `apex_advisor_ask` and `apex_session_card`, which only ask or read.
- **`kill <pid>`** is allowed with no rule when every PID is a process this task started (checked by start time, command
  line and parent or session).

A built-in `allow` never lifts a `deny` that came in. A built-in `deny` does lower an incoming `allow`: OpenCode adds your global
`permissions` rules to every agent after apex's own, so a global `shell: allow` would otherwise reach the hidden agents, which
read model and third-party text. To widen a hidden agent you need a `guard.agents.<id>` allow rule; a global allow is not
enough. Your `guard.agents` rules are added after the built-in ones and win. Defining `guard.agents["apex-advisor"]` yourself
replaces the built-in rules for the advisor.

**When the guard is off or in `report` mode,** a small lock still applies the same built-in rules, plus your own
`guard.agents` rules for those two agents. It only ever lowers to `deny`, and does not depend on `swarm.safeDefaults`.

## The report

- **For you:** `/apex-guard [allow|deny|ask] [agent] [N]`. A number is the limit; `allow`, `deny` or `ask` filter by the applied
  effect; any other word is an agent name. The reply goes only to you (the model does not see it) and costs no
  model call. It is always registered.
- **For the model:** the tool `apex_guard_report` (English text, inputs `limit` default 40, `agent`, `effect`). It is
  registered **only when you wrote guard rules** (`guard.agents` in your own config), so the default setup adds no tool schema.

```text
apex.guard · mode=enforce · fallback=keep · 17 decisions recorded

summary (allow/deny/ask per agent):
  build                allow=7 deny=0 ask=1
  code-reviewer        allow=5 deny=1 ask=0

last 6 (most recent first):
  15:08:48 code-reviewer edit core/HACK.ts → ask→deny · rule: deny edit · the reviewer does not modify the project
  15:08:33 code-reviewer grep guard\.ts → allow
```

Set `APEX_GUARD_TRACE=1` to also print every decision to the server console.

## Background: how this fits OpenCode's permissions

(The longer version is in [ADVISOR.md](ADVISOR.md#background-how-permissions-work-in-opencode-v2).)

- OpenCode checks each tool call against rules `{ action, resource, effect }`. The last matching rule wins, and no match means
  `ask`.
- Plugins see each call in the `permission.evaluate` hook and may change the effect, **except** for calls already denied by
  the rules. A `deny` in your config ends the evaluation before any plugin runs.

### Why not just write `deny` rules in the config?

1. **A config `deny` never reaches plugins**, so the guard cannot refine it per path or report it.
2. **A config `deny` on a native tool can get the agent rejected by OpenCode Zen's free models.** A `deny` removes the tool from
   the agent's toolset. In our tests, a custom agent with `permission: { shell: deny }` or `tools: { shell: false }` was refused
   by those models with "OpenCode's free tier can only be used from within OpenCode", an error that does not hint at the cause.
   Only native tools did this; denying MCP or plugin tools did not. We could not explain why OpenCode's own `explore` agent is
   not rejected. Treat this as an observation, not a documented rule.

So the split is: in the config and in `agents/*.md`, native tools only get `allow` or `ask`, so the toolset stays complete.
The actual prohibition is decided in the guard, on the `ask` or `allow` that does reach the hook.

## Order: guard first, then advisor

The guard registers its hook **before** the [advisor](ADVISOR.md). OpenCode runs `permission.evaluate` hooks in registration
order on the same event, and the advisor only acts while the effect is still `ask`. So what the guard decides never reaches
the advisor, and what it leaves as `ask` is what the advisor judges. The other way round, the advisor would approve calls the
guard was about to forbid.

With the [swarm](SWARM.md#permissions) on, its per-role hook runs **before** the guard: swarm, then guard, then advisor. The
swarm ships defaults. The guard is your explicit configuration, so it gets the last word: a guard `deny` holds over a swarm lift,
and a guard `allow` can open something the swarm denied. Swarm decisions appear in the same report, labelled `swarm: …`, and the asks of a [risk class](SWARM.md#risk-classes), labelled `risk <class>: …`. When
the guard denies a call to a swarm subagent, the message tells it not to work around the denial and to ask the orchestrator.

The guard's hook is wrapped in `try/catch`: a hook that throws would stop the chain and silently disable every hook after it,
the advisor included. A guard failure leaves the permission as it was.

## The advisor itself

The `apex-advisor` agent is created with permission rules that deny everything except `execute` and its own tools. These are
ordinary OpenCode rules, so they apply whether the guard is on or not. If the advisor's model tries `write`, OpenCode denies
it before any hook runs. No model is consulted, so there is no recursion.
