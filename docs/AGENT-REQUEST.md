# Agent request: headers and body per agent

OpenCode lets an agent carry `request.headers` and `request.body` in its config. OpenCode 2.x accepts both keys and then
drops them, so the values never reach the model provider
([anomalyco/opencode#49550](https://github.com/anomalyco/opencode/issues/49550), fix proposed in
[#68039](https://github.com/anomalyco/opencode/pull/68039)). This module sends them.

## Turn it on or off

Off by default: turn it on with `modules.agentRequest`. Even on, it does nothing until an agent has a `request`. Leave it off
once your OpenCode sends the agent's request itself. (Running both is harmless: headers and body come out the same.)

```jsonc
{ "modules": { "agentRequest": true } }
```

The key is not sensitive: any config layer can set it (see [CONFIG.md](CONFIG.md)).

## Example

In `opencode.json` (OpenCode's own config), give an agent a `request`:

```json
{
  "agents": {
    "reviewer": {
      "request": {
        "headers": { "x-team": "qa" },
        "body": { "temperature": 0.1, "metadata": { "cost_center": "qa" } }
      }
    }
  }
}
```

The `reviewer` agent now sends the `x-team` header and the extra body fields on its model requests.

## Options

One key, `modules.agentRequest`. The agent's `request` is OpenCode's key, not an apex setting. Other apex settings:
[CONFIG.md](CONFIG.md#all-settings).

## What it does

- **Headers** are added to the model requests of that agent. Headers that OpenCode sets for the session
  (`x-opencode-session-id` and the like) keep OpenCode's value. Names are compared without case.
- **Body** is merged into the JSON sent to the provider. Objects merge key by key. Any other value replaces what was
  there, so the agent wins over the provider, model and variant body.
- **`temperature` and `top_p`** are left out when the model says it takes no temperature
  (`capabilities.temperature: false`). V1 configs move an agent's `temperature` and `top_p` into this body, so a
  temperature set for one model would otherwise break the request when you switch the agent to a model that refuses it.
  When the capability is unknown, they are sent. The model catalog is cached for 60 s.
- It reads the agent as OpenCode resolved it, so it covers agents in `opencode.json`, Markdown agents and built-in
  agents that the config extends. It follows config reloads.

## Limits

- Only JSON request bodies are changed. A body that is not JSON is left as it is.
- OpenCode's own title request uses OpenCode's title agent, so it does not carry your agent's values.
- Names of headers OpenCode already sets for the session cannot be overridden.
- Nothing is sent anywhere new: the values go to the provider the agent already uses.

## Check what is sent

Point a custom OpenAI-compatible provider at a server that logs requests, then run
`opencode run --standalone --agent <name> "hi"`.
