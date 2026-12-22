/**
 * TUI Failures tab of the workbench (WORKBENCH.md §2 usage.failures, §3 W8/W9). Clusters of failed tool calls grouped by
 * instruction hash, agent or tool (`b` cycles). Each cluster shows its class, its count, the agents and tools it touched
 * and a sample message. Under `instruction`, a hash change shows the failure rate before and after it. Policy blocks are
 * counted apart from failures.
 */
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { TextAttributes } from "@opentui/core"
import type { FailureCluster, FailuresResult } from "../core/usage-failures.js"
import { cell, count, rateChange, row, sparkline, windowLabel } from "./tui-wb-format.js"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"

const GROUPS = ["instruction", "agent", "tool"] as const
const DAYS = 7

function FailuresBody(props: { host: WbTuiHost }) {
  const { ctx } = props.host
  const [group, setGroup] = createSignal<(typeof GROUPS)[number]>("instruction")
  const [result, setResult] = createSignal<FailuresResult | undefined>(undefined)
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [loaded, setLoaded] = createSignal(false)
  let alive = true

  const load = () => {
    void props.host.call("usage.failures", { days: DAYS, by: group() }).then((out) => {
      if (!alive) return
      if (typeof out.error === "string") {
        setError(`${out.error}${typeof out.code === "string" ? ` (${out.code})` : ""}`)
        setResult(undefined)
      } else {
        setError(undefined)
        setResult(out as unknown as FailuresResult)
      }
      setLoaded(true)
    })
  }

  const cycle = () => {
    const next = GROUPS[(GROUPS.indexOf(group()) + 1) % GROUPS.length] ?? GROUPS[0]
    setGroup(next)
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
    commands: [{ bind: "b", title: "Group by: instruction, agent or tool", run: cycle }],
  }))

  /** Two lines per cluster: the key line, then the sample (and the rate change when the group is an instruction hash). */
  const shown = () => (loaded() && !error() ? result() : undefined)
  const clusters = (): FailureCluster[] => shown()?.clusters ?? []

  const lines = (cluster: FailureCluster): string[] => {
    const who = [...cluster.agents, ...cluster.tools].join(", ") || "–"
    const head = row([cell(cluster.key, 16), cell(cluster.cls, 12), cell(count(cluster.n), 5, true), cell(who, 40)])
    const detail = cluster.instruction
      ? `  ${cluster.instruction.key} ${rateChange(cluster.instruction.rateBefore, cluster.instruction.rateAfter)}`
      : `  ${cluster.sample.msg60}`
    return [head, cell(detail, 78)]
  }

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {`Failures · last ${windowLabel(DAYS)} · by ${group()} · b switches grouping`}
      </text>
      <Show when={error()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{`could not read failures: ${error()}`}</text>
      </Show>
      <Show when={shown()}>
        <text fg={ctx.theme.text.muted}>
          {`${count(shown()?.failures)} failures of ${count(shown()?.calls)} calls · ${count(shown()?.policy)} policy · ${count(shown()?.aborted)} aborted`}
        </text>
        <Show when={clusters().length > 0} fallback={<text fg={ctx.theme.text.muted}>No failures in this window</text>}>
          <text fg={ctx.theme.text.muted}>{`${row([cell("key", 16), cell("class", 12), cell("n", 5, true), cell("agents / tools", 40)])} · n ${sparkline(clusters().map((c) => c.n))}`}</text>
          <For each={clusters()}>
            {(cluster) => (
              <box flexDirection="column" flexShrink={0}>
                <For each={lines(cluster)}>{(line) => <text fg={ctx.theme.text.base}>{line}</text>}</For>
              </box>
            )}
          </For>
        </Show>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        clusters by class; policy and aborted calls are not failures. Rates are k of n, never a ranking.
      </text>
    </box>
  )
}

export const wbFailuresTuiTab: WbTuiTab = {
  id: "failures",
  title: "Failures",
  Body: FailuresBody,
}
