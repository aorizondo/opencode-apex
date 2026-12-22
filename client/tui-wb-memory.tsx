/** @jsxImportSource @opentui/solid */
/**
 * TUI memory tab of the workbench (WORKBENCH.md §3 W11): browse the wiki entries, edit and supersede them, restore an
 * earlier version, see usage (global or project), the recall effect with its interval, and label each recall delivery
 * relevant or not. Every text edit shows a diff first; update, supersede and restore ask for a confirmation.
 *
 *   - ↑↓ / j k move · enter actions for the entry · s scope (global, project) · f state · o sort · e effect · d days ·
 *     r reload · esc back (the page).
 *   - The apex-ui RPC is `memory.*` (core/wb-memory-rpc.ts). A failed call shows its message; nothing is guessed.
 *   - `memory.effect` metrics are null until the glue step wires real stats: the page then says "no data yet".
 *
 * The pure helpers (shapes, cycles, number text, labels, restore choices, the line diff, the row mark) live in
 * client/tui-wb-memory-format.ts and are tested by test/wb-memory-ui.test.ts.
 */

import { createSignal, For, Show } from "solid-js"
import { TextAttributes } from "@opentui/core"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"
import {
  diffLines,
  diffText,
  EFFECT_DAYS,
  intervalText,
  labelText,
  MEMORY_SORTS,
  MEMORY_STATES,
  metricText,
  nextOf,
  restoreChoices,
  rowLine,
  scopeNotice,
  type MemoryDetail,
  type MemoryEffect,
  type MemoryRow,
  type MemoryScope,
  type MemorySort,
  type MemoryState,
} from "./tui-wb-memory-format.js"

/** Reply of an apex-ui call; a rejected call becomes `{ error, code }`, never a throw. */
function reply(promise: unknown): Promise<Record<string, unknown>> {
  return Promise.resolve(promise as Promise<unknown>).then(
    (value) => (value && typeof value === "object" ? (value as Record<string, unknown>) : {}),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error), code: "rpc" }),
  )
}

const MEMORY_PAGE = 100

const failureOf = (out: Record<string, unknown>): string | undefined =>
  typeof out.error === "string" ? out.error : undefined

