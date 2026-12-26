/**
 * Memory tab of the Desktop workbench (WORKBENCH.md §3 W11): browse the wiki entries, edit, supersede and restore them,
 * see usage (global or project), the recall effect with its interval, and label each recall delivery relevant or not.
 *
 *   - Lists come from `memory.list`; an entry's body, versions and recent deliveries from `memory.get`; the effect from
 *     `memory.effect`. Writes go through `memory.update`, `memory.supersede`, `memory.restore` and `memory.label`.
 *   - Update, supersede and restore ask for a confirmation in the entry's card; an edit shows the text before and after.
 *   - `memory.updated` (a server event) reloads the list and the open entry.
 *   - Metrics the backend sends as null show "no data yet", never zeros.
 *   - The text editor comes from `host.editor` when the panel supplies one. Without it, editing says so.
 *   - Words come from gui/wb-memory-text.ts in the window's language; dates and numbers go through gui/i18n.ts.
 *   - Nothing is read until the tab is shown (`show`), and only while it is shown (`onEvent`).
 *
 * Desktop loads gui/ as-is (gui/README.md): the shapes below are declared here, and the only import is gui/wb-tab.ts.
 */
import ui from "@opencode/ui"
import { formatDateTime, formatNumber, sayCount } from "./i18n"
import { say, type MemoryKey } from "./wb-memory-text"
import type { Editor, WbNode, WbTab, WbTabHost } from "./wb-tab"

type Obj = Record<string, unknown>
type ScopeId = "global" | "project"
type StateId = "all" | "active" | "superseded" | "stale"
type SortId = "recent" | "deliveries" | "title"


interface Row {
  id: string
  title: string
  source: string
  kind: string
  deliveries: number
  lastDelivered: number | null
  superseded?: string
  stale: boolean
  chars: number
  at: number
}

interface Delivery {
  deliveryAt: number
  sessionID: string
  label: boolean | null
  labelSource: "person" | "judge" | null
}

interface Detail extends Omit<Row, "deliveries"> {
  body: string
  versions: number
  deliveries: Delivery[]
}

interface Arm {
  n: number
  withStats: number
  stepsToIdle: number | null
  tokensPerStep: number | null
  toolErrRate: number | null
  corrections: number | null
}

interface Effect {
  arms: { deliver: Arm; holdout: Arm }
  ci: { tokensPerStep: { diff: number; lo: number; hi: number } | null }
  perEntry: { id: string; deliveries: number; roots: number }[]
}

/** A write waiting for its confirmation in the card. The edit keeps the text it previews. */
type Pending = { kind: "update"; text: string } | { kind: "supersede" } | { kind: "restore"; version: number }

const SCOPES: ScopeId[] = ["global", "project"]
const STATES: StateId[] = ["all", "active", "superseded", "stale"]
const SORTS: SortId[] = ["recent", "deliveries", "title"]
const DAYS = [7, 30, 90] as const
/** Rows per page of the list; "Load more" asks for another page. The whole wiki is never sent or built at once. */
const PAGE = 100
/** Longest title a list row shapes; the full title stays in the row's tooltip. */
const TITLE_MAX = 120

// One tab instance per window: its state lives here, and mount() resets what must not outlive the switch.
let hostRef: WbTabHost | undefined
let textEditor: Editor | undefined
let scope: ScopeId = "global"
let state: StateId = "all"
let sort: SortId = "recent"
let days: number = 30
let rows: Row[] = []
let total = 0
let limit = PAGE
let selectedID: string | undefined
let detail: Detail | undefined
let showEffect = false
let effect: Effect | undefined
let notice: string | undefined
let loadError: string | undefined
let pending: Pending | undefined
let editing = false

/** A sentence of the catalogue in the window's language (the last host the panel gave this tab). */
function t(key: MemoryKey, vars?: Record<string, string | number>): string {
  return say(hostRef?.locale(), key, vars)
}

