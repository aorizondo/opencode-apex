# Writing a provider

A provider is a named set of four steps in the `machines.providers` block of the global apex config. It says how to create a
machine, connect it, suspend it and destroy it. An environment names a provider and gives its variables. The steps run in
order; a failed step stops the operation and leaves the state as it was recorded.

## The four steps

| Step | Runs when | Must do |
| --- | --- | --- |
| `create` | the first `apex_machine_up` | get or make the resource, and hand it the join string (`{{join}}`) so the worker can join |
| `connect` | every `apex_machine_up` after create, and `rejoin` | start the worker; `up` then waits until the server sees the machine online |
| `suspend` | `apex_machine_suspend` | stop paying, keep what `connect` needs (the disk) |
| `destroy` | `apex_machine_destroy`, after the person's answer | release the resource and its disk |

Each step is one action, or a list of actions run in order. An action is one of:

- `exec`: an argument list, run without a shell. `stdin` is an optional string written to its standard input. A step that
  prints a JSON object can capture it with `"capture": "json"`; the object is merged into the environment's binding.
- `http`: a request. `url` is required; `method` defaults to GET, or POST when there is a `json` or `body`. `headers` and
  `json` (sent as JSON) are optional. `expect` lists the status codes that count as success. `capture` maps a binding key to a
  dotted path in the JSON answer (`{ "serverId": "server.id" }`).

Optional per provider: `vars` (constants under `{{vars.NAME}}`) and `onlineTimeoutMs` (how long `connect` waits for the
machine to come online).

## Templates

| Template | Value |
| --- | --- |
| `{{workerPath}}` | the absolute path of the worker file a machine receives |
| `{{root}}` | the folder that relative paths in the config start from (the OpenCode config folder) |
| `{{join}}` | the join string: single-use, valid 5 minutes. A boot script that runs later, or a second time, is refused |
| `{{name}}` | the environment's name |
| `{{vars.NAME}}` | a variable of the environment; a provider's variable of the same name is overridden by it |
| `{{env.NAME}}` | an environment variable of the process apex runs in |
| `{{binding.NAME}}` | a value an earlier step captured |
| `{{cred.NAME}}` | a stored secret, see below |

A template that is not set is an error, so a typo never becomes an empty argument. `{{name?}}` is empty instead when unset.

A captured value (`{{binding.…}}`) may use only letters, digits and `. : / @ - _` (1 to 256 characters); anything else is refused
before a command or URL is built from it.

## Capture the id of what you create

A step that creates a machine **must** capture the id it gets back into the binding, as the example below does with `serverId`.
The library keeps the binding in the state file after every step that captured something. If a later step fails, the id is what
lets `apex_machine_up` finish the machine or `apex_machine_destroy` release it. Without it a billed machine can be left behind.

## Secrets: `{{cred.NAME}}`

`{{cred.NAME}}` reads one entry of apex's credentials store, and only an entry that is an environment variable (`apex:env`). It is
read only while the store is unlocked. It never opens a dialog: when the store is locked or the name is not there, the step fails
and says so. Unlock the store, then run the step again.

A secret reaches a machine only when `cred.env.machines` lists that machine for those variables (global config only; see
[CRED.md](../../../docs/CRED.md)). Nothing is sent to a machine by default.

The password of the OpenCode server can use the same forms: a literal, `{ "env": "NAME" }`, `{ "file": "PATH" }` or
`{ "cred": "STORED-NAME" }`.

## Example: an existing host over ssh

This provider does not create anything: the host already exists, and its `vars.host` names it. Its `create` copies the worker and
joins it. The host must have a runtime the worker accepts (Node 22 or newer, or Bun; see the skill).

```jsonc
{
  "providers": {
    "ssh-vm": {
      "create": [
        { "exec": ["scp", "{{workerPath}}", "{{vars.host}}:apex-machine-worker.mjs"] },
        { "exec": ["ssh", "{{vars.host}}", "node", "apex-machine-worker.mjs", "join", "-"], "stdin": "{{join}}" }
      ],
      "connect": {
        "exec": ["ssh", "{{vars.host}}", "nohup node apex-machine-worker.mjs run --idle-exit 1200 >apex-machine-worker.log 2>&1 </dev/null &"]
      },
      "suspend": { "exec": ["ssh", "{{vars.host}}", "pkill -TERM -f 'apex-machine-worker.mjs run' || true"] },
      "destroy": { "exec": ["ssh", "{{vars.host}}", "pkill -TERM -f 'apex-machine-worker.mjs run' || true"] }
    }
  }
}
```

## Example: a machine created through an HTTP API

The provider makes a server, keeps its id, and powers it on and off. The API and its token are placeholders; the token comes from
the environment of the OpenCode server.

```jsonc
{
  "providers": {
    "cloud-api": {
      "vars": { "api": "https://api.example-cloud.com/v1" },
      "create": {
        "http": {
          "url": "{{vars.api}}/servers",
          "headers": { "authorization": "Bearer {{env.CLOUD_TOKEN}}" },
          "json": {
            "name": "{{name}}",
            "type": "cpu-16",
            "user_data": "#!/bin/sh\ncurl -fsSL https://example.com/apex-machine-worker.mjs -o /opt/apex-machine-worker.mjs\nnode /opt/apex-machine-worker.mjs up '{{join}}' --idle-exit 1200; poweroff\n"
          },
          "capture": { "serverId": "server.id" }
        }
      },
      "connect": {
        "http": {
          "method": "POST",
          "url": "{{vars.api}}/servers/{{binding.serverId}}/actions/poweron",
          "headers": { "authorization": "Bearer {{env.CLOUD_TOKEN}}" },
          "expect": [200, 201, 409]
        }
      },
      "suspend": {
        "http": {
          "method": "POST",
          "url": "{{vars.api}}/servers/{{binding.serverId}}/actions/poweroff",
          "headers": { "authorization": "Bearer {{env.CLOUD_TOKEN}}" }
        }
      },
      "destroy": {
        "http": {
          "method": "DELETE",
          "url": "{{vars.api}}/servers/{{binding.serverId}}",
          "headers": { "authorization": "Bearer {{env.CLOUD_TOKEN}}" },
          "expect": [200, 204, 404]
        }
      }
    }
  }
}
```

This example is for a host that cannot take a worker by SSH but can run a boot script. A boot script that carries `{{join}}` must
run once: it joins with a single-use string, so the second run is refused.

## What a provider cannot do

- It cannot start or stop the OpenCode server, or change apex's settings.
- It cannot read a value a machine has, except what its own steps print or answer.
- It cannot receive a stored secret unless `cred.env.machines` allows that machine.
- Its output and errors are redacted: a join string, a password or a binding value never reaches the model or a log.

Check a provider before you rely on it: `apex_machine_list` shows the environment, and `apex_machine_up` on a test machine shows
the phase and the error codes (see the skill).
