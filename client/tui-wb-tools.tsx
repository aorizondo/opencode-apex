/**
 * TUI Tools tab of the workbench (WORKBENCH.md §2 usage.tools, §3 W9). One row per tool: calls, errors, policy blocks,
 * the error rate as a bar and a percentage, p50 and p95 duration. `d` switches the window (7 or 30 days).
 */
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { bar, cell, count, errorText, ms, pct, row, sparkline, windowLabel } from "./tui-wb-format.js"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"
import { LOCALE, say } from "./tui-wb-text.js"

interface ToolRow {
  tool: string
  calls: number
  errors: number
  policy: number
  errorRate: number
  ms: { p50: number | null; p95: number | null; total: number }
}

const WINDOWS = [7, 30] as const

function ToolsBody(props: { host: WbTuiHost }) {
  const { ctx } = props.host
  const [days, setDays] = createSignal<number>(WINDOWS[0])
  const [rows, setRows] = createSignal<ToolRow[]>([])
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [loaded, setLoaded] = createSignal(false)
  let alive = true

  const load = () => {
    void props.host.call("usage.tools", { days: days() }).then((out) => {
      if (!alive) return
      if (typeof out.error === "string") {
        setError(errorText(out))
        setRows([])
      } else {
        setError(undefined)
        setRows(Array.isArray(out.rows) ? (out.rows as ToolRow[]) : [])
      }
      setLoaded(true)
    })
  }

  const cycle = () => {
    setDays(days() === WINDOWS[0] ? WINDOWS[1] : WINDOWS[0])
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
    commands: [{ bind: "d", title: say(LOCALE, "tools.switch"), run: cycle }],
  }))

  // Columns: tool 20 · calls 8 · errors 7 · blocked 8 · error bar 8 + rate 4 (13 with its space) · median 7 · p95 7 = 70 cells + 6 spaces = 76.
  const header = () =>
    row([
      cell(say(LOCALE, "tools.tool"), 20),
      cell(say(LOCALE, "tools.calls"), 8, true),
      cell(say(LOCALE, "tools.errors"), 7, true),
      cell(say(LOCALE, "tools.blocked"), 8, true),
      cell(say(LOCALE, "tools.errorRate"), 13),
      cell(say(LOCALE, "tools.median"), 7, true),
      cell("p95", 7, true),
    ])

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {say(LOCALE, "tools.title", { period: windowLabel(days(), LOCALE) })}
      </text>
      <Show when={error()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{say(LOCALE, "tools.error", { error: error() ?? "" })}</text>
      </Show>
      <Show when={loaded() && !error() && rows().length === 0}>
        <text fg={ctx.theme.text.muted}>{say(LOCALE, "tools.empty")}</text>
      </Show>
      <Show when={rows().length > 0}>
        <text fg={ctx.theme.text.muted}>{header()}</text>
        <For each={rows()}>
          {(item) => (
            <text fg={ctx.theme.text.base}>
              {row([
                cell(item.tool, 20),
                cell(count(item.calls, LOCALE), 8, true),
                cell(count(item.errors, LOCALE), 7, true),
                cell(count(item.policy, LOCALE), 8, true),
                `${bar(item.errorRate, 8)} ${cell(pct(item.errorRate, LOCALE), 4, true)}`,
                cell(ms(item.ms.p50, LOCALE), 7, true),
                cell(ms(item.ms.p95, LOCALE), 7, true),
              ])}
            </text>
          )}
        </For>
        <text fg={ctx.theme.text.muted}>{say(LOCALE, "tools.spark", { spark: sparkline(rows().map((item) => item.calls)) })}</text>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        {say(LOCALE, "tools.foot")}
      </text>
    </box>
  )
}

export const wbToolsTuiTab: WbTuiTab = {
  id: "tools",
  title: say(LOCALE, "tab.tools"),
  Body: ToolsBody,
}