function tn(key: string, count: number, vars?: Record<string, string | number>): string {
  return sayCount(say, hostRef?.locale(), key, count, vars)
}

const num = (value: number, options?: Intl.NumberFormatOptions): string => formatNumber(hostRef?.locale(), value, options)

const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

/** A call's reply, or `{ error }`. The host resolves to undefined when the window shows no session. */
async function call(method: string, input: Obj = {}): Promise<Obj> {
  const host = hostRef
  if (!host) return { error: t("error.notMounted") }
  const out = await host.call(method, input)
  if (!isObj(out)) return { error: t("error.noSession") }
  return out
}

const failureOf = (out: Obj): string | undefined => (typeof out.error === "string" ? out.error : undefined)

function redraw(): void {
  hostRef?.redraw()
}

async function load(keepID?: string): Promise<void> {
  const out = await call("memory.list", { scope, state, sort, limit })
  const failure = failureOf(out)
  if (failure) {
    rows = []
    total = 0
    loadError = failure
  } else {
    loadError = undefined
    rows = (out.entries as Row[] | undefined) ?? []
    total = typeof out.total === "number" ? out.total : rows.length
    const applied = String(out.scopeApplied ?? "global")
    notice = scope === "project" && applied !== "project" ? t("notice.projectNotSplit") : undefined
    const keep = keepID ?? selectedID
    selectedID = keep !== undefined && rows.some((row) => row.id === keep) ? keep : rows[0]?.id
  }
  if (selectedID !== undefined) await openDetail(selectedID, false)
  else detail = undefined
  redraw()
}

async function openDetail(id: string, announce = true): Promise<void> {
  const out = await call("memory.get", { id })
  const failure = failureOf(out)
  if (failure) {
    if (announce) notice = failure
    detail = undefined
  } else {
    detail = out.entry as Detail
    selectedID = id
    if (announce) notice = undefined
  }
  redraw()
}

/** A write's reply: a failure is shown and changes nothing; a done write reloads on the entry's new id. */
async function write(method: string, input: Obj, done: string): Promise<void> {
  const out = await call(method, input)
  const failure = failureOf(out)
  if (failure) {
    notice = failure
    return redraw()
  }
  pending = undefined
  editing = false
  notice = done
  await load(typeof out.id === "string" ? out.id : undefined)
}

function beginUpdate(): void {
  if (!detail) return
  if (!textEditor) {
    notice = t("notice.noEditor")
    return redraw()
  }
  textEditor.SetText(detail.body)
  editing = true
  pending = undefined
  notice = undefined
  redraw()
}

function previewUpdate(): void {
  if (!detail || !textEditor) return
  const text = textEditor.Text()
  if (text.trim() === "") {
    notice = t("notice.empty")
    return redraw()
  }
  pending = { kind: "update", text }
  redraw()
}

async function confirmPending(): Promise<void> {
  const current = pending
  const target = detail
  if (!current || !target) return
  if (current.kind === "update") return write("memory.update", { id: target.id, text: current.text }, t("notice.edited"))
  if (current.kind === "supersede") return write("memory.supersede", { id: target.id }, t("notice.superseded"))
  return write("memory.restore", { id: target.id, version: current.version }, t("notice.restored", { version: current.version }))
}

function cancelPending(): void {
  pending = undefined
  editing = false
  notice = undefined
  redraw()
}

async function label(index: number, relevant: boolean): Promise<void> {
  const target = detail
  const delivery = target?.deliveries[index]
  if (!target || !delivery) return
  const out = await call("memory.label", { deliveryAt: delivery.deliveryAt, sessionID: delivery.sessionID, id: target.id, relevant })
  const failure = failureOf(out)
  notice = failure ?? t("notice.rated")
  if (!failure) await openDetail(target.id, false)
  redraw()
}

async function loadEffect(): Promise<void> {
  const out = await call("memory.effect", { days })
  const failure = failureOf(out)
  if (failure) notice = failure
  else effect = out as unknown as Effect
  redraw()
}

