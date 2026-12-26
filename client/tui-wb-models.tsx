/**
 * TUI Models tab of the workbench (WORKBENCH.md §2 usage.models, §3 W9). One row per model and variant: steps, first-try
 * k of n with its interval, a bar of the first-try rate, p50 step time, cost. `d` switches the window (7 or 30 days).
 * Rows keep the order the store gives them; nothing here names a best model (risk 4).
 */
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { TextAttributes } from "@opentui/core"
import type { ModelRow } from "../core/usage-query.js"
import { bar, cell, count, errorText, kOfN, ms, row, sparkline, usd, windowLabel } from "./tui-wb-format.js"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"
import { LOCALE, say } from "./tui-wb-text.js"

const WINDOWS = [7, 30] as const

function ModelsBody(props: { host: WbTuiHost }) {
  const { ctx } = props.host
  const [days, setDays] = createSignal<number>(WINDOWS[0])
  const [rows, setRows] = createSignal<ModelRow[]>([])
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [loaded, setLoaded] = createSignal(false)
  let alive = true

  const load = () => {
    void props.host.call("usage.models", { days: days(), by: ["model", "variant"] }).then((out) => {
      if (!alive) return
      if (typeof out.error === "string") {
        setError(errorText(out))
        setRows([])
      } else {
        setError(undefined)
        setRows(Array.isArray(out.rows) ? (out.rows as ModelRow[]) : [])
      }
      setLoaded(true)
    })
  }

  const cycle = () => {
    const next = WINDOWS[(WINDOWS.indexOf(days() as (typeof WINDOWS)[number]) + 1) % WINDOWS.length] ?? WINDOWS[0]
    setDays(next)
    load()
  }

  onMount(load)
  props.host.onEvent((event) => {
    if (event === "usage.updated") load()
  })
  onCleanup(() => {
    alive = false
  })

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [{ bind: "d", title: say(LOCALE, "models.switch"), run: cycle }],
  }))

  // Columns: model 16 · variant 8 · steps 5 · bar 6 · first try 19 · median 7 · cost 7 = 68 cells + 6 spaces = 74, so 80 columns fit.
  const header = () =>
    row([
      cell(say(LOCALE, "models.model"), 16),
      cell(say(LOCALE, "models.variant"), 8),
      cell(say(LOCALE, "models.steps"), 5, true),
      cell(say(LOCALE, "models.rate"), 6),
      cell(say(LOCALE, "models.firstTry"), 19),
      cell(say(LOCALE, "models.median"), 7, true),
      cell(say(LOCALE, "models.cost"), 7, true),
    ])

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {say(LOCALE, "models.title", { period: windowLabel(days(), LOCALE) })}
      </text>
      <Show when={error()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{say(LOCALE, "models.error", { error: error() ?? "" })}</text>
      </Show>
      <Show when={loaded() && !error() && rows().length === 0}>
        <text fg={ctx.theme.text.muted}>{say(LOCALE, "models.empty")}</text>
      </Show>
      <Show when={rows().length > 0}>
        <text fg={ctx.theme.text.muted}>{header()}</text>
        <For each={rows()}>
          {(item) => (
            <text fg={ctx.theme.text.base}>
              {row([
                cell(item.model, 16),
                cell(item.variant, 8),
                cell(count(item.steps, LOCALE), 5, true),
                bar(item.firstTry.n > 0 ? item.firstTry.k / item.firstTry.n : null, 6),
                cell(kOfN(item.firstTry.k, item.firstTry.n, item.firstTry.lo, item.firstTry.hi, LOCALE), 19),
                cell(ms(item.stepMs.p50, LOCALE), 7, true),
                cell(usd(item.costUSD, LOCALE), 7, true),
              ])}
            </text>
          )}
        </For>
        <text fg={ctx.theme.text.muted}>
          {say(LOCALE, "models.spark", { spark: sparkline(rows().map((item) => item.stepMs.p50)), tokens: count(rows().reduce((sum, item) => sum + item.tokens.total, 0), LOCALE) })}
        </text>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        {say(LOCALE, "models.foot")}
      </text>
    </box>
  )
}

export const wbModelsTuiTab: WbTuiTab = {
  id: "models",
  title: say(LOCALE, "tab.models"),
  Body: ModelsBody,
}
