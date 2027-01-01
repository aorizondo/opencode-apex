# Swarm: build as an orchestrator, specialists on the right models

The swarm turns OpenCode's `build` agent into an orchestrator that delegates, and adds a small team of subagents. Each agent gets a
model tier and an effort level that fit its job: a mid model for the orchestrator, cheap and fast models for searching, the
strongest model for planning and review.

## Turn it on or off

On by default: `modules.swarm`. `false` turns the whole swarm off.

```jsonc
{ "modules": { "swarm": false } }
```

These parts have their own switches. All are on by default, except where noted:

| Key | Default | Where it can be set |
| --- | --- | --- |
| `swarm.safeDefaults` | `true` | global or personal config only |
| `swarm.compactionAgent` | `true` | any layer |
| `swarm.fanout.enabled` | `true` | global or personal config only (the whole `swarm.fanout` block) |
| `swarm.fanout.llm.enabled` | `false` | global or personal config only |
| `swarm.autoAllow` | `true` | global or personal config only |
| `swarm.strictLanes` | `false` (`true` while `safeDefaults` is on, unless you set it in your global config) | any layer |
| `swarm.resumeOnQuota` | `true` | any layer |
| `swarm.explore.enabled` | `false` (experimental: sends a share of low-risk delegations to the next candidate) | any layer |

"Global or personal config" means your global apex config or your personal file for one project; a repository's settings never
count for these ([CONFIG.md](CONFIG.md)).

## Example

Change the models of one tier and one agent, and add house rules for `build` and `plan`:

```jsonc
{
  "swarm": {
    "tiers": {
      "deep": ["claude-acp/claude/opus#high", "opencode-go/qwen3.8-max#xhigh"]
    },
    "agents": {
      "fixer": { "model": "opencode-go/kimi-k3.1-pro#low" },
      "observer": { "disabled": true }
    },
    "house": "Answer in English. Run the tests before you say a task is done."
  }
}
```

To see what the team does, open the sessions of a task: a delegated lane is a child session with its own agent and model.
`opencode api agent.list` shows each agent's model, variant and prompt.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `swarm.tiers.<tier>` | built in | candidate models for `orchestrator`, `fast`, `specialist`, `deep`, `vision` |
| `swarm.agents.<id>` | none | `model` (pins one agent) or `disabled: true` |
| `swarm.house` | none | your text, appended to the end of the `build` and `plan` prompts |
| `swarm.reviewDays` | `7` | days between reviews for new models |
| `swarm.quotaCooldownMinutes` | `60` | minutes a provider stays out after a quota error |
| `swarm.fallbackProviders` | `[]` | providers pre-approved as replacements (no question asked) |
| `swarm.stateFile` | `<XDG_STATE_HOME>/opencode/apex-swarm.json` | where learned tiers and quota blocks are kept |
| `swarm.fanout.maxConcurrent` | `4` | children at once per root session (1 to 16) |
| `swarm.fanout.maxPerHour` | `30` | children started per root session per hour |
| `swarm.fanout.deadlineMinutes` | `15` | minutes one child may run |
| `swarm.fanout.overflow` | `"queue"` | `queue` or `fail` over the concurrency limit |
| `swarm.fanout.llm.maxPerHour` | `60` | `apex_llm` calls per hour |
| `swarm.fanout.workers.idleMinutes` | `10` | idle minutes before a worker closes |

