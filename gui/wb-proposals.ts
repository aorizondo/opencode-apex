/**
 * Proposals tab of the Desktop workbench (WORKBENCH.md §3 W13). Lists every proposal of the envelope store (D10) with its
 * kind, mode, ceiling, evidence, diff, status and watch window, and lets the person approve, reject or revert it.
 *
 *   - Reads `proposals.list`, and `settings.get` for `workbench.autonomy`. Refreshes on mount and on `proposals.updated`.
 *   - Approve and revert ask first, in the card (Confirm / Cancel). Reject is immediate.
 *   - A pending proposal says why it waits: user files are never applied by apex (apply them yourself, from the diff),
 *     `manual` applies nothing, and a `supervised` ceiling waits for the person.
 *   - Every reply from the server is shown as its words: a refusal is text, not a crash.
 *
 * The pure model (types, parsing, filters, card lines) is gui/wb-proposals-model.ts; this file only draws it.
 */
import ui from "@opencode/ui"
import type { WbNode, WbTab, WbTabHost } from "./wb-tab"
import {
  autonomyOf,
  type Autonomy,
  canApprove,
  canReject,
  canRevert,
  describeItem,
  filterProposals,
  KIND_LABEL,
  PROPOSAL_KINDS,
  type ProposalFilter,
  type ProposalItem,
  replyText,
  STATUSES,
  toItem,
} from "./wb-proposals-model"

// ---------- the tab ----------

interface Armed {
  readonly id: string
  readonly action: "approve" | "revert"
}

interface State {
  items: ProposalItem[]
  autonomy?: Autonomy
  loaded: boolean
  error?: string
  notice?: string
  filter: ProposalFilter
  armed?: Armed
  busy: boolean
}

const state: State = { items: [], loaded: false, filter: { status: "pending", kind: "all" }, busy: false }
let active = false

const STATUS_ITEMS = [{ id: "all", label: "All" }, ...STATUSES.map((s) => ({ id: s, label: s[0]?.toUpperCase() + s.slice(1) }))]
const KIND_ITEMS = [{ value: "all", label: "All kinds" }, ...PROPOSAL_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))]

function isStatusFilter(value: unknown): value is ProposalFilter["status"] {
  return value === "all" || (STATUSES as readonly unknown[]).includes(value)
}
function isKindFilter(value: unknown): value is ProposalFilter["kind"] {
  return value === "all" || (PROPOSAL_KINDS as readonly unknown[]).includes(value)
}

async function load(host: WbTabHost): Promise<void> {
  const [list, settings] = await Promise.all([host.call("proposals.list", {}), host.call("settings.get", { scope: "global" })])
  if (!active) return
  state.loaded = true
  state.autonomy = autonomyOf(settings)
  if (typeof list?.error === "string") {
    state.error = list.error
  } else {
    state.error = undefined
    state.items = (Array.isArray(list?.items) ? list.items : []).map(toItem).filter((item): item is ProposalItem => item !== undefined)
  }
  host.redraw()
}

async function act(host: WbTabHost, action: "approve" | "reject" | "revert", id: string): Promise<void> {
  state.busy = true
  state.armed = undefined
  host.redraw()
  const reply =
    action === "revert"
      ? await host.call("proposals.revert", { id })
      : await host.call("proposals.decide", { id, decision: action })
  state.busy = false
  state.notice = replyText(reply)
  host.redraw()
  await load(host)
}

