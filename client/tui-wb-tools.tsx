/**
 * TUI Tools tab of the workbench (WORKBENCH.md §2 usage.tools, §3 W9). One row per tool: calls, errors, policy blocks,
 * the error rate as a bar and a percentage, p50 and p95 duration. `d` switches the window (7 or 30 days).
 */
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { bar, cell, count, ms, pct, row, sparkline, windowLabel } from "./tui-wb-format.js"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"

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
        setError(`${out.error}${typeof out.code === "string" ? ` (${out.code})` : ""}`)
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
    commands: [{ bind: "d", title: "Switch window: 7 or 30 days", run: cycle }],
  }))

  // Columns: tool 22 · calls 6 · errors 6 · policy 6 · error bar 8 · rate 4 · p50 6 · p95 6 = 64 cells + 7 spaces = 71.
  const header = () =>
    row([cell("tool", 22), cell("calls", 6, true), cell("errors", 6, true), cell("policy", 6, true), cell("error rate", 8), cell("", 4), cell("p50", 6, true), cell("p95", 6, true)])

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {`Tools · last ${windowLabel(days())} · d switches window`}
      </text>
      <Show when={error()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{`could not read tools: ${error()}`}</text>
      </Show>
      <Show when={loaded() && !error() && rows().length === 0}>
        <text fg={ctx.theme.text.muted}>No tool calls in this window</text>
      </Show>
      <Show when={rows().length > 0}>
        <text fg={ctx.theme.text.muted}>{header()}</text>
        <For each={rows()}>
          {(item) => (
            <text fg={ctx.theme.text.base}>
              {row([
                cell(item.tool, 22),
                cell(count(item.calls), 6, true),
                cell(count(item.errors), 6, true),
                cell(count(item.policy), 6, true),
                bar(item.errorRate, 8),
                cell(pct(item.errorRate), 4, true),
                cell(ms(item.ms.p50), 6, true),
                cell(ms(item.ms.p95), 6, true),
              ])}
            </text>
          )}
        </For>
        <text fg={ctx.theme.text.muted}>{`calls per tool ${sparkline(rows().map((item) => item.calls))}`}</text>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        error rate counts tool, env, provider and other errors; policy blocks are shown apart. █ errors, ░ the rest.
      </text>
    </box>
  )
}

export const wbToolsTuiTab: WbTuiTab = {
  id: "tools",
  title: "Tools",
  Body: ToolsBody,
}