Every key, with its default: [CONFIG.md](CONFIG.md#all-settings). To replace or extend one role's prompt, see
[AGENT-DEFAULTS.md](AGENT-DEFAULTS.md).

## Limits

- Subagents never ask you, never launch other agents and never change models. They report back to `build`.
- A subagent that wants something outside its lane stops with a `NEEDS` block (below). It does not work around a denied call.
- The swarm costs model calls. Delegation spends tokens on several models, and fan-out can run several children in parallel
  (capped as above).
- If no candidate of a tier is available (not in the catalog, or blocked by quota), that agent keeps the session's model and a
  warning is logged.
- The swarm changes how permissions are asked, never lowers a `deny`, and never touches a model you pinned in
  `swarm.agents.<id>.model`.
- A definition of the same agent in your OpenCode config is applied after apex's and wins. Remove your own `build`, `plan` and
  `explore` prompts if you want apex's.

## The team

| Agent | Mode | Tier | Use it for |
| --- | --- | --- | --- |
| `build` | primary | orchestrator | Plans, delegates, integrates and verifies. Does single-file changes itself. |
| `plan` | primary | deep | Turns a request into an executable plan. Does not change project files. |
| `explore` | subagent | fast | Finding code and mapping an area. Read-only; inspection commands only, no web. |
| `researcher` | subagent | specialist | Libraries, APIs, official docs, changelogs. Read-only; web and inspection commands. |
| `fixer` | subagent | specialist | Bounded edits it can be given a spec for: multi-file changes, refactors, tests, docs. |
| `oracle` | subagent | deep | Architecture, risky trade-offs, hard bugs, code and security review. Read-only; may run tests. |
| `git-ops` | subagent | fast | Commits, branches, PRs, CI and releases the user asked for. Editing files asks first. |
| `observer` | subagent | vision | Images, screenshots, PDFs, diagrams. Read-only; inspection commands only. |

OpenCode's `general` subagent is hidden: with fewer roles the orchestrator picks the right one more often. The descriptions
OpenCode shows the model when it picks a subagent are written as routing rules (when to use it). That and the orchestrator's prompt
are what make `build` delegate.

Commands: `/apex-swarm stats`, `/apex-swarm baseline <member>`, `/apex-swarm canary <models…>` and `/apex-swarm permissions [agent]`
(what each agent may do, and which layer decides).

## Models

Each tier is a list of candidates written as `provider/model#variant`. apex uses the first one that is in OpenCode's model catalog and
drops a variant that model does not have. A candidate may end in `@speed` (for example `openai/gpt-5.5#high@fast`): with OpenCode's
`experimental.model_speeds` on, it picks the model `<id>-fast` when the catalog has it, and the base model otherwise.

| Tier | Default candidates |
| --- | --- |
| `orchestrator` | `opencode-go/minimax-m4#medium`, `opencode-go/glm-5.4#low`, `opencode/seaglass-alpha-free#medium` |
| `fast` | `opencode-go/deepseek-v4.1-flash#low`, `opencode/deepseek-v4.1-flash-free#low`, `opencode/hy4-flash-free#none` |
| `specialist` | `opencode-go/deepseek-v4.1-flash#high`, `opencode/deepseek-v4.1-flash-free#high`, `opencode/seaglass-alpha-free#high` |
| `deep` | `opencode-go/qwen3.8-max#xhigh`, `opencode-go/glm-5.4#high`, `opencode/tidepool-alpha-free#high` |
| `vision` | `opencode-go/mimo-v2.6-flash`, `opencode/nemotron-3.5-super-vl-free#medium`, `opencode/hy4-flash-free#none` |

The log shows the choice once the catalog loads: `[apex.swarm] modelos: build=… explore=…`.

With `experimental.model_promotions` on, a model priced below its regular price for a while carries a promotion.
`apex_swarm_models status` shows it, and a model whose promotion ends in 3 days or has ended is flagged once. apex never changes a
model by itself because of a promotion.

### The compaction agent

OpenCode writes the summaries it decides on itself (automatic compaction, `/compact`) with an agent called `compaction`. With
`swarm.compactionAgent` on (the default), that agent runs on the `fast` tier, only when nothing set a model for it: a model you gave
the `compaction` agent in OpenCode's config always wins. It follows the tier like any role (catalog check, quota failover). It is
its own key because `safeDefaults` is about permissions, while this is a cost choice: a fast model reads the whole history at
its full price, and that summary no longer reads the session's prompt cache. It does not touch the held summaries of
[idle compact's hold mode](CONFIG.md#idle-compact), which use the session's own model so that they share its cache.

### Keeping the tiers current

Models on OpenCode Go and Zen come and go. apex watches OpenCode's `model.updated` event (the catalog refreshes about every 5
minutes) and asks the orchestrator to re-pick models when:

- a tier used by an active agent lost its first candidate, or
- tool-calling models appeared that were not there at the last review, at most once every `swarm.reviewDays`. The first catalog
  seen is the baseline and triggers nothing.

The request reaches `build` as agent instructions, not as a change to its system prompt, so open sessions keep their prompt cache.
`build` then loads the `apex-swarm-models` skill, which says what each tier needs (price, effort, input). Following it, `build`:

1. reads the tiers and the catalog with `apex_swarm_models({ action: "status" })`;
2. probes new first choices with a short `explore` run on that model;
3. saves the result with `apex_swarm_models({ action: "set", tiers, note })`.

`set` validates every candidate and variant against the catalog and refuses the whole call on any error. The orchestrator
changes models on its own and tells you in one line what changed. Subagents cannot call the tool.

Candidates are chained in this order, first available wins: **learned** (saved by the orchestrator), then `swarm.tiers` from your
config, then apex's defaults. A model pinned under `swarm.agents.<id>.model` is never touched. What was learned lives in
`swarm.stateFile`. Delete that file to start over.

### Quota failover

A provider that runs out of quota or balance fails every agent that uses it, and the catalog still lists its models. When a session
fails with one of OpenCode's quota errors, or with a 402 ("balance is empty"), apex takes that provider out of rotation:

- Quota errors: `provider.quota`, `provider.go-limit`, `provider.free-limit`, `provider.budget-limit`, `provider.chatgpt-limit`,
  `provider.chatgpt-workspace-limit`, and any error with status 402 except `provider.model-budget-limit` (the spend cap of one
  model, not of the provider). `provider.rate-limit` does not block: it is temporary.
- A failure in any session blocks the provider for the whole swarm, since the state file is shared. The advisor's and the
  librarian's sessions are handled by their own modules (one owner per failure, blocking once).
- Maintenance also checks the advisor and librarian candidates (`advisor.model`, `advisor.librarian.model`): a list whose first
  candidate is missing from the catalog is reported as degraded.
- The provider stays out for `swarm.quotaCooldownMinutes`, counted from the last quota error. A repeated error can only extend a
  block. Other errors (transport, content filters) are ignored.
- Each agent whose candidate was on that provider moves to its next candidate from another provider. A pinned model is blocked like
  any other candidate. If every candidate of a tier is blocked, the role keeps the session's model and a warning is logged.
- If `build` or `plan` is affected, its root session is resumed by the plugin (`swarm.resumeOnQuota`): it is switched to the role's
  new model, or to OpenCode's default model if the role's model is on the blocked provider too, and woken with a message. Child
  and archived sessions are never resumed. Each session is resumed at most once every 10 minutes (kept in memory).
- `build` then gets a **mandatory** note until the block is handled: first re-launch the subagents that failed and finish your
  task; then, before ending the turn, load the `apex-swarm-models` skill and follow its "Quota failover" section. That means
  proposing replacements and asking you with `question` before saving (skipped when every replacement comes from
  `swarm.fallbackProviders`), keeping the blocked provider's candidates first in each tier, and ending with one line to you.
- Blocks end by themselves. Within a minute of the end, the provider is back, and the tier lists put it first again.

The decision is taken by `build`, with you, in one of three ways:

- **Save replacements**: `set` saves them and marks the active blocks handled. Keep the blocked provider's candidates first in each
  tier and the replacements after them, so it reverts by itself.
- **Decline, or keep the current fallback**: `apex_swarm_models({ action: "ack" })` marks the blocks handled without changing any model.
- **Provider back**: when the balance is back before the cooldown ends, lift the block:

```text
apex_swarm_models({ action: "unblock", provider: "opencode-go" })
```

`status` lists the blocked providers with their end time, whether each is `handled`, `waiting for a decision` or `no tier
affected`, and the fallback providers that need no question.

Each location runs its own plugin instance and they share the state file. Every write re-reads it first: a `set` only overwrites
the tiers it names, blocks keep the later expiry per provider, and handled flags stay. Blocks written by another instance are
picked up on each `model.updated` and once a minute.

```jsonc
{
  "swarm": {
    "quotaCooldownMinutes": 30,
    "fallbackProviders": ["claude-acp"],
    "resumeOnQuota": true
  }
}
```

## Permissions

Each role has a policy of rules with an action and a resource, written like [guard](GUARD.md) rules and matched the same way: per
resource the last matching rule wins, and across resources the strictest result wins. The policies live in
`core/swarm-policy.ts` and are applied in a `permission.evaluate` hook, not as rules on the agent, because OpenCode adds your global
`permissions` after a plugin's agent rules, and a global `edit: allow` would undo them.

The hook works both ways:

- **Tightens** what a role must not do, with a message telling the model to ask the orchestrator instead.
- **Lifts `ask` to `allow`** for what is harmless and part of the role's job, so the swarm does not stop to ask about a `git log`
  (`swarm.autoAllow`). A lift needs a rule that covers every resource of the call: `git log && rm -rf x` is not lifted. A shell
  command OpenCode could not split, or one with a `>` redirection to a file, is never lifted (`2>&1` and `>/dev/null` do not
  count). For read-only roles every command of a chain must be an inspection command, and `find` with `-delete`, `-exec` or
  `-fprint` is denied.
- A `deny` is never lowered. A `deny` in your config does not even reach the hook.

| Role | Without asking | Denied (asks the orchestrator instead) |
| --- | --- | --- |
| `build` | read, glob, grep, skills, todos, `subagent`, `apex_swarm_models`, inspection commands, project checks | none (force-push, `reset --hard`, `clean`, `rebase` and similar go back to **ask** even if your config allows them) |
| `plan` | read, glob, grep, skills, todos, `subagent`, inspection commands | edits outside its plan folders (`~/.opencode/plan` and, with `plan.projectDir`, `<project>/.opencode/plan`) |
| `explore` | read, glob, grep, skills, inspection commands | edits, other shell commands, redirections, web (that is `researcher`'s lane) |
| `researcher` | as `explore`, plus web and package-registry queries (`npm view`, `pip show`…) | edits, other shell commands |
| `observer` | as `explore` | edits, other shell commands, redirections, web |
| `oracle` | as `explore`, plus web and project checks (tests, typecheck, lint) | edits, other shell commands (`sed -i` included); web with `strictLanes` |
| `fixer` | edits inside the project, inspection commands, project checks | git that changes the repository (`commit`, `push`, `checkout`…) and publishing (`npm publish`…): that is `git-ops`' lane; web |
| `git-ops` | inspection commands, read-only `gh` (`pr view`, `run list`, `pr checks`…) | file edits (`fixer`'s lane; only its commit-message files in OpenCode's temp dir are allowed), web; with `strictLanes`, any shell command other than `git`, `gh`, package-registry queries and inspection (destructive git **asks**) |

Every subagent is denied `subagent` (no nesting), `question` (it does not ask the user directly) and `apex_swarm_models`.
Inspection commands are read-only ones such as `git log/show/diff/blame/status`, `rg`, `grep`, `ls`, `cat`, `head`, `wc`, `jq`; the
full lists are in `core/swarm-policy.ts`. Anything not covered keeps the effect your config and OpenCode gave it.

Order of the hooks: swarm, then [guard](GUARD.md), then [advisor](ADVISOR.md). The guard comes after the swarm, so your explicit
`guard.agents` rules have the last word over these defaults. With the guard on, the swarm's decisions also show up in
`apex_guard_report`, with the rule labelled `swarm: …`.

`swarm.strictLanes` tightens two lanes further: `oracle` loses the web, so external research goes through `researcher`, and the
`git-ops` shell is limited to `git`, `gh`, package-registry queries and inspection commands. Destructive git still asks.

### Risk classes

Some calls ask even when OpenCode would allow them. Each kind of call is a **risk class**. The classes apply to **every agent**, also
one a repository defines, and work with `modules.swarm` off. Only the advisor and the librarian are left out: apex denies them
everything outside their job, also with the [guard](GUARD.md) off. No permission in `opencode.json` changes that; only an `allow` you
write for them in `guard.agents` opens that action, and then no class checks it. Apex's other helpers (`apex-runner`,
`apex-call`) are judged like any agent. A class only ever raises `allow` to `ask`: it never lowers a rule, and a `deny` or `ask` of yours
keeps its effect. The prompt names the class: `[apex · risk destructive-shell] this command destroys or stops something`.

| Class | What | Default |
| --- | --- | --- |
| `destructive-shell` | `rm -rf`, `-fr`, `-r`, `-R`, `sudo` (and `doas`, `pkexec`, `su`, `runuser`), `chmod -R`, `chown`, `dd` (not one that only reads: no `of=`, no redirect, and nothing beside it in the call but commands that print), `mkfs`, `git push --force`, `reset --hard`, `clean`, `rebase`, `branch -D`, `npm`/`pnpm`/`yarn`/`bun publish`, `docker system prune`, `kill`, `pkill` | asks |
| `remote-code` | a download run by an interpreter (`curl x \| sh`) | asks |
| `outside-project` | `external_directory` outside the project; OpenCode's temp dir (`<tmp>/opencode`, [core/temp-access.ts](../core/temp-access.ts)) is free | asks |
| `mcp-write` | an MCP tool whose name has a writing verb (`send`, `create`, `update`, `delete`, `edit`, `archive`, `move`, `set`, `mark`, `invite`…) | asks |
| `mcp-unknown` | an MCP tool with no known verb. One with only reading verbs (`get`, `list`, `search`, `read`, `find`, `fetch`, `view`, `describe`, `status`…) is free | asks |
| `opencode-api` | what acts on OpenCode itself in your name: a write to its API (a prompt, an answer to a permission, an RPC call) with `opencode_api`, `webfetch`, `curl`, `wget`, `httpie`, `opencode api` or inline code, `opencode session import` and `delete`; reading the server's password (`opencode service get password`, `OPENCODE_PASSWORD`, its `service.json`); opening OpenCode's own page in a browser, and clicking, typing or running code there; keys and clicks for the whole desktop (`xdotool type`, `ydotool`, `wtype`, `pyautogui`, a `computer_*` tool); a raw socket (`nc`, `ncat`, `socat`, `openssl s_client`) in a call that names a route of OpenCode; what prints the whole environment, when the server's password is in it: a bare `env`, `printenv`, `set`, `export`, `export -p`, `declare` or `typeset` (also with `-p` or `-x`), `ps e`, a usual reader on the `/proc/<pid>/environ` of any process (`cat /proc/$PPID/environ`, `cp`, `tr … < /proc/self/environ`), or inline code that takes all of it (`node -p process.env`, `print(os.environ)`), not one variable, nor a copy written as one for a child (`env: process.env`, `{ ...process.env }`); and a write to OpenCode's database or to apex's record of who typed what. Reading the API or the database is free, and so is any other page | asks |
| `publish-push` | `git push`, package, image and release publishing, `gh pr create` and `merge`, `artifact_publish` | only reports |
| `deploy` | `vercel`, `wrangler deploy`, `kubectl apply`, `helm upgrade`, `terraform apply`, `npm run deploy`, `gh workflow run`… | only reports |
| `upload-exfil` | `curl` and `wget` with a body or a write method, `scp`, `rsync` to a host, cloud storage uploads, `webfetch` with POST, PUT, PATCH or DELETE. Requests to localhost are free | only reports |
| `credentials` | reading `.env`, private keys, `~/.ssh`, cloud and registry logins; `env`, `gh auth token`, secret stores | only reports |
| `external-messaging` | MCP tools that send, reply, post, invite or pay; `gh issue comment`, `mail` | only reports |
| `opaque-shell` | a command OpenCode could not parse | only reports |

**Who answers.** The ask goes to the [advisor](ADVISOR.md) first, whatever `advisor.actions` says, and to you when it defers, does not
answer or is off. An ask that comes from your own rule or from OpenCode still follows `advisor.actions`, unless it falls in a class set to `person`.
For `publish-push`, `deploy`, `upload-exfil`, `credentials` and `external-messaging`, what the advisor allows is for that one call: it
makes no grant and the next one is judged again. In every class but `outside-project` and `mcp-unknown`, the advisor can allow a call only by quoting words
you typed; otherwise you are asked: [who can authorise](ADVISOR.md#who-can-authorise).

**Report mode.** The six classes that only report change nothing. They only count what they would have asked, and `/apex-risk` shows it
(`/apex-risk deploy` for one class). The rows are in `<state>/opencode/apex/risk/<class>.jsonl`, about the last 2,000 per class: time, class, agent,
action and a fixed label such as `ask shell git push`. Never the command, the path, the address or the input. They do not start
asking by themselves: you decide, per class.

**Change a class** in your global or personal config. A repository's config cannot:

```jsonc
{ "risk": { "classes": { "publish-push": "advisor", "external-messaging": "person", "credentials": "off" } } }
```

`advisor`: asks, the advisor first. `person`: asks, only you answer: not the advisor, nor a [grant](GRANTS.md) it made, nor the
`grants` profile, nor apex's temp dir rule, nor the guard's leave to stop a process the task started; an `allow` you wrote in `guard.agents` does
count as your answer. Only your own approval of that very command or folder is [remembered](GRANTS.md#what-can-be-remembered). That holds too for a call
that OpenCode or a rule of yours already asked about. `off`: neither asks nor reports. A name that is no class is ignored, with a log line.

How the cases are seen:

- **Compound commands.** OpenCode's scanner splits a command line into one resource per command: `a && rm -rf b` reaches the rules as
  `a` and `rm -rf b`, so the destructive pattern matches. Each one is read as a shell reads it: quotes and escapes are resolved
  (`"rm" -rf x`, `r\m -rf x`), git's own options are skipped (`git -c k=v push --force`), and `FOO=1`, `env`, `nohup`, `nice`,
  `time`, `timeout`, `xargs`, `sudo`, `doas`, `pkexec`, `su -c`, `runuser`, `busybox`, `eval`, `find -exec`, `$(…)` and the body of `sh -c '…'` are looked through.
  A program counts by its name in any folder (`/opt/homebrew/bin/rm`, `./rm`). Text that only mentions a command (`echo "rm -rf x"`,
  a commit message, `git log --grep`) is free, except a few that already asked in 2.5.5 (`rm "a -r b"`). A command longer than 64 KB is
  not read: it asks. Not seen: a command built from a variable, brace expansion, an alias or a script file. The classes catch mistakes; they are not a sandbox.
- **`curl x | sh`** cannot be matched by a pattern, because a pipeline is split too. The call as a whole is checked instead: a
  downloader (`curl`, `wget`) plus an interpreter that reads stdin (`sh -e`, `bash -s`, `python -`, `node`…) in the same call asks,
  and so does `eval "$(curl …)"`, `bash <(curl …)` or `bash -c "curl … | sh"`. A plain `curl url` or `bash script.sh` is free.
- **MCP tools.** OpenCode does not hand the tool's annotations (`readOnlyHint`, `destructiveHint`) to plugins, so the verb in the
  name decides, and a writing verb anywhere in the name wins (`mark_read` writes). The permission action is `<server>_<tool>` with
  resource `*`; a call from inside Code Mode asks for exactly the same. apex's own MCP servers (`apex`, `ast-grep`,
  `credential-use`) are left to you.
- **Your `allow` wins.** An `allow` you wrote in your global OpenCode config (`opencode.json`, `OPENCODE_CONFIG`,
  `OPENCODE_CONFIG_CONTENT`, the managed config) that is aimed at the thing (`"rm -rf node_modules": "allow"`,
  `docs_*: "allow"`, `external_directory: {"/home/me/shared/**": "allow"}`) beats the default. Your own `ask`
  or `deny` stays as it is; if something read later lifted it (a repository's `opencode.json`), the class asks. A blanket
  `shell: allow`, `webfetch: allow` or `"*": allow` does not count: tempering that is what the switch is for. For a line OpenCode could not
  parse, only a rule with exactly that text counts, not `git *`. A repository's `opencode.json` never
  counts. Not seen: approvals saved with "Allow always" (they ask again) and the frontmatter of `agents/*.md`.
- **OpenCode's own API.** An agent that can write there can send itself a prompt that looks typed by you, or answer a permission for you. So
  these ask even for work you want: sending an event to apex (`opencode api post '/api/rpc/apex/events.ingest…'`, or `curl` to the same route), any other
  apex RPC method, also those that only read (RPC is always a POST), and from Code Mode every `opencode://` request that is not a GET (create a session, an automation
  or a worktree, generate an image). To let one through, allow it by name: `"opencode_api": { "POST /api/worktree": "allow" }`, or the command under `shell`.
  apex's own tools and its plugin code do not go through this, and neither does a script of yours run outside an agent. Not seen: a script file an agent runs, or an
  address put together by code.
- **OpenCode's own page** is the address of its servers on this computer, port 4096, any local address with a session in it, and your `events.server` addresses. A click carries no address, so apex
  follows where each session's browser went and what its results say. A tab that was open on OpenCode before, in a browser tool that reports no address, is not recognised.
- **If a check fails** with an error, the call asks when a class that asks covers that kind of call: a shell command, a path outside the
  project, a file read or edit, a `webfetch`, `artifact_publish` or an MCP tool.
- **With nobody to ask** (automations and other unattended sessions), OpenCode turns an ask into a deny. Allow by name, in your global
  config, what such a session must do.

### Safe defaults

`swarm.safeDefaults` is one switch for the six classes that ask by default, **global or personal config only**. Off, they stop asking,
except those you set in `risk.classes`; the report of the others goes on. That includes `opencode-api`: without it an agent with a plain `shell: allow` can forge what tells apex that
you typed a message, and answer prompts for you, with no prompt ([what can be forged](ADVISOR.md#who-can-authorise)). To keep it: `"risk": { "classes": { "opencode-api": "advisor" } }`.

The switch also fills in, **only for the keys you did not set**: `swarm.strictLanes` counts as `true` (unless your own global config
says `false`), `advisor.timeoutMs` 45000, `advisor.conversationMessages` 5, and `advisor.actions`
`["shell", "execute", "write", "edit", "external_directory"]`.

To go back to the looser behaviour: `"swarm": { "safeDefaults": false }`.

## When a subagent needs something

A subagent never asks the user or another agent, and never works around a denied call. When it cannot finish well without something
outside its lane, it does what it can and ends its turn with a `NEEDS` block:

```text
NEEDS
kind: research | user | permission | scope
question: <one precise question>
unblocks: <what it will do with the answer>
done so far: <what it already found or changed>
```

`build` acts as a proxy. It evaluates the request, gets the answer from whoever owns it, checks and trims it, and sends it to the
**same session** of the waiting child (the `subagent` tool with its `sessionID`), which continues with its whole history. For
example, `explore` needs to know what a function of an external library does: it stops with `kind: research`, `build` sends the
question to `researcher`, checks the answer, and forwards the useful part to the `explore` session.

## Tuning a lane

When a child's report shows gaps, `build` raises its effort or moves it to a stronger model and continues the same session instead
of starting a new one:

```text
apex_swarm_models({ action: "tune", sessionID: "ses_…", variant: "high" })
apex_swarm_models({ action: "tune", sessionID: "ses_…", model: "opencode-go/qwen3.8-max#xhigh" })
```

`tune` calls OpenCode's `session.switchModel` on that session only; the role's tier does not change. It refuses a session that is
not a child of the caller, a model that is not in the catalog, a variant the model does not have, and a provider blocked by quota.
It also works the other way, to lower the effort of a lane that is overkill.

## Prompts

- The prompts are in English, which cheap models follow more reliably. Each tells the model to reply and reason in the language the
  user writes in.
- `build` and `plan` share the house rules: concise output, dedicated tools before `shell`, read before you edit, verify before you
  claim, git only when asked.
- They also share three working habits, written without naming any product:
  - **Inherited knowledge**: before the first edit, look in the conversation, in any memory or journal tool, and in the
    repository's own record (AGENTS.md, docs, CHANGELOG, `git log`). Apply recorded decisions as given, check status claims against
    the code, pass the relevant facts to subagents in the brief, and record durable findings afterwards.
  - **Skills before recall**: load the skill that covers an area even when the model thinks it knows how, and name it in the brief
    when delegating.
  - **One turn ahead**: prepare what the user will likely ask next when it is cheap and reversible; offer, never do ahead of time,
    anything visible, paid or hard to undo; end with one line naming the next step.
- Subagents treat facts from memory as leads to verify, load the relevant skill, do not write to memory, and end their report with
  `Worth recording:` so `build` records what was verified.
- `build` also gets a short section on apex's own tools, listing only the modules that are on.
- `swarm.house` appends your own text to the end of the `build` and `plan` prompts, from apex's context hook, so it survives a
  native `system` replacement.

## Fan-out from Code Mode

OpenCode's own `experimental.codemode_agents` lets a Code Mode script start subagents with `agent()` on any model, outside the
swarm's rules. apex keeps that flag out of the picture and offers its own tools, which go through the roles, the lanes, the
permissions and the quota. Fan-out is on by default (`swarm.fanout.enabled: false` turns it off). It spends model quota and widens
what runs, so the whole `swarm.fanout` block is global or personal config only. `apex_llm` also needs `swarm.fanout.llm.enabled:
true`. While fan-out is off, no tool, skill or prompt changes.

```jsonc
{ "swarm": { "fanout": { "enabled": true, "llm": { "enabled": true } } } }
```

| Tool (call it as `tools.<name>` in `execute`) | What it does |
| --- | --- |
| `apex_agent({ role, prompt, schema?, label?, retries?, model? })` | Runs one subagent as a child session **of the caller** and waits for it. Result `{ result, sessionID, role, model, notice? }`: `result` is the child's final text, or, with `schema`, a value that matches it. |
| `apex_llm({ prompt, schema?, model? })` | One text generation, no tools and no session. Fast tier unless `model`. The prompt goes through the redactor first (no redaction engine: nothing is sent). With `schema` the answer is parsed, checked and corrected once. |
| `apex_worker({ action, … })` | A child that keeps its context. `start { role, label?, model?, prompt? }` returns `worker`; `ask { worker, prompt, schema?, retries? }`; `stop { worker }` interrupts a running ask; `close { worker }`. |

`role` is a swarm subagent: `explore`, `researcher`, `fixer`, `oracle`, `git-ops`, `observer` (those that are not disabled).
Writers (`fixer`) run in parallel too: give each its own files. `build`, `plan` and custom agents are refused.

- **Permissions and lanes.** The child is created like a native delegation: the role's own agent, model and permissions, and
  nothing more. Before it exists, the call asks OpenCode for the `subagent` permission of the **caller's own session and agent**,
  the same check the native `subagent` tool makes. So the swarm's lanes decide: `build` and `plan` may delegate, every subagent role
  is denied, and your own `subagent` rules apply on top. `experimental.subagent_depth` is honoured.
- **Models.** `model` is any `provider/model#variant` of the catalog (optionally `@speed`). If its provider is out of quota the child
  runs on the role's own model instead, and the result carries a `notice`.
- **Schemas.** With `schema` the child answers by calling `apex_return`, a tool only such a child sees. An answer that does not match
  goes back to the child with what to fix, up to `retries` times (default 1, at most 3). A child that ends without calling it is
  reminded within the same budget; after that the call fails with the last errors.
- **Limits** (per root session): `maxConcurrent` children at once, `maxPerHour` starts an hour, `deadlineMinutes` per child. Over
  the concurrency limit a call waits (`overflow: "queue"`, up to ten minutes) or fails at once (`"fail"`). Over the hourly cap it
  fails and says when the next slot opens. `apex_llm` has its own cap (`llm.maxPerHour`). A worker counts once toward the hourly cap,
  takes a slot only while an ask runs, and closes after `workers.idleMinutes` without an ask, when its caller's turn ended and did
  not come back in that time, and when the plugin unloads. At most `maxConcurrent` workers are open per session.
- **No orphans.** A call that is aborted stops its child; so does the caller's session being stopped or deleted, the child's
  deadline, and unloading the plugin. A worker whose ask ends by abort, deadline or failure is closed.
- **Plan.** A prompt that starts with `[step N]` ties the child to that step like a native delegation; without the mark the call is
  linked to the step apex would pick. Fan-out children carry `metadata.apexFanout`, so the stuck watcher never flags them as "idle
  without a report".

The skill `apex-fanout` (loaded only with fan-out on) tells the model when to fan out, when not to, and the cost.

## Delivered means reported

A child's `session.execution.succeeded` comes **before** its report: OpenCode holds the report while the child's background jobs
run, and the child runs again when one ends. So `plan` marks a step delivered when the report reaches the parent's inbox
(`metadata.source: "subagent"`), a report with NEEDS blocks it instead, and a child that never reports closes its step after ten
minutes. This is how OpenCode 2.7.0 works (its `subagent_join` is permanent); apex no longer reads that flag.
