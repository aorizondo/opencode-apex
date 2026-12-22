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
 *
 * Desktop loads gui/ as-is (gui/README.md): the shapes below are declared here, and the only import is gui/wb-tab.ts.
 */
import ui from "@opencode/ui"
import type { Editor, WbNode, WbTab, WbTabHost } from "./wb-tab"

type Obj = Record<string, unknown>
type ScopeId = "global" | "project"
type StateId = "all" | "active" | "superseded" | "stale"
type SortId = "recent" | "deliveries" | "title"

/** Shown in place of the edit field when the window supplies no text editor (`host.editor`). */
const NO_EDITOR = "Editing needs the window's text editor, which this window does not supply yet."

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

const SCOPES: { id: ScopeId; label: string }[] = [
  { id: "global", label: "Global" },
  { id: "project", label: "Project" },
]
const STATES: { id: StateId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "superseded", label: "Superseded" },
  { id: "stale", label: "Stale" },
]
const SORTS: { id: SortId; label: string }[] = [
  { id: "recent", label: "Recent" },
  { id: "deliveries", label: "Delivered" },
  { id: "title", label: "Title" },
]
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

const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

/** A call's reply, or `{ error }`. The host resolves to undefined when the window shows no session. */
async function call(method: string, input: Obj = {}): Promise<Obj> {
  const host = hostRef
  if (!host) return { error: "the memory tab is not mounted" }
  const out = await host.call(method, input)
  if (!isObj(out)) return { error: "no session in this window" }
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
    notice = scope === "project" && applied !== "project" ? "Project filter not wired yet: showing every entry (global)." : undefined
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
    notice = NO_EDITOR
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
    notice = "The text is empty: nothing to save."
    return redraw()
  }
  pending = { kind: "update", text }
  redraw()
}

async function confirmPending(): Promise<void> {
  const current = pending
  const target = detail
  if (!current || !target) return
  if (current.kind === "update") return write("memory.update", { id: target.id, text: current.text }, "Entry edited. The earlier version can be restored.")
  if (current.kind === "supersede") return write("memory.supersede", { id: target.id }, "Entry superseded.")
  return write("memory.restore", { id: target.id, version: current.version }, `Restored version ${current.version}.`)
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
  notice = failure ?? "Label saved."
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
  return value === null || value === undefined ? "no data yet" : value.toFixed(digits)
}

function intervalOf(ci: Effect["ci"]["tokensPerStep"]): string {
  if (!ci) return "no data yet"
  return `${ci.diff.toFixed(1)} tokens/step (95 %: ${ci.lo.toFixed(1)} to ${ci.hi.toFixed(1)})`
}

function labelOf(delivery: Delivery): string {
  if (delivery.label === null) return "unlabelled"
  return `${delivery.label ? "relevant" : "not relevant"} (${delivery.labelSource ?? "person"})`
}

function card(children: WbNode[]): WbNode {
  return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, children)
}

function row(item: Row): WbNode {
  const mark = item.superseded !== undefined ? "⊘ " : item.stale ? "◌ " : ""
  const active = item.id === selectedID
  // Some titles are a whole log line (300+ characters). Shaping each one in full to truncate it blocked the window for
  // seconds with 100 rows, so the row gets a short cut and the tooltip keeps the full text.
  const title = item.title.length > TITLE_MAX ? `${item.title.slice(0, TITLE_MAX - 1)}…` : item.title
  return ui.row({ gap: 8, align: "center", key: item.id }, [
    ui.text(`${mark}${title}`, { size: 12, weight: active ? "semibold" : undefined, grow: 1, truncate: true, help: item.title }),
    ui.text(`${item.deliveries} delivered`, { size: 12, color: "text-weak" }),
    ui.button({ text: active ? "Open" : "Select", variant: "ghost", size: "small", onPress: () => void openDetail(item.id) }),
  ])
}