/** A number as text: "no data yet" for null, which the backend sends until the stats are wired. */
function metric(value: number | null | undefined, digits = 1): string {
  return value === null || value === undefined ? t("effect.noData") : num(value, { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function intervalOf(ci: Effect["ci"]["tokensPerStep"]): string {
  if (!ci) return t("effect.noData")
  const one = { minimumFractionDigits: 1, maximumFractionDigits: 1 }
  return t("effect.interval", { diff: num(ci.diff, one), lo: num(ci.lo, one), hi: num(ci.hi, one) })
}

function labelOf(delivery: Delivery): string {
  if (delivery.label === null) return t("delivery.unrated")
  return t(delivery.label ? "delivery.relevant" : "delivery.notRelevant", { by: t(delivery.labelSource === "judge" ? "delivery.by.judge" : "delivery.by.person") })
}

function card(children: WbNode[]): WbNode {
  return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, children)
}

function row(item: Row): WbNode {
  const mark = item.superseded !== undefined ? "⊘ " : item.stale ? "◌ " : ""
  const hint = item.superseded !== undefined ? t("row.replacedHint") : item.stale ? t("row.outdatedHint") : ""
  const active = item.id === selectedID
  // Some titles are a whole log line (300+ characters). Shaping each one in full to truncate it blocked the window for
  // seconds with 100 rows, so the row gets a short cut and the tooltip keeps the full text.
  const title = item.title.length > TITLE_MAX ? `${item.title.slice(0, TITLE_MAX - 1)}…` : item.title
  return ui.col({ gap: 2, w: "full", key: item.id }, [
    ui.row({ gap: 8, align: "center" }, [
      ui.text(`${mark}${title}`, { size: 12, weight: active ? "semibold" : undefined, grow: 1, truncate: true, help: hint ? `${hint}\n${item.title}` : item.title }),
      ui.button({ text: t("row.details"), variant: active ? "neutral" : "ghost", size: "small", onPress: () => void openDetail(item.id) }),
    ]),
    ui.text(tn("row.used", item.deliveries), { size: 11, color: "text-weak" }),
  ])
}

function effectCard(): WbNode {
  const children: WbNode[] = [
    ui.row({ gap: 8, align: "center", wrap: true }, [
      ui.text(t("effect.title"), { weight: "semibold" }),
      ui.segmented({
        key: "days",
        items: DAYS.map((value) => ({ id: String(value), label: tn("days", value) })),
        value: String(days),
        onChange: (event) => {
          days = Number(event.value) || 30
          void loadEffect()
        },
      }),
    ]),
  ]
  if (!effect) return ui.col({ gap: 8 }, [...children, ui.text(t("effect.noData"), { size: 12, color: "text-weak" })])
  for (const [name, arm] of [
    [t("effect.armWith"), effect.arms.deliver],
    [t("effect.armWithout"), effect.arms.holdout],
  ] as const) {
    children.push(
      ui.text(
        t("effect.arm", {
          name,
          n: num(arm.n),
          measured: num(arm.withStats),
          tokens: metric(arm.tokensPerStep),
          steps: metric(arm.stepsToIdle),
          errors: metric(arm.toolErrRate, 3),
          corrections: metric(arm.corrections),
        }),
        { size: 12, wrap: true },
      ),
    )
  }
  children.push(ui.text(t("effect.diff", { value: intervalOf(effect.ci.tokensPerStep) }), { size: 12, color: "text-weak", wrap: true }))
  return ui.col({ gap: 6 }, children)
}

function deliveryRow(item: Delivery, index: number): WbNode {
  return ui.col({ gap: 4, w: "full" }, [
    ui.row({ gap: 8, align: "center", wrap: true }, [
      ui.text(`${formatDateTime(hostRef?.locale(), item.deliveryAt)} · ${item.sessionID.slice(0, 8)}`, { size: 12, mono: true }),
      ui.text(labelOf(item), { size: 12, color: "text-weak" }),
    ]),
    ui.row({ gap: 6, align: "center", wrap: true }, [
      ui.button({ text: t("delivery.rateRelevant"), help: t("delivery.rateRelevantHelp"), variant: "ghost", size: "small", onPress: () => void label(index, true) }),
      ui.button({ text: t("delivery.rateNotRelevant"), help: t("delivery.rateNotRelevantHelp"), variant: "ghost", size: "small", onPress: () => void label(index, false) }),
    ]),
  ])
}

function confirmCard(current: Pending, target: Detail): WbNode {
  if (current.kind === "update") {
    return card([
      ui.text(t("confirm.edit"), { weight: "semibold" }),
      ui.text(t("confirm.before"), { size: 12, color: "text-weak" }),
      ui.text(target.body, { size: 12, mono: true, wrap: true }),
      ui.text(t("confirm.after"), { size: 12, color: "text-weak" }),
      ui.text(current.text, { size: 12, mono: true, wrap: true }),
      ui.text(t("confirm.editNote"), { size: 12, color: "text-weak", wrap: true }),
      confirmRow(t("confirm.save")),
    ])
  }
  if (current.kind === "supersede") {
    return card([
      ui.text(t("confirm.supersede"), { weight: "semibold", wrap: true }),
      ui.text(t("confirm.supersedeNote"), { size: 12, color: "text-weak", wrap: true }),
      confirmRow(t("confirm.supersedeYes")),
    ])
  }
  return card([
    ui.text(t("confirm.restore", { version: current.version }), { weight: "semibold", wrap: true }),
    ui.text(t("confirm.restoreNote"), { size: 12, color: "text-weak", wrap: true }),
    confirmRow(t("confirm.restoreYes")),
  ])
}

function confirmRow(submit: string): WbNode {
  return ui.row({ gap: 8, align: "center", justify: "end", wrap: true }, [
    ui.button({ text: t("edit.cancel"), variant: "ghost", size: "small", onPress: () => cancelPending() }),
    ui.button({ text: submit, variant: "submit", size: "small", onPress: () => void confirmPending() }),
  ])
}

function editCard(target: Detail): WbNode {
  if (!textEditor) return card([ui.text(t("notice.noEditor"), { size: 12, color: "text-weak", wrap: true })])
  return card([
    ui.text(t("edit.title", { title: target.title }), { weight: "semibold", wrap: true }),
    ui.text(t("edit.hint"), { size: 12, color: "text-weak", wrap: true }),
    ui.field({ editor: textEditor, multiline: true, mono: true, onSubmit: () => previewUpdate() }),
    ui.row({ gap: 8, align: "center", justify: "end", wrap: true }, [
      ui.button({ text: t("edit.cancel"), variant: "ghost", size: "small", onPress: () => cancelPending() }),
      ui.button({ text: t("edit.preview"), variant: "submit", size: "small", onPress: () => previewUpdate() }),
    ]),
  ])
}

function detailCard(target: Detail): WbNode {
  const actions = [
    ui.button({ text: t("entry.edit"), variant: "ghost", size: "small", onPress: () => beginUpdate() }),
    ui.button({ text: t("entry.supersede"), variant: "ghost", size: "small", onPress: () => { pending = { kind: "supersede" }; notice = undefined; redraw() } }),
  ]
  const restores: WbNode[] = []
  for (let version = 0; version < target.versions; version++) {
    restores.push(
      ui.button({
        text: t("entry.restore", { version }),
        help: t("entry.restoreHelp", { version }),
        variant: "ghost",
        size: "small",
        onPress: () => {
          pending = { kind: "restore", version }
          notice = undefined
          redraw()
        },
      }),
    )
  }
  const facts = [target.kind, target.source, tn("entry.versions", target.versions)]
  if (target.superseded !== undefined) facts.push(t("entry.replaced"))
  if (target.stale) facts.push(t("entry.outdated"))
  const children: WbNode[] = [
    ui.text(target.title, { weight: "semibold", wrap: true }),
    ui.text(facts.join(" · "), { size: 12, color: "text-weak", wrap: true }),
    ui.text(target.body, { size: 12, mono: true, wrap: true }),
    ui.row({ gap: 8, align: "center", justify: "end", wrap: true }, actions),
  ]
  if (restores.length > 0) children.push(ui.row({ gap: 6, align: "center", justify: "end", wrap: true }, restores))
  children.push(ui.text(t("deliveries.title"), { size: 12, color: "text-weak" }))
  if (target.deliveries.length === 0) children.push(ui.text(t("deliveries.none"), { size: 12, color: "text-weak" }))
  else children.push(...target.deliveries.map((item, index) => deliveryRow(item, index)))
  return card(children)
}

export const wbMemoryTab: WbTab = {
  id: "memory",
  title: (locale) => say(locale, "tab.title"),
  mount: (host) => {
    hostRef = host
    textEditor = hostRef.editor?.()
    return () => {
      hostRef = undefined
      textEditor = undefined
    }
  },
  show: (host) => {
    hostRef = host
    void load()
  },
  render: (host) => {
    hostRef = host
    const scopeBar = ui.row({ gap: 8, align: "center", wrap: true }, [
      ui.segmented({
        key: "memory-scope",
        items: SCOPES.map((id) => ({ id, label: t(`scope.${id}`) })),
        value: scope,
        onChange: (event) => {
          scope = event.value === "project" ? "project" : "global"
          limit = PAGE
          void load()
        },
      }),
      ui.button({
        text: showEffect ? t("effect.hide") : t("effect.show"),
        help: t("effect.showHelp"),
        variant: "neutral",
        size: "small",
        onPress: () => {
          showEffect = !showEffect
          if (showEffect) void loadEffect()
          redraw()
        },
      }),
    ])
    const filterBar = ui.row({ gap: 8, align: "center", wrap: true }, [
      ui.select({
        key: "memory-state",
        options: STATES.map((id) => ({ value: id, label: t(`state.${id}`) })),
        value: state,
        label: t("filter.state"),
        onChange: (event: { value?: unknown }) => {
          state = STATES.find((id) => id === event.value) ?? "all"
          limit = PAGE
          void load()
        },
      }),
      ui.select({
        key: "memory-sort",
        options: SORTS.map((id) => ({ value: id, label: t(`sort.${id}`) })),
        value: sort,
        label: t("filter.sort"),
        onChange: (event: { value?: unknown }) => {
          sort = SORTS.find((id) => id === event.value) ?? "recent"
          limit = PAGE
          void load()
        },
      }),
    ])
    const children: WbNode[] = [scopeBar, filterBar]
    if (loadError) children.push(ui.text(loadError, { color: "status-danger", wrap: true }))
    if (notice) children.push(ui.text(notice, { size: 12, color: "text-weak", wrap: true }))
    if (showEffect) children.push(effectCard())
    children.push(ui.text(tn("list.count", total, { shown: num(rows.length) }), { size: 12, color: "text-weak" }))
    children.push(ui.col({ gap: 4 }, rows.length === 0 ? [ui.text(t("list.empty"), { size: 12, color: "text-weak" })] : rows.map(row)))
    if (rows.length < total) {
      children.push(
        ui.button({
          text: tn("list.loadMore", total - rows.length),
          variant: "ghost",
          size: "small",
          onPress: () => {
            limit += PAGE
            void load(selectedID)
          },
        }),
      )
    }
    const target = detail
    if (target) {
      children.push(detailCard(target))
      if (pending) children.push(confirmCard(pending, target))
      else if (editing) children.push(editCard(target))
    }
    return ui.col({ gap: 10, px: 12, py: 10, w: "full" }, children)
  },
  onEvent: (event, host) => {
    hostRef = host
    if (event === "memory.updated") void load(selectedID)
  },
}
