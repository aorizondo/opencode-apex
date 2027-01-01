/**
 * Proposals tab of the Desktop workbench (WORKBENCH.md §3 W13). Two sections:
 *   - Learned from your sessions (2.5.4): the pending learn proposals (`learn.list`, core/wb-learn-rpc.ts), ranked as
 *     `/learn-pending` ranks them, each with its type, title and sightings, its body on Show, and Approve (asks first) or
 *     Reject. Both go through the learn controller (`learn.decide`); the window never writes the learn store.
 *   - Workbench changes: every proposal of the envelope store (D10) with its kind, mode, ceiling, evidence, diff, status
 *     and watch window; the person approves, rejects or reverts it.
 *
 *   - Reads `learn.list`, `proposals.list`, and `settings.get` for `workbench.autonomy`. Refreshes when the tab is shown and on `proposals.updated` or `learn.pending` (only while shown).
 *   - Each section has its own loading, error (with a retry) and empty line: one failed read never hides the other.
 *   - Words come from gui/wb-proposals-text.ts in the window's language.
 *   - Approve and revert ask first, in the card (Confirm / Cancel). Reject is immediate.
 *   - A pending proposal says why it waits: user files are never applied by apex (apply them yourself, from the diff),
 *     `manual` applies nothing, and a `supervised` ceiling waits for the person.
 *   - Every reply from the server is shown as its words: a refusal is text, not a crash.
 *
 * The pure model (types, parsing, filters, card lines) is gui/wb-proposals-model.ts; this file only draws it.
 */
import ui from "@opencode/ui"
import { sayCount } from "./i18n"
import type { WbNode, WbTab, WbTabHost } from "./wb-tab"
import { say } from "./wb-proposals-text"
import {
  autonomyOf,
  type Autonomy,
  canApprove,
  canReject,
  canRevert,
  describeItem,
  filterProposals,
  kindLabel,
  PROPOSAL_KINDS,
  type ProposalFilter,
  type ProposalItem,
  replyText,
  STATUSES,
  toItem,
} from "./wb-proposals-model"
import { describeLearn, type LearnItem, learnReplyText, learnSection, type LearnState, learnStateOf } from "./wb-learn-model"

// ---------- the tab ----------

interface Armed {
  readonly id: string
  readonly action: "approve" | "revert" | "learn-approve"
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
  /** The learn section (2.5.4). */
  learn: LearnState
  /** Learn cards whose body is shown. */
  expanded: Set<string>
}

const state: State = { items: [], loaded: false, filter: { status: "pending", kind: "all" }, busy: false, learn: { loaded: false, items: [] }, expanded: new Set() }
let active = false

const statusItems = (locale: string) => [{ id: "all", label: say(locale, "filter.all") }, ...STATUSES.map((s) => ({ id: s, label: say(locale, `filter.${s}`) }))]
const kindItems = (locale: string) => [{ value: "all", label: say(locale, "filter.allKinds") }, ...PROPOSAL_KINDS.map((k) => ({ value: k, label: kindLabel(locale, k) }))]

function isStatusFilter(value: unknown): value is ProposalFilter["status"] {
  return value === "all" || (STATUSES as readonly unknown[]).includes(value)
}
function isKindFilter(value: unknown): value is ProposalFilter["kind"] {
  return value === "all" || (PROPOSAL_KINDS as readonly unknown[]).includes(value)
}

async function load(host: WbTabHost): Promise<void> {
  const [learn, list, settings] = await Promise.all([host.call("learn.list", {}), host.call("proposals.list", {}), host.call("settings.get", { scope: "global" })])
  if (!active) return
  state.learn = learnStateOf(learn, say(host.locale(), "reply.noAnswer"))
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
  state.notice = replyText(host.locale(), reply)
  host.redraw()
  await load(host)
}

/** Approve or reject one learn proposal through the learn controller (`learn.decide`), in the window's session language. */
async function decideLearn(host: WbTabHost, decision: "approve" | "reject", id: string): Promise<void> {
  state.busy = true
  state.armed = undefined
  host.redraw()
  const sessionID = host.sessionID()
  const reply = await host.call("learn.decide", { id, decision, ...(sessionID ? { sessionID } : {}) })
  state.busy = false
  state.notice = learnReplyText(host.locale(), reply)
  state.expanded.delete(id)
  host.redraw()
  await load(host)
}

