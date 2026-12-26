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
import { formatDateTime, formatNumber, sayCount } from "../gui/i18n.js"
import { LOCALE, say } from "./tui-wb-text.js"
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
    const scoped = scopeNotice(scope(), String(out.scopeApplied ?? "global"), LOCALE)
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
      title: say(LOCALE, "memory.editTitle", { title: current.title }),
      description: say(LOCALE, "memory.editHelp"),
      value: current.body,
    })
    if (text === undefined) return
    const before = current.body.split("\n")
    const after = text.split("\n")
    const sure = await ctx.ui.dialog.confirm({
      title: say(LOCALE, "memory.editConfirmTitle"),
      message: `${diffText(diffLines(before, after))}\n\n${say(LOCALE, "memory.confirmNote")}`,
      label: { confirm: say(LOCALE, "memory.confirm"), cancel: say(LOCALE, "memory.cancel") },
    })
    if (sure !== true) return show(say(LOCALE, "memory.editCancelled"))
    await write("memory.update", { id: current.id, text }, say(LOCALE, "memory.edited"))
  }

  const supersedeEntry = async () => {
    const current = detail()
    if (!current) return
    const sure = await ctx.ui.dialog.confirm({
      title: say(LOCALE, "memory.replaceTitle"),
      message: `${current.title}\n\n${say(LOCALE, "memory.replaceNote")}`,
      label: { confirm: say(LOCALE, "memory.replace"), cancel: say(LOCALE, "memory.cancel") },
    })
    if (sure !== true) return
    await write("memory.supersede", { id: current.id }, say(LOCALE, "memory.replaced"))
  }

  const restoreEntry = async () => {
    const current = detail()
    if (!current) return
    const choices = restoreChoices(current.versions)
    if (choices.length === 0) return show(say(LOCALE, "memory.noVersions"), "warning")
    const version = await ctx.ui.dialog.select<number>({
      title: say(LOCALE, "memory.restoreTitle", { title: current.title }),
      options: choices.map((index) => ({ title: say(LOCALE, "memory.version", { n: index }), value: index })),
    })
    if (version === undefined) return
    const sure = await ctx.ui.dialog.confirm({
      title: say(LOCALE, "memory.restoreConfirmTitle"),
      message: say(LOCALE, "memory.restoreNote", { n: version }),
      label: { confirm: say(LOCALE, "memory.restore"), cancel: say(LOCALE, "memory.cancel") },
    })
    if (sure !== true) return
    await write("memory.restore", { id: current.id, version }, say(LOCALE, "memory.restored", { n: version }))
  }

  const labelDelivery = async () => {
    const current = detail()
    if (!current) return
    if (current.deliveries.length === 0) return show(say(LOCALE, "memory.noRecalls"), "warning")
    const pick = await ctx.ui.dialog.select<number>({
      title: say(LOCALE, "memory.rateTitle", { title: current.title }),
      options: current.deliveries.map((delivery, index) => ({
        title: `${formatDateTime(LOCALE, delivery.deliveryAt)} · ${delivery.sessionID.slice(0, 8)}`,
        value: index,
        description: labelText(delivery.label, delivery.labelSource, LOCALE),
      })),
    })
    if (pick === undefined) return
    const delivery = current.deliveries[pick]!
    const verdict = await ctx.ui.dialog.select<boolean>({
      title: say(LOCALE, "memory.relevantTitle"),
      options: [
        { title: say(LOCALE, "memory.relevant"), value: true },
        { title: say(LOCALE, "memory.notRelevant"), value: false },
      ],
    })
    if (verdict === undefined) return
    const out = await reply(
      props.host.call("memory.label", { deliveryAt: delivery.deliveryAt, sessionID: delivery.sessionID, id: current.id, relevant: verdict }),
    )
    const failure = failureOf(out)
    if (failure) return show(failure, "warning")
    show(say(LOCALE, "memory.rated"), "success")
    await openDetail(current.id, false)
  }

  const actions = async () => {
    const current = detail()
    if (!current) return
    const pick = await ctx.ui.dialog.select<string>({
      title: current.title,
      options: [
        { title: say(LOCALE, "memory.act.edit"), value: "edit" },
        { title: say(LOCALE, "memory.act.replace"), value: "supersede" },
        { title: say(LOCALE, "memory.act.restore"), value: "restore" },
        { title: say(LOCALE, "memory.act.rate"), value: "label" },
        { title: say(LOCALE, "memory.act.close"), value: "close" },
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
      { bind: "up", title: say(LOCALE, "memory.keyPrev"), run: () => setCursor(Math.max(cursor() - 1, 0)) },
      { bind: "k", title: say(LOCALE, "memory.keyPrev"), run: () => setCursor(Math.max(cursor() - 1, 0)) },
      { bind: "down", title: say(LOCALE, "memory.keyNext"), run: () => setCursor(Math.min(cursor() + 1, rows().length - 1)) },
      { bind: "j", title: say(LOCALE, "memory.keyNext"), run: () => setCursor(Math.min(cursor() + 1, rows().length - 1)) },
      { bind: "return", title: say(LOCALE, "memory.keyActions"), run: () => void openSelected() },
      {
        bind: "s",
        title: say(LOCALE, "memory.keyScope"),
        run: () => {
          setScope(nextOf(["global", "project"] as MemoryScope[], scope()))
          void load()
        },
      },
      {
        bind: "f",
        title: say(LOCALE, "memory.keyState"),
        run: () => {
          setState(nextOf(MEMORY_STATES, state()))
          void load()
        },
      },
      {
        bind: "o",
        title: say(LOCALE, "memory.keySort"),
        run: () => {
          setSort(nextOf(MEMORY_SORTS, sort()))
          void load()
        },
      },
      { bind: "e", title: say(LOCALE, "memory.keyEffect"), run: () => toggleEffect() },
      {
        bind: "d",
        title: say(LOCALE, "memory.keyDays"),
        run: () => {
          setDays(nextOf(EFFECT_DAYS, days()))
          if (showEffect()) void loadEffect()
        },
      },
      { bind: "r", title: say(LOCALE, "memory.keyReload"), run: () => void load(detail()?.id) },
      {
        bind: "m",
        title: say(LOCALE, "memory.keyMore"),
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
        {`${say(LOCALE, "memory.head", {
          scope: say(LOCALE, `scope.${scope()}`),
          state: say(LOCALE, `memory.state.${state()}` as Parameters<typeof say>[1]),
          sort: say(LOCALE, `memory.sort.${sort()}` as Parameters<typeof say>[1]),
          shown: sayCount(say, LOCALE, "memory.shown", total(), { shown: formatNumber(LOCALE, rows().length) }),
        })}${showEffect() ? ` · ${say(LOCALE, "memory.effectOn")}` : ""}`}
      </text>
      <Show when={loadError()}>
        <text fg={ctx.theme.text.feedback.warning.base}>{loadError()}</text>
      </Show>
      <scrollbox flexGrow={1} minHeight={0} paddingTop={1}>
        <box flexDirection="column">
          <For each={rows()}>
            {(row, index) => (
              <text fg={index() === cursor() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}>
                {`${index() === cursor() ? "› " : "  "}${rowLine(row, LOCALE)}`}
              </text>
            )}
          </For>
        </box>
      </scrollbox>
      <Show when={detail()}>
        <box flexDirection="column" flexShrink={0} paddingTop={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
            {`${detail()!.title} · ${sayCount(say, LOCALE, "memory.detail.versions", detail()!.versions)} · ${sayCount(say, LOCALE, "memory.detail.recalls", detail()!.deliveries.length)}`}
          </text>
          <text fg={ctx.theme.text.muted}>{detail()!.body.split("\n").slice(0, 4).join("\n")}</text>
        </box>
      </Show>
      <Show when={showEffect()}>
        <box flexDirection="column" flexShrink={0} paddingTop={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>{say(LOCALE, "memory.effect.title", { period: sayCount(say, LOCALE, "last", days()) })}</text>
          <text fg={ctx.theme.text.muted}>
            {effect()
              ? `${say(LOCALE, "memory.effect.with", { sessions: sayCount(say, LOCALE, "memory.effect.sessions", effect()!.arms.deliver.n), tokens: metricText(effect()!.arms.deliver.tokensPerStep, 1, LOCALE) })}\n${say(LOCALE, "memory.effect.without", { sessions: sayCount(say, LOCALE, "memory.effect.sessions", effect()!.arms.holdout.n), tokens: metricText(effect()!.arms.holdout.tokensPerStep, 1, LOCALE) })}\n${say(LOCALE, "memory.effect.diff", { interval: intervalText(effect()!.ci.tokensPerStep, LOCALE) })}`
              : say(LOCALE, "noData")}
          </text>
        </box>
      </Show>
      <Show when={notice()}>
        <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
          {notice()}
        </text>
      </Show>
      <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
        {say(LOCALE, "memory.hint")}
      </text>
    </box>
  )
}

/** The Memory tab. Its Body is a Solid component; the page passes its host. */
export const wbMemoryTuiTab: WbTuiTab = {
  id: "memory",
  title: say(LOCALE, "tab.memory"),
  Body: (props) => <Body host={props.host} />,
}
