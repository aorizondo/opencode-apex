---
name: apex-fanout
description: Fan work out from a Code Mode script with apex_agent (one swarm subagent, awaited), apex_llm (one tool-less generation) and apex_worker (a subagent that keeps its context). Use it when several independent pieces of work can run at once, or when a script must combine the answers of subagents with a checked shape.
---

# Fan-out from Code Mode

Inside `execute`, three tools run work for you. All of them count against limits per session
(`swarm.fanout`: 4 children at once, 30 an hour, a deadline per child), so spend them on work that earns it.

| Tool | What it is | Cost |
| :--- | :--------- | :--- |
| `tools.apex_agent({ role, prompt, schema?, label?, retries?, model? })` | One child session of yours, run to the end. Result: its text, or a value that matches `schema`. | A full agent run |
| `tools.apex_llm({ prompt, schema?, model? })` | One generation, no tools, no session, fast tier. | One short call |
| `tools.apex_worker({ action: "start" \| "ask" \| "stop" \| "close", … })` | A child that keeps its context over several asks. | A slot only while an ask runs |

## Fan out when

- The pieces are independent: look in five places, review five files, try three approaches.
- Each piece is large enough to be worth a child (reading many files, running checks), and you only need its conclusion.
- You want a checked shape back (`schema`) to combine with code, not prose to read.

## Do not fan out when

- One step is enough, or the pieces depend on each other: do them in order, in your own turn.
- The work is a single question over text you already hold: use `apex_llm`, or answer it yourself.
- The children would edit the same file. **Writers need separate files**: give each child its own files (or its own directory) in its prompt, and say so. Two writers on one file overwrite each other.

## Rules a child lives by

- It has the role's own permissions, never more than a normal delegation. If your role may not delegate (a subagent usually may not), the call fails with the lane's message: end your turn with a NEEDS block instead.
- It starts with no context. Put everything it needs in `prompt`. Start the prompt with `[step N]` to tie it to your plan.
- `role` is a swarm subagent (`explore`, `researcher`, `fixer`, `oracle`, `git-ops`, `observer`), not `build` and not a custom agent.
- `model` (`provider/model#variant`, optionally `@speed`) is optional; without it the role's model runs. If that provider is out of quota the result has a `notice` and the role's usual fallback ran.
- A failed call throws: catch it if the others should go on.

## Examples

Three readers in parallel, combined:

```js
const parts = await Promise.all(
  ["auth", "billing", "search"].map((area) =>
    tools.apex_agent({
      role: "explore",
      label: `read ${area}`,
      prompt: `Read the ${area} module and list its public functions and what each one does.`,
      schema: { type: "object", properties: { functions: { type: "array", items: { type: "string" } } }, required: ["functions"] },
    }),
  ),
)
return parts.flatMap((part) => part.result.functions)
```

Cheap classification of text you hold:

```js
const { result } = await tools.apex_llm({
  prompt: `Is this a bug report or a question? ${text}`,
  schema: { type: "object", properties: { kind: { enum: ["bug", "question"] } }, required: ["kind"] },
})
```

A reviewer that remembers what it saw:

```js
const worker = await tools.apex_worker({ action: "start", role: "oracle", prompt: "Read src/parser.ts and wait for questions." })
const first = await tools.apex_worker({ action: "ask", worker: worker.worker, prompt: "Where can the parser loop forever?" })
await tools.apex_worker({ action: "close", worker: worker.worker })
```

## Cost

A child is a whole agent run on the role's model: its tokens are yours. Prefer `explore`-class roles for reading, give each child a narrow task and a `schema` so it stops when it has the answer, and close workers you no longer need (they close by themselves when idle).