function learnCard(item: LearnItem, host: WbTabHost): WbNode {
  const locale = host.locale()
  const open = state.expanded.has(item.id)
  const d = describeLearn(locale, item, open)
  const armed = state.armed?.id === item.id && state.armed.action === "learn-approve"
  const body: WbNode[] = [
    ui.row({ gap: 8, align: "center" }, [
      ui.badge({ text: d.type, variant: "accent" }),
      ui.text(d.title, { weight: "semibold", grow: 1, truncate: !open, wrap: open, help: d.title }),
    ]),
    ui.text([d.seen, d.action].filter((part) => part !== undefined).join(" · "), { size: 12, color: "text-weak", wrap: true }),
    ...(d.flags ? [ui.text(d.flags, { size: 12, color: "status-danger", wrap: true })] : []),
    ...(d.why ? [ui.text(d.why, { size: 12, color: "text-weak", wrap: true })] : []),
    ...(d.body ? d.body.lines.map((line) => ui.text(line, { size: 12, wrap: true })) : []),
    ...(d.body && d.body.hidden > 0 ? [ui.text(sayCount(say, locale, "learn.moreBody", d.body.hidden), { size: 12, color: "text-weak" })] : []),
    ...(d.evidence ? [ui.text(d.evidence, { size: 12, color: "text-weak", wrap: true })] : []),
  ]
  if (armed) {
    body.push(
      ui.text(say(locale, "learn.confirm"), { weight: "semibold", wrap: true }),
      ui.row({ gap: 8, align: "center", justify: "end", wrap: true }, [
        ui.button({ text: say(locale, "action.cancel"), variant: "ghost", size: "small", onPress: () => { state.armed = undefined; host.redraw() } }),
        ui.button({ text: say(locale, "action.confirm"), variant: "submit", size: "small", onPress: () => void decideLearn(host, "approve", item.id) }),
      ]),
    )
  } else {
    body.push(
      ui.row({ gap: 8, align: "center", justify: "end", wrap: true }, [
        ui.button({
          text: say(locale, open ? "learn.hide" : "learn.show"),
          variant: "ghost",
          size: "small",
          onPress: () => {
            if (open) state.expanded.delete(item.id)
            else state.expanded.add(item.id)
            host.redraw()
          },
        }),
        ui.button({ text: say(locale, "action.reject"), variant: "ghost", size: "small", onPress: () => void decideLearn(host, "reject", item.id) }),
        ui.button({ text: say(locale, "action.approve"), variant: "submit", size: "small", onPress: () => { state.armed = { id: item.id, action: "learn-approve" }; host.redraw() } }),
      ]),
    )
  }
  return ui.frame(
    { direction: "col", w: "full", px: 12, py: 10, gap: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 },
    body,
  )
}

/** The learn section: its heading, one status line (loading, error with a retry, empty, or the count), then the cards. */
function learnBlock(host: WbTabHost): WbNode[] {
  const locale = host.locale()
  const section = learnSection(locale, state.learn)
  const nodes: WbNode[] = [
    ui.text(say(locale, "section.learn"), { weight: "semibold" }),
    ui.text(section.text, { size: 12, color: section.status === "error" ? "status-danger" : "text-weak", wrap: true }),
  ]
  if (section.status === "error") nodes.push(ui.button({ text: say(locale, "retry"), variant: "neutral", size: "small", onPress: () => void load(host) }))
  if (section.status === "items") nodes.push(...state.learn.items.map((item) => learnCard(item, host)))
  return nodes
}

