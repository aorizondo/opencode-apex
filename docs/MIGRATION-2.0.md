# Migrating from 1.6 to 2.0

Coming from apex 1.6: what to check. If you accept the new defaults, nothing needs editing. Keys go in the apex options of `opencode.json` (see [CONFIG.md](CONFIG.md)).

## Do this

- **Move sensitive settings to the global config.** Guard, advisor, redact, cred, tempAccess, endpoints, events server and tools, grants, extras and browser connection settings count only from the global config. In a repository file they are ignored, with a warning that names each key. The full list is in [CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only).
- **Stop calling `apex_advisor_propose`.** The tool is gone and no setting brings it back. The librarian extracts learnings in one pass.
- **Event subscriptions now deliver silently.** `events.subscriptions[].deliverAs` defaults to `"synthetic"`. To wake the agent, set `"deliverAs": "prompt"` or `"resume": true` per subscription. (Subscriptions are deprecated: use [automations](AUTOMATIONS.md).)
- **Start the daemon once on a fresh machine.** It starts on first use (a tunnel, a webhook, `apex_daemon`), not when the plugin loads. Event automations need it running: call `apex_daemon({"action": "status"})` once.
- **Rename two tour commands.** `/apex-tour novedades` is `/apex-tour news`, and `/apex-tour cifras` is `/apex-tour stats`. The Spanish names still work.

## Behaviour changes you can undo

| Change in 2.0 | Restore the 1.6 behaviour |
| --- | --- |
| Lessons and corrections with no entity or skill target are written to the wiki without approval (when the scanner raises no warning and redaction is active) | `"advisor": { "learn": { "autoApply": "off" } }`: everything waits in `/learn-pending` |
| A wake note and its turn leave the model context once they end | `"notes": { "ephemeral": false }` |
| `advisor.feed.maxPermissionChars` is `1500` (was `3000`) | `"advisor": { "feed": { "maxPermissionChars": 3000 } }` |
| `advisor.conversationMessages` is `4` (was `10`) | `"advisor": { "conversationMessages": 10 }` |
| The memory nudge (off by default; `advisor.learn.nudge.enabled`) used 15 turns, 20 tool calls, 30 minutes; it now uses 60, 400 and 240 | `"advisor": { "learn": { "nudge": { "enabled": true, "maxTurns": 15, "maxToolCalls": 20, "cooldownMinutes": 30 } } }` |
| `advisor.librarian.rotateAfterPasses` is `20` | `"advisor": { "librarian": { "rotateAfterPasses": 0 } }` (never rotate) |
| `modules.plan` is on (was off) | `"modules": { "plan": false }` |

The advisor's decision cache is now per root session: an allow you give in one session is not reused in another, and verdicts cached by 1.6 are not reused. No setting restores the shared cache.