function card(item: ProposalItem, host: WbTabHost): WbNode {
  const d = describeItem(item, state.autonomy, Date.now())
  const armed = state.armed?.id === item.id ? state.armed : undefined
  const body: WbNode[] = [
    ui.row({ gap: 8, align: "center" }, [
      ui.badge({ text: "apex", variant: "accent" }),
      ui.text(d.title, { weight: "semibold" }),
    ]),
    ui.text(`${d.autonomy} · ${d.ceiling} · mode ${d.mode}`, { size: 12, color: "text-weak" }),
    ...d.evidence.lines.map((line) => ui.text(line, { size: 12, wrap: true })),
    ...(d.evidence.hidden > 0 ? [ui.text(`… ${d.evidence.hidden} more lines of evidence`, { size: 12, color: "text-weak" })] : []),
    ...d.diff.rows.map((row) =>
      ui.text(row.text, { mono: true, wrap: true, size: 12, color: row.tone === "add" ? "status-success" : row.tone === "del" ? "status-danger" : undefined }),
    ),
    ...(d.diff.hidden > 0 ? [ui.text(`… ${d.diff.hidden} more lines of diff`, { size: 12, color: "text-weak" })] : []),
    ...(d.watch ? [ui.text(d.watch, { size: 12, color: "text-weak" })] : []),
    ...(d.pending ? [ui.text(d.pending, { size: 12, color: "text-weak" })] : []),
    ...(d.reason ? [ui.text(d.reason, { size: 12, color: "status-danger" })] : []),
  ]
  if (armed) {
    body.push(
      ui.text(
        armed.action === "approve"
          ? "Apply this change now? It is watched after applying, and a regression asks you to revert."
          : "Revert this change to its snapshot?",
        { weight: "semibold" },
      ),
      ui.row({ gap: 8, justify: "end" }, [
        ui.button({ text: "Cancel", variant: "ghost", size: "small", onPress: () => { state.armed = undefined; host.redraw() } }),
        ui.button({
          text: "Confirm",
          variant: "submit",
          size: "small",
          onPress: () => void act(host, armed.action, item.id),
        }),
      ]),
    )
  } else {
    const buttons: WbNode[] = []
    if (canReject(item)) buttons.push(ui.button({ text: "Reject", variant: "ghost", size: "small", onPress: () => void act(host, "reject", item.id) }))
    if (canApprove(item, state.autonomy)) {
      buttons.push(ui.button({ text: "Approve", variant: "submit", size: "small", onPress: () => { state.armed = { id: item.id, action: "approve" }; host.redraw() } }))
    }
    if (canRevert(item)) {
      buttons.push(ui.button({ text: "Revert", variant: "ghost", size: "small", onPress: () => { state.armed = { id: item.id, action: "revert" }; host.redraw() } }))
    }
    if (buttons.length > 0) body.push(ui.row({ gap: 8, justify: "end" }, buttons))
  }
  return ui.frame(
    { direction: "col", w: "full", px: 12, py: 10, gap: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 },
    body,
  )
}

function body(host: WbTabHost): WbNode {
  if (!state.loaded) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [ui.text("Loading proposals…", { color: "text-weak" })])
  const filtered = filterProposals(state.items, state.filter)
  const head: WbNode[] = [
    ui.row({ gap: 8, align: "center" }, [
      ui.segmented({
        key: "proposal-status",
        items: STATUS_ITEMS,
        value: state.filter.status,
        onChange: (event: { value?: unknown }) => {
          if (!isStatusFilter(event.value)) return
          state.filter = { ...state.filter, status: event.value }
          host.redraw()
        },
      }),
    ]),
    ui.row({ gap: 8, align: "center" }, [
      ui.select({
        key: "proposal-kind",
        value: state.filter.kind,
        options: KIND_ITEMS,
        onChange: (event: { value?: unknown }) => {
          if (!isKindFilter(event.value)) return
          state.filter = { ...state.filter, kind: event.value }
          host.redraw()
        },
      }),
      ui.text(`workbench.autonomy: ${state.autonomy ?? "unknown"}`, { size: 12, color: "text-weak" }),
    ]),
  ]
  if (state.error) head.push(ui.text(state.error, { color: "status-danger" }))
  if (state.notice) head.push(ui.text(state.notice, { size: 12, color: "text-weak" }))
  if (state.busy) head.push(ui.text("Working…", { size: 12, color: "text-weak" }))
  const cards: WbNode[] = filtered.length
    ? filtered.map((item) => card(item, host))
    : [ui.text(state.items.length ? "No proposals match the filter." : "No proposals yet.", { color: "text-weak" })]
  return ui.col({ gap: 10, px: 12, py: 10, w: "full" }, [...head, ...cards])
}

export const wbProposalsTab: WbTab = {
  id: "proposals",
  title: "Proposals",
  mount: (host) => {
    active = true
    void load(host)
    return () => {
      active = false
    }
  },
  render: (host) => body(host),
  onEvent: (event, host) => {
    if (event === "proposals.updated" && active) void load(host)
  },
}