function card(item: ProposalItem, host: WbTabHost): WbNode {
  const locale = host.locale()
  const d = describeItem(locale, item, state.autonomy, Date.now())
  const armed = state.armed && state.armed.id === item.id && state.armed.action !== "learn-approve" ? { id: state.armed.id, action: state.armed.action } : undefined
  const body: WbNode[] = [
    ui.row({ gap: 8, align: "center" }, [
      ui.badge({ text: say(locale, "card.badge"), variant: "accent" }),
      ui.text(d.title, { weight: "semibold", grow: 1, truncate: true, help: d.title }),
    ]),
    ui.text([d.autonomy, d.ceiling, d.mode].filter((part) => part !== undefined).join(" · "), { size: 12, color: "text-weak", wrap: true }),
    ...d.evidence.lines.map((line) => ui.text(line, { size: 12, wrap: true })),
    ...(d.evidence.hidden > 0 ? [ui.text(sayCount(say, locale, "card.moreEvidence", d.evidence.hidden), { size: 12, color: "text-weak" })] : []),
    ...d.diff.rows.map((row) =>
      ui.text(row.text, { mono: true, wrap: true, size: 12, color: row.tone === "add" ? "status-success" : row.tone === "del" ? "status-danger" : undefined }),
    ),
    ...(d.diff.hidden > 0 ? [ui.text(sayCount(say, locale, "card.moreDiff", d.diff.hidden), { size: 12, color: "text-weak" })] : []),
    ...(d.watch ? [ui.text(d.watch, { size: 12, color: "text-weak", wrap: true })] : []),
    ...(d.pending ? [ui.text(d.pending, { size: 12, color: "text-weak", wrap: true })] : []),
    ...(d.reason ? [ui.text(d.reason, { size: 12, color: "status-danger", wrap: true })] : []),
  ]
  if (armed) {
    body.push(
      ui.text(
        say(locale, armed.action === "approve" ? "confirm.approve" : "confirm.revert"),
        { weight: "semibold", wrap: true },
      ),
      ui.row({ gap: 8, align: "center", justify: "end", wrap: true }, [
        ui.button({ text: say(locale, "action.cancel"), variant: "ghost", size: "small", onPress: () => { state.armed = undefined; host.redraw() } }),
        ui.button({
          text: say(locale, "action.confirm"),
          variant: "submit",
          size: "small",
          onPress: () => void act(host, armed.action, item.id),
        }),
      ]),
    )
  } else {
    const buttons: WbNode[] = []
    if (canReject(item)) buttons.push(ui.button({ text: say(locale, "action.reject"), variant: "ghost", size: "small", onPress: () => void act(host, "reject", item.id) }))
    if (canApprove(item, state.autonomy)) {
      buttons.push(ui.button({ text: say(locale, "action.approve"), variant: "submit", size: "small", onPress: () => { state.armed = { id: item.id, action: "approve" }; host.redraw() } }))
    }
    if (canRevert(item)) {
      buttons.push(ui.button({ text: say(locale, "action.revert"), variant: "ghost", size: "small", onPress: () => { state.armed = { id: item.id, action: "revert" }; host.redraw() } }))
    }
    if (buttons.length > 0) body.push(ui.row({ gap: 8, align: "center", justify: "end", wrap: true }, buttons))
  }
  return ui.frame(
    { direction: "col", w: "full", px: 12, py: 10, gap: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 },
    body,
  )
}

function body(host: WbTabHost): WbNode {
  const locale = host.locale()
  if (!state.loaded) return ui.col({ gap: 8, px: 12, py: 10, w: "full" }, [ui.text(say(locale, "loading"), { color: "text-weak" })])
  const filtered = filterProposals(state.items, state.filter)
  const head: WbNode[] = [
    ...(state.notice ? [ui.text(state.notice, { size: 12, color: "text-weak", wrap: true })] : []),
    ...(state.busy ? [ui.text(say(locale, "working"), { size: 12, color: "text-weak" })] : []),
    ...learnBlock(host),
    ui.text(say(locale, "section.workbench"), { weight: "semibold" }),
    ui.row({ gap: 8, align: "center", wrap: true }, [
      ui.select({
        key: "proposal-status",
        value: state.filter.status,
        options: statusItems(locale).map((item) => ({ value: item.id, label: item.label })),
        label: say(locale, "filter.statusLabel"),
        onChange: (event: { value?: unknown }) => {
          if (!isStatusFilter(event.value)) return
          state.filter = { ...state.filter, status: event.value }
          host.redraw()
        },
      }),
      ui.select({
        key: "proposal-kind",
        value: state.filter.kind,
        options: kindItems(locale),
        label: say(locale, "filter.kindLabel"),
        onChange: (event: { value?: unknown }) => {
          if (!isKindFilter(event.value)) return
          state.filter = { ...state.filter, kind: event.value }
          host.redraw()
        },
      }),
      ui.text(state.autonomy ? say(locale, "card.autonomy", { level: say(locale, `level.${state.autonomy}`) }) : say(locale, "card.autonomyUnknown"), { size: 12, color: "text-weak" }),
    ]),
  ]
  if (state.error) {
    head.push(
      ui.text(say(locale, "error", { error: state.error }), { color: "status-danger", wrap: true }),
      ui.button({ text: say(locale, "retry"), variant: "neutral", size: "small", onPress: () => void load(host) }),
    )
  }
  const cards: WbNode[] = filtered.length
    ? filtered.map((item) => card(item, host))
    : [ui.text(say(locale, state.items.length ? "emptyFiltered" : "empty"), { color: "text-weak", wrap: true })]
  return ui.col({ gap: 10, px: 12, py: 10, w: "full" }, [...head, ...cards])
}

export const wbProposalsTab: WbTab = {
  id: "proposals",
  title: (locale) => say(locale, "tab.title"),
  mount: () => {
    active = true
    return () => {
      active = false
    }
  },
  show: (host) => void load(host),
  render: (host) => body(host),
  onEvent: (event, host) => {
    if ((event === "proposals.updated" || event === "learn.pending") && active) void load(host)
  },
}