function Body(props: { host: WbTuiHost }) {
  const ctx = props.host.ctx
  const [scope, setScope] = createSignal<MemoryScope>("global")
  const [state, setState] = createSignal<MemoryState>("all")
  const [sort, setSort] = createSignal<MemorySort>("recent")
  const [rows, setRows] = createSignal<MemoryRow[]>([])
  /** Rows per page; `m` asks for another page (the list is never sent whole). */
  const [limit, setLimit] = createSignal(MEMORY_PAGE)
  const [total, setTotal] = createSignal(0)
  const [cursor, setCursor] = createSignal(0)
  const [detail, setDetail] = createSignal<MemoryDetail | undefined>(undefined)
  const [showEffect, setShowEffect] = createSignal(false)
  const [days, setDays] = createSignal(30)
  const [effect, setEffect] = createSignal<MemoryEffect | undefined>(undefined)
  const [notice, setNotice] = createSignal<string | undefined>(undefined)
  const [loadError, setLoadError] = createSignal<string | undefined>(undefined)

  const selected = (): MemoryRow | undefined => rows()[Math.min(cursor(), Math.max(rows().length - 1, 0))]

  const show = (message: string, variant: "info" | "success" | "warning" = "info") => {
    setNotice(message)
    ctx.ui.toast.show({ message, variant })
  }

  /** Reloads the list (and the open entry, if any), keeping the cursor on the same id when it is still listed. */
  const load = async (keepID?: string) => {
    const out = await reply(props.host.call("memory.list", { scope: scope(), state: state(), sort: sort(), limit: limit() }))
    const failure = failureOf(out)
    if (failure) {
      setRows([])
      setLoadError(failure)
      return
    }
    setLoadError(undefined)
    const list = (out.entries as MemoryRow[] | undefined) ?? []
    setRows(list)
    setTotal(typeof out.total === "number" ? out.total : list.length)
    const at = keepID ? list.findIndex((row) => row.id === keepID) : -1
    setCursor(at >= 0 ? at : 0)
    const scoped = scopeNotice(scope(), String(out.scopeApplied ?? "global"))
    setNotice(scoped)
    if (detail()) await openDetail(keepID ?? detail()!.id, false)
  }

  const openDetail = async (id: string, announce = true) => {
    const out = await reply(props.host.call("memory.get", { id }))
    const failure = failureOf(out)
    if (failure) return show(failure, "warning")
    setDetail(out.entry as MemoryDetail)
    if (announce) setNotice(undefined)
  }

  /** Writes a change: a finished one reloads the list on the entry's new id; a failure is shown and changes nothing. */
  const write = async (method: string, input: Record<string, unknown>, done: string) => {
    const out = await reply(props.host.call(method, input))
    const failure = failureOf(out)
    if (failure) return show(failure, "warning")
    show(done, "success")
    await load(typeof out.id === "string" ? out.id : undefined)
  }

  const editText = async () => {
    const current = detail()
    if (!current) return
    const text = await ctx.ui.dialog.prompt({
      title: `Edit · ${current.title}`,
      description: "The text of the entry. Its source tag is kept.",
      value: current.body,
    })
    if (text === undefined) return
    const before = current.body.split("\n")
    const after = text.split("\n")
    const sure = await ctx.ui.dialog.confirm({
      title: "Confirm the edit",
      message: `${diffText(diffLines(before, after))}\n\nNothing is written until you confirm.`,
      label: { confirm: "Confirm", cancel: "Cancel" },
    })
    if (sure !== true) return show("Edit cancelled.")
    await write("memory.update", { id: current.id, text }, "Entry edited. The earlier version can be restored.")
  }

  const supersedeEntry = async () => {
    const current = detail()
    if (!current) return
    const sure = await ctx.ui.dialog.confirm({
      title: "Supersede this entry?",
      message: `${current.title}\n\nRecall will never deliver it again. Restore undoes the mark.`,
      label: { confirm: "Supersede", cancel: "Cancel" },
    })
    if (sure !== true) return
    await write("memory.supersede", { id: current.id }, "Entry superseded.")
  }

  const restoreEntry = async () => {
    const current = detail()
    if (!current) return
    const choices = restoreChoices(current.versions)
    if (choices.length === 0) return show("No earlier version to restore.", "warning")
    const version = await ctx.ui.dialog.select<number>({
      title: `Restore · ${current.title}`,
      options: choices.map((index) => ({ title: `version ${index}`, value: index })),
    })
    if (version === undefined) return
    const sure = await ctx.ui.dialog.confirm({
      title: "Confirm the restore",
      message: `Restore version ${version}? The current text is kept as a new version, so this can be undone.`,
      label: { confirm: "Restore", cancel: "Cancel" },
    })
    if (sure !== true) return
    await write("memory.restore", { id: current.id, version }, `Restored version ${version}.`)
  }

  const labelDelivery = async () => {
    const current = detail()
    if (!current) return
    if (current.deliveries.length === 0) return show("This entry has no recorded delivery to label.", "warning")
    const pick = await ctx.ui.dialog.select<number>({
      title: `Label a delivery · ${current.title}`,
      options: current.deliveries.map((delivery, index) => ({
        title: `${new Date(delivery.deliveryAt).toLocaleString()} · ${delivery.sessionID.slice(0, 8)}`,
        value: index,
        description: labelText(delivery.label, delivery.labelSource),
      })),
    })
    if (pick === undefined) return
    const delivery = current.deliveries[pick]!
    const verdict = await ctx.ui.dialog.select<boolean>({
      title: "Was this recall relevant?",
      options: [
        { title: "Relevant", value: true },
        { title: "Not relevant", value: false },
      ],
    })
    if (verdict === undefined) return
    const out = await reply(
      props.host.call("memory.label", { deliveryAt: delivery.deliveryAt, sessionID: delivery.sessionID, id: current.id, relevant: verdict }),
    )
    const failure = failureOf(out)
    if (failure) return show(failure, "warning")
    show("Label saved.", "success")
    await openDetail(current.id, false)
  }

  const actions = async () => {
    const current = detail()
    if (!current) return
    const pick = await ctx.ui.dialog.select<string>({
      title: current.title,
      options: [
        { title: "Edit text", value: "edit" },
        { title: "Supersede", value: "supersede" },
        { title: "Restore an earlier version", value: "restore" },
        { title: "Label a delivery", value: "label" },
        { title: "Close", value: "close" },
      ],
    })
    if (pick === "edit") return editText()
    if (pick === "supersede") return supersedeEntry()
    if (pick === "restore") return restoreEntry()
    if (pick === "label") return labelDelivery()
    if (pick === "close") setDetail(undefined)
  }

  const openSelected = async () => {
    const row = selected()
    if (row) await openDetail(row.id)
    if (detail()) await actions()
  }

  const loadEffect = async () => {
    const out = await reply(props.host.call("memory.effect", { days: days() }))
    const failure = failureOf(out)
    if (failure) return show(failure, "warning")
    setEffect(out as unknown as MemoryEffect)
  }

  const toggleEffect = () => {
    const next = !showEffect()
    setShowEffect(next)
    if (next) void loadEffect()
  }

  // The workbench events: memory.updated refreshes the view. The handler goes quiet once this body is gone.
  let alive = true
  props.host.onEvent((event) => {
    if (alive && event === "memory.updated") void load(detail()?.id)
  })

  // Keys live while the tab is shown: the layer goes with the component.
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      { bind: "up", title: "Previous entry", run: () => setCursor(Math.max(cursor() - 1, 0)) },
      { bind: "k", title: "Previous entry", run: () => setCursor(Math.max(cursor() - 1, 0)) },
      { bind: "down", title: "Next entry", run: () => setCursor(Math.min(cursor() + 1, rows().length - 1)) },
      { bind: "j", title: "Next entry", run: () => setCursor(Math.min(cursor() + 1, rows().length - 1)) },
      { bind: "return", title: "Entry actions", run: () => void openSelected() },
      {
        bind: "s",
        title: "Switch scope",
        run: () => {
          setScope(nextOf(["global", "project"] as MemoryScope[], scope()))
          void load()
        },
      },
      {
        bind: "f",
        title: "Next state filter",
        run: () => {
          setState(nextOf(MEMORY_STATES, state()))
          void load()
        },
      },
      {
        bind: "o",
        title: "Next sort",
        run: () => {
          setSort(nextOf(MEMORY_SORTS, sort()))
          void load()
        },
      },
      { bind: "e", title: "Toggle effect", run: () => toggleEffect() },
      {
        bind: "d",
        title: "Next effect window",
        run: () => {
          setDays(nextOf(EFFECT_DAYS, days()))
          if (showEffect()) void loadEffect()
        },
      },
      { bind: "r", title: "Reload", run: () => void load(detail()?.id) },
      {
        bind: "m",
        title: "More entries",
        run: () => {
          setLimit(limit() + MEMORY_PAGE)
          void load(detail()?.id)
        },
      },
    ],
  }))

  void load()

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.muted}>
        {`memory · ${scope()} · ${state()} · sort ${sort()} · ${rows().length} of ${total()} entries${showEffect() ? " · effect" : ""}`}
      </text>
      <Show when={loadError()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{loadError()}</text>
      </Show>
      <scrollbox flexGrow={1} minHeight={0} paddingTop={1}>
        <box flexDirection="column">
          <For each={rows()}>
            {(row, index) => (
              <text fg={index() === cursor() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}>
                {`${index() === cursor() ? "› " : "  "}${rowLine(row)}`}
              </text>
            )}
          </For>
        </box>
      </scrollbox>
      <Show when={detail()}>
        <box flexDirection="column" flexShrink={0} paddingTop={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
            {`${detail()!.title} · ${detail()!.versions} earlier version(s) · ${detail()!.deliveries.length} recent deliveries`}
          </text>
          <text fg={ctx.theme.text.muted}>{detail()!.body.split("\n").slice(0, 4).join("\n")}</text>
        </box>
      </Show>
      <Show when={showEffect()}>
        <box flexDirection="column" flexShrink={0} paddingTop={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>{`recall effect · last ${days()} days`}</text>
          <text fg={ctx.theme.text.muted}>
            {effect()
              ? `deliver: ${effect()!.arms.deliver.n} roots · tokens/step ${metricText(effect()!.arms.deliver.tokensPerStep)} · holdout: ${effect()!.arms.holdout.n} roots · tokens/step ${metricText(effect()!.arms.holdout.tokensPerStep)}\ndifference: ${intervalText(effect()!.ci.tokensPerStep)}`
              : "no data yet"}
          </text>
        </box>
      </Show>
      <Show when={notice()}>
        <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
          {notice()}
        </text>
      </Show>
      <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
        ↑↓ entry · enter actions · s scope · f state · o sort · e effect · d days · r reload
      </text>
    </box>
  )
}

/** The Memory tab. Its Body is a Solid component; the page passes its host. */
export const wbMemoryTuiTab: WbTuiTab = {
  id: "memory",
  title: "Memory",
  Body: (props) => <Body host={props.host} />,
}