function effectCard(): WbNode {
  const children: WbNode[] = [
    ui.row({ gap: 8, align: "center" }, [
      ui.text("Recall effect", { weight: "semibold" }),
      ui.segmented({
        key: "days",
        items: DAYS.map((value) => ({ id: String(value), label: `${value} d` })),
        value: String(days),
        onChange: (event) => {
          days = Number(event.value) || 30
          void loadEffect()
        },
      }),
    ]),
  ]
  if (!effect) return ui.col({ gap: 8 }, [...children, ui.text("no data yet", { size: 12, color: "text-weak" })])
  for (const [name, arm] of [
    ["Deliver", effect.arms.deliver],
    ["Holdout", effect.arms.holdout],
  ] as const) {
    children.push(
      ui.text(
        `${name}: ${arm.n} roots · ${arm.withStats} with stats · tokens/step ${metric(arm.tokensPerStep)} · steps to idle ${metric(arm.stepsToIdle)} · tool error rate ${metric(arm.toolErrRate, 3)} · corrections ${metric(arm.corrections)}`,
        { size: 12, wrap: true },
      ),
    )
  }
  children.push(ui.text(`Deliver minus holdout: ${intervalOf(effect.ci.tokensPerStep)}`, { size: 12, color: "text-weak", wrap: true }))
  return ui.col({ gap: 6 }, children)
}

function deliveryRow(item: Delivery, index: number): WbNode {
  return ui.row({ gap: 8, align: "center" }, [
    ui.text(`${new Date(item.deliveryAt).toLocaleString()} · ${item.sessionID.slice(0, 8)}`, { size: 12, mono: true, grow: 1, truncate: true }),
    ui.text(labelOf(item), { size: 12, color: "text-weak" }),
    ui.button({ text: "Relevant", variant: "ghost", size: "small", onPress: () => void label(index, true) }),
    ui.button({ text: "Not relevant", variant: "ghost", size: "small", onPress: () => void label(index, false) }),
  ])
}

function confirmCard(current: Pending, target: Detail): WbNode {
  if (current.kind === "update") {
    return card([
      ui.text("Confirm the edit", { weight: "semibold" }),
      ui.text("Before", { size: 12, color: "text-weak" }),
      ui.text(target.body, { size: 12, mono: true, wrap: true }),
      ui.text("After", { size: 12, color: "text-weak" }),
      ui.text(current.text, { size: 12, mono: true, wrap: true }),
      ui.text("Nothing is written until you confirm. The earlier version can be restored.", { size: 12, color: "text-weak" }),
      confirmRow("Save"),
    ])
  }
  if (current.kind === "supersede") {
    return card([
      ui.text("Supersede this entry?", { weight: "semibold" }),
      ui.text("Recall will never deliver it again. Restore undoes the mark.", { size: 12, color: "text-weak" }),
      confirmRow("Confirm supersede"),
    ])
  }
  return card([
    ui.text(`Restore version ${current.version}?`, { weight: "semibold" }),
    ui.text("The current text is kept as a new version, so this can be undone.", { size: 12, color: "text-weak" }),
    confirmRow("Confirm restore"),
  ])
}

function confirmRow(submit: string): WbNode {
  return ui.row({ gap: 8, justify: "end" }, [
    ui.button({ text: "Cancel", variant: "ghost", size: "small", onPress: () => cancelPending() }),
    ui.button({ text: submit, variant: "submit", size: "small", onPress: () => void confirmPending() }),
  ])
}

function editCard(target: Detail): WbNode {
  if (!textEditor) return card([ui.text(NO_EDITOR, { size: 12, color: "text-weak", wrap: true })])
  return card([
    ui.text(`Edit · ${target.title}`, { weight: "semibold" }),
    ui.text("The text of the entry. Its source tag is kept.", { size: 12, color: "text-weak" }),
    ui.field({ editor: textEditor, multiline: true, mono: true, onSubmit: () => previewUpdate() }),
    ui.row({ gap: 8, justify: "end" }, [
      ui.button({ text: "Cancel", variant: "ghost", size: "small", onPress: () => cancelPending() }),
      ui.button({ text: "Preview", variant: "submit", size: "small", onPress: () => previewUpdate() }),
    ]),
  ])
}

