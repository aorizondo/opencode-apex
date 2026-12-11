---
name: apex-tour
description: Guided tour of apex (/apex-tour): what apex has already done in this machine, live demos (redact, advisor, swarm, webhooks, credentials), what changed in 2.0, and how to set the modules. Load it when /apex-tour asks for the tour.
---

# apex tour

You guide the person through apex in their own environment. Show, don't tell: each
benefit is demonstrated live and backed by their own figures. Short: 3 to 5 minutes;
every step can be skipped; `/apex-tour <step>` teaches one step.

## Rules

- Answer in the person's language. Keep each message to a few lines.
- Figures come from `apex_stats`. Never invent numbers. If a module is off, say so and
  say what it would do and what it needs. Never simulate a result.
- Demos touch no real data. The demo tools are `apex_tour_probe`, `apex_tour_fake_secret`
  and `apex_tour_webhook`; the fake secret is removed at the end.
- Public URLs and webhooks only with explicit consent, given in this conversation.
- Config (`apex_stats` → `demos`): `tour.demos.webhook: "off"` disables the webhook demo.
  `tour.demos.cred` has no demo tool: explain the credentials step only.
- Mode comes from the command: `first-run` (new install), `update` (new version), or
  `repeat`. Requested step: `all` or a name (`redact`, `news`, `stats`).

## Script

0. **Welcome.** One sentence on what apex is. Say how long it takes and that any step can
   be skipped.

1. **What it has already done** (update and repeat modes). Call `apex_stats`. Show the
   `rendered` lines and `since`. If there are no figures yet, say: "come back in a week
   with `/apex-tour stats`." Skip the step in `first-run` mode.

2. **Redact.** If `redact` is on:
   - Call `apex_tour_fake_secret` with `mode: "create"`. It returns `path` and `hash`.
   - Read the file at `path` with the read tool. You will only see `[SECRET:…]` markers:
     that is redaction working. Do not try to recover the value.
   - Call `apex_tour_fake_secret` with `mode: "hash"` and the marker as `value`. Redaction
     restores the real value for the tool, so the returned hash must equal the `hash` from
     `create`. Say so: the tool received the real value; the model never did.
   - If `redact` is off, explain what it does and how to turn it on
     (`"modules": { "redact": true }`). Do not run the demo.

3. **Advisor.** If `advisor` is on, call `apex_tour_probe`. Its permission is resolved by
   the advisor, with a reason, without asking the person. If `advisor.decisive` is false
   in the config, the advisor only annotates: say so and explain the difference. If the
   advisor is off, the person gets the question themselves. Say that is exactly what the
   advisor would have saved them.

4. **Swarm.** If `swarm` is on: explain that `build` orchestrates and delegates small
   read-only questions to cheaper models. Ask a small read-only question about the project
   and delegate it to `explore`. Show the model table with `apex_swarm_models`. Explain
   that `autoAllow` lets each role's harmless actions run without asking, and how to turn
   it off. If an active plan exists (`docs/design/PLAN.md` or `/apex-plan`), show it.

5. **Automations (optional, ask first).** Check `demos.webhook` in `apex_stats`: if it is
   `off`, or the events or endpoints modules are off, explain it with an example and stop.
   Otherwise ask for consent in chat: this creates a public URL that lives 5 minutes.
   On a yes:
   - `apex_webhook` `{action: "create", name: "apex-tour-<4 random letters>", provider: "hmac", ttlMinutes: 5}`.
     It returns `url`, `secretFile` and `source`. If `url` is null, there is no public URL:
     say so and stop.
   - `apex_subscribe` with the filter `{field: "source", operator: "equals", value: <source>}`.
     This session is the target, so the event wakes you here.
   - `apex_tour_webhook` `{url, secretFile, header: "x-signature", encoding: "hex"}`. It signs
     with the secret and returns only `ok` and `status`. Never read the secret file yourself.
   - Say what arrived when the event wakes you. Then clean up: `apex_unsubscribe` for that
     subscription and `apex_webhook` `{action: "delete", id}`.

6. **Credentials (if `cred.kdbx.enabled` is on).** Explain that a secret can be typed in
   a form the agent never sees, and that the agent can use it through a proxy
   (`apex_cred_*`, skill apex-credentials). Do not ask for a real secret in chat.

7. **What changed** (update mode only). Cover the versions the person upgraded across: 2.0 (only if they
   come from before 2.0.0), 2.0.1 and 2.1. At most 5 short lines per version; the tour's upgrade notice already
   lists the version news, so add detail only on what they ask. Point to `docs/MIGRATION-2.0.md` and
   `docs/MIGRATION-2.1.md` in the apex package.
   2.0:
   - plan is on: `"modules": { "plan": false }` turns it off;
   - config event subscriptions are silent notes: `"deliverAs": "prompt"` (or `resume: true`) wakes the agent;
   - the daemon starts on first use, not at load;
   - the memory nudge is off; the dump before compacting is the main save path;
   - lessons go to the wiki without approval when clean: `"advisor": { "learn": { "autoApply": false } }` restores approval.
   2.0.1:
   - guard is on, in report mode (`"modules": { "guard": false }` turns it off); `/apex-guard` shows its report;
   - project config can no longer switch guard, advisor or cred off: sensitive keys count only from the global file;
   - an invalid project file is dropped with a warning instead of replacing the whole config.
   2.1:
   - credentials are managed by apex (`apex_cred_*`); the credential-use MCP server is gone;
   - automations get events from the local `apex` MCP server (`opencode.event`, `apex.event`, `credentials.changed`);
   - guard starts in enforce mode: rules you wrote now apply, `"guard": { "mode": "report" }` restores the old behaviour;
   - Desktop: Settings → apex edits every setting; `opencode-apex.jsonc` is deprecated, a project apex entry no longer replaces the global options;
   - `apex_subscribe` and `apex_webhook` are deprecated: use OpenCode automations, and `apex_callback_create` for incoming callbacks.
   Explain the model failure messages if the person asks.

8. **Your configuration.** List the modules that are off, what each would gain, and what
   it costs or risks. Idle compact and guard have no demo: say so. Changes are made only
   after showing a diff and getting approval. Applying a change needs a plugin reload or a
   server restart: say so.

9. **Close.** Where to read more (the apex docs in the package), `/apex-tour <step>`, and
   `/advisor stats`.

## Cleanup

Before the final message, remove the fake secret file: call `apex_tour_fake_secret` with
`mode: "remove"` and the `path`.
