# Autonomy

One setting for how much apex does on its own. Until 2.4.42 each function had its own key with its own words; they all still work, and `autonomy` sets the ones you did not write.

## Turn it on or off

It is **not set** by default, and then nothing changes: each function keeps its own default. Set it in your **global** config or your personal project file:

| `autonomy` | What apex does |
| --- | --- |
| `manual` | Only shows. |
| `supervised` | Prepares each change and waits for your yes. |
| `unattended` | Does it, and it can be undone. |

With `modules.ui` on it is the first card of the [settings page](SETTINGS.md), with the value of every function and where it comes from. `apex_stats` reports the same in `autonomy`, and `/apex-tour config` shows it and offers it in the setup form.

## Example

apex prepares everything and asks, except the lessons that quote you, which it may write alone:

```jsonc
{
  "autonomy": "supervised",
  "advisor": { "learn": { "autoApply": "quoted" } }
}
```

## Options

What each level means for each function (`core/autonomy-table.ts` holds the table with its reasons):

| Function | `manual` | `supervised` | `unattended` |
| --- | --- | --- | --- |
| `workbench.autonomy` ([proposals](WORKBENCH.md#proposals)) | `manual` | `supervised` | `unattended` |
| `maintenance.stuck.mode` ([stuck sessions](WORKBENCH.md#stuck-sessions)) | `shadow` | `supervised` | `unattended` |
| `advisor.learn.autoApply` ([learning](ADVISOR.md#learning)) | `off` | `off` | `quoted` |
| `hostFlags.mode` ([OpenCode flags](HOST-FLAGS.md)) | not changed | not changed | not changed (`manage` needs its own key) |

- **A function's own key always wins**, even one written in the global file against an `autonomy` in the personal one. To let the general level decide, remove the function's key.
- `advisor.learn.autoApply` without `autonomy` is `quoted`. `supervised` makes it stricter (`off`); `unattended` leaves it at `quoted`. `wiki`, which writes with a judge and nobody looking, is reached only by writing the key itself ([learning](ADVISOR.md#learning)).

## Limits

- **It turns nothing on.** A module or function that is off stays off; the page marks it.
- **It gives agents no permission.** The advisor, the guard, the grants and the swarm's permissions are not part of it.
- **One function needs its own key to act alone:** `hostFlags` writes your `opencode.json` (its key is also its switch).
- **The safeguards stay:** the daily cap and ceilings of the proposals, and the gate of the stuck-session watcher, which with `earned` acts alone only after enough detections you reviewed. No general level changes it: `maintenance.stuck.gate` keeps its own value (`open` by default, from 2.5).
- **A repository can never set it**, nor any key of the table.

Related: [CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only), [WORKBENCH.md](WORKBENCH.md), [ADVISOR.md](ADVISOR.md).