function detailCard(target: Detail): WbNode {
  const actions = [
    ui.button({ text: "Edit text", variant: "ghost", size: "small", onPress: () => beginUpdate() }),
    ui.button({ text: "Supersede", variant: "ghost", size: "small", onPress: () => { pending = { kind: "supersede" }; notice = undefined; redraw() } }),
  ]
  const restores: WbNode[] = []
  for (let version = 0; version < target.versions; version++) {
    restores.push(
      ui.button({
        text: `Restore v${version}`,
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
  const children: WbNode[] = [
    ui.text(target.title, { weight: "semibold", wrap: true }),
    ui.text(`${target.kind} · ${target.source} · ${target.versions} earlier version(s)${target.superseded !== undefined ? " · superseded" : ""}${target.stale ? " · stale" : ""}`, {
      size: 12,
      color: "text-weak",
    }),
    ui.text(target.body, { size: 12, mono: true, wrap: true }),
    ui.row({ gap: 8, align: "center", justify: "end" }, actions),
  ]
  if (restores.length > 0) children.push(ui.row({ gap: 6, align: "center", justify: "end" }, restores))
  children.push(ui.text("Recent deliveries", { size: 12, color: "text-weak" }))
  if (target.deliveries.length === 0) children.push(ui.text("never delivered", { size: 12, color: "text-weak" }))
  else children.push(...target.deliveries.map((item, index) => deliveryRow(item, index)))
  return card(children)
}

export const wbMemoryTab: WbTab = {
  id: "memory",
  title: "Memory",
  mount: (host) => {
    hostRef = host
    textEditor = hostRef.editor?.()
    void load()
    return () => {
      hostRef = undefined
      textEditor = undefined
    }
  },
  render: (host) => {
    hostRef = host
    const scopeBar = ui.row({ gap: 8, align: "center" }, [
      ui.segmented({
        key: "memory-scope",
        items: SCOPES.map((item) => ({ id: item.id, label: item.label })),
        value: scope,
        onChange: (event) => {
          scope = event.value === "project" ? "project" : "global"
          limit = PAGE
          void load()
        },
      }),
      ui.segmented({
        key: "memory-state",
        items: STATES.map((item) => ({ id: item.id, label: item.label })),
        value: state,
        onChange: (event) => {
          state = (STATES.find((item) => item.id === event.value)?.id ?? "all") as StateId
          limit = PAGE
          void load()
        },
      }),
      ui.segmented({
        key: "memory-sort",
        items: SORTS.map((item) => ({ id: item.id, label: item.label })),
        value: sort,
        onChange: (event) => {
          sort = (SORTS.find((item) => item.id === event.value)?.id ?? "recent") as SortId
          limit = PAGE
          void load()
        },
      }),
      ui.button({
        text: showEffect ? "Hide effect" : "Effect",
        variant: "ghost",
        size: "small",
        onPress: () => {
          showEffect = !showEffect
          if (showEffect) void loadEffect()
          redraw()
        },
      }),
    ])
    const children: WbNode[] = [scopeBar]
    if (loadError) children.push(ui.text(loadError, { color: "status-danger", wrap: true }))
    if (notice) children.push(ui.text(notice, { size: 12, color: "text-weak", wrap: true }))
    if (showEffect) children.push(effectCard())
    children.push(ui.text(`${rows.length} of ${total} entries`, { size: 12, color: "text-weak" }))
    children.push(ui.col({ gap: 4 }, rows.length === 0 ? [ui.text("No entries.", { size: 12, color: "text-weak" })] : rows.map(row)))
    if (rows.length < total) {
      children.push(
        ui.button({
          text: `Load more (${total - rows.length} left)`,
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
