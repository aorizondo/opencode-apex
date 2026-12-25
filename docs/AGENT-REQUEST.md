# Agent request — send each agent's request headers and body

OpenCode lets an agent carry `request.headers` and `request.body` in `opencode.json` or in its Markdown
frontmatter. OpenCode 2.x accepts both keys and then drops them: the agent's values never reach the model request.
The bug is tracked in [anomalyco/opencode#49550](https://github.com/anomalyco/opencode/issues/49550) and a fix is
proposed in [#68039](https://github.com/anomalyco/opencode/pull/68039). Until OpenCode ships that fix, this
module sends them.

```jsonc
"modules": { "agentRequest": false }   // on by default since 2.5; it does nothing until an agent has a `request`
```

```jsonc
// opencode.json: OpenCode's own config, not apex's
"agents": {
  "reviewer": {
    "request": {
      "headers": { "x-team": "qa" },
      "body": { "temperature": 0.1, "metadata": { "cost_center": "qa" } }
    }
  }
}
```

## What it does

- **Headers** are added to every model request of that agent: the main loop, compaction, title and `generate`.
  Headers that OpenCode sets for the session (`x-opencode-session-id` and the like) keep OpenCode's value; names
  are compared case-insensitively.
- **Body** is merged into the JSON sent to the provider. Objects merge key by key; any other value replaces what
  was there, so the agent wins over the provider, model and variant body.
- **`temperature` and `top_p`** are left out when the model says it does not take a temperature
  (`capabilities.temperature: false`). V1 configs move an agent's `temperature` and `top_p` into this body, so a
  temperature set for one model would otherwise break a request when you switch that agent to a model that
  refuses it. When the capability is unset, they are sent.

It reads the agent as OpenCode resolved it (`ctx.agent.get`), so it covers agents in `opencode.json`, Markdown
agents and built-in agents that the config extends, and it follows config reloads.

## Turning it off

Switch it off once your OpenCode version sends the agent's request itself. Running both does no harm: the headers
and body come out the same. The one difference is the temperature filter above, which this module applies and
OpenCode's fix does not.

## Checking what is sent

Point a custom OpenAI-compatible provider at a server that logs requests, then run
`opencode run --standalone --agent <name> "hi"`. The title request uses OpenCode's title agent, so it does not
carry your agent's values.
