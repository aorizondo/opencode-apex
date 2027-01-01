/**
 * TUI proposals tab of the workbench (WORKBENCH.md §3 W13). Two views, switched with `l`:
 *   - Learned from your sessions (2.5.4, the first view): the pending learn proposals (`learn.list`), ranked as
 *     `/learn-pending` ranks them, with type, title, sightings, body and evidence; `a` approves (asks first) and `x`
 *     rejects through the learn controller (`learn.decide`). The TUI never writes the learn store.
 *   - Workbench changes: the proposals of the envelope store (D10) with kind, mode, ceiling, evidence, diff, status and
 *     watch window; approves, rejects or reverts the one under the cursor.
 *
 *   - Reads `learn.list`, `proposals.list` and `settings.get` (`workbench.autonomy`) on show and on `proposals.updated` or `learn.pending`.
 *   - Approve and revert ask first (dialog.confirm). Reject is immediate.
 *   - Keys: ↑/↓ or j/k move · a approve · x reject · v revert · f status filter · g kind filter · l view · r reload.
 *   - Every server reply is shown as its words; a refusal is a notice, not a crash.
 *
 * The pure helpers below are copies of gui/wb-proposals.ts: this build cannot import gui/ (client/build.mjs only rewrites
 * the imports it knows). Keep them in step.
 */
import { createSignal, For, onCleanup, Show } from "solid-js"
import type { JSX } from "solid-js"
import { TextAttributes } from "@opentui/core"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"
import { formatDateTime, sayCount } from "../gui/i18n.js"
import { LOCALE, say } from "./tui-wb-text.js"

type Key = Parameters<typeof say>[1]
const t = (key: string, vars?: Record<string, string | number>): string => say(LOCALE, key as Key, vars)

const kindLabel = (kind: ProposalKind): string => t(`proposals.kind.${kind}`)
const KINDS: ProposalKind[] = ["memory", "route", "prompt", "userFile", "maintenance"]
const STATUSES: ProposalStatus[] = ["pending", "applied", "rejected", "reverted"]
const RANK: Record<Autonomy, number> = { manual: 0, supervised: 1, unattended: 2 }

type ProposalKind = "memory" | "route" | "prompt" | "userFile" | "maintenance"
type Autonomy = "manual" | "supervised" | "unattended"
type Mode = "supervised" | "unattended"
type ProposalStatus = "pending" | "applied" | "rejected" | "reverted"

/** One proposal as `proposals.list` returns it (`view` in core/wb-proposals-rpc.ts). */
interface ProposalItem {
  id: string
  kind: ProposalKind
  mode: Mode | null
  ceiling: Mode
  evidence: string
  diff: string
  status: ProposalStatus
  watch: { until: number; revertProposed: boolean } | null
  reason?: string
}

interface ProposalFilter {
  status: ProposalStatus | "all"
  kind: ProposalKind | "all"
}

/** Parses one item of the reply. Anything that is not a proposal is dropped. */
function toItem(value: unknown): ProposalItem | undefined {
  if (!value || typeof value !== "object") return undefined
  const v = value as Record<string, unknown>
  if (typeof v.id !== "string" || !(KINDS as unknown[]).includes(v.kind)) return undefined
  if (!(STATUSES as unknown[]).includes(v.status)) return undefined
  const watch = v.watch && typeof v.watch === "object" ? (v.watch as Record<string, unknown>) : undefined
  return {
    id: v.id,
    kind: v.kind as ProposalKind,
    mode: v.mode === "supervised" || v.mode === "unattended" ? v.mode : null,
    ceiling: v.ceiling === "unattended" ? "unattended" : "supervised",
    evidence: typeof v.evidence === "string" ? v.evidence : "",
    diff: typeof v.diff === "string" ? v.diff : "",
    status: v.status as ProposalStatus,
    watch: watch && typeof watch.until === "number" ? { until: watch.until, revertProposed: watch.revertProposed === true } : null,
    ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
  }
}

const LEARN_TYPES = ["skill", "skill.suggest", "lesson", "preference", "correction"] as const
type LearnType = (typeof LEARN_TYPES)[number]

/** One pending learn proposal as `learn.list` returns it (copy of gui/wb-learn-model.ts). */
interface LearnItem {
  id: string
  type: LearnType
  title: string
  body: string
  evidence: string
  flags: string[]
  why: string
  sightings: { count: number; sessions: number; first: number; last: number }
}

const num = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback)

/** Parses one learn item. Anything that is not a pending learn proposal is dropped. */
function toLearnItem(value: unknown): LearnItem | undefined {
  if (!value || typeof value !== "object") return undefined
  const v = value as Record<string, unknown>
  if (typeof v.id !== "string" || typeof v.title !== "string" || !(LEARN_TYPES as readonly unknown[]).includes(v.type)) return undefined
  const s = v.sightings && typeof v.sightings === "object" ? (v.sightings as Record<string, unknown>) : {}
  const created = num(v.createdAt)
  return {
    id: v.id,
    type: v.type as LearnType,
    title: v.title,
    body: typeof v.body === "string" ? v.body : "",
    evidence: typeof v.evidence === "string" ? v.evidence : "",
    flags: Array.isArray(v.flags) ? v.flags.filter((flag): flag is string => typeof flag === "string") : [],
    why: typeof v.why === "string" ? v.why : "",
    sightings: { count: Math.max(1, num(s.count, 1)), sessions: Math.max(1, num(s.sessions, 1)), first: num(s.first, created), last: num(s.last, created) },
  }
}

/** Where a learn item was seen, in words. */
function seenText(item: LearnItem): string {
  const s = item.sightings
  if (s.count <= 1) return t("proposals.learn.seenOnce", { date: formatDateTime(LOCALE, s.first) })
  return t("proposals.learn.seenMany", {
    times: sayCount(say, LOCALE, "proposals.learn.times", s.count),
    sessions: sayCount(say, LOCALE, "proposals.learn.sessions", s.sessions),
    first: formatDateTime(LOCALE, s.first),
    last: formatDateTime(LOCALE, s.last),
  })
}

/** The list filter: status and kind, each `all` to leave it open. */
function filterProposals(items: ProposalItem[], filter: ProposalFilter): ProposalItem[] {
  return items.filter((item) => (filter.status === "all" || item.status === filter.status) && (filter.kind === "all" || item.kind === filter.kind))
}

/** The ceiling a proposal reaches under `workbench.autonomy`: the lower of the two; `manual` gives none. */
function effectiveCeiling(ceiling: Mode, autonomy: Autonomy): Mode | undefined {
  if (autonomy === "manual") return undefined
  return RANK[ceiling] <= RANK[autonomy] ? ceiling : autonomy
}

/** The value of `workbench.autonomy` in a `settings.get` reply, or undefined. */
function autonomyOf(reply: Record<string, unknown>): Autonomy | undefined {
  const entries = Array.isArray(reply.entries) ? (reply.entries as Record<string, unknown>[]) : []
  const entry = entries.find((e) => e && e.path === "workbench.autonomy")
  const value = entry ? (entry.value ?? entry.default) : undefined
  return value === "manual" || value === "supervised" || value === "unattended" ? value : undefined
}

/** The first `max` lines of a diff, and how many lines were cut. */
function diffRows(diff: string, max = 12): { rows: string[]; hidden: number } {
  const lines = diff.split("\n").filter((line) => line.trim() !== "")
  return { rows: lines.slice(0, max), hidden: Math.max(0, lines.length - max) }
}

/** The first `max` non-empty lines of the evidence, and how many were cut. */
function evidenceLines(evidence: string, max = 6): { lines: string[]; hidden: number } {
  const lines = evidence.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  return { lines: lines.slice(0, max), hidden: Math.max(0, lines.length - max) }
}

function watchText(watch: ProposalItem["watch"], now: number): string | undefined {
  if (!watch) return undefined
  if (watch.revertProposed) return t("proposals.watch.regressed")
  if (watch.until <= now) return t("proposals.watch.closed")
  return t("proposals.watch.until", { date: formatDateTime(LOCALE, watch.until) })
}

/** Why a pending proposal does not apply by itself. */
function pendingReason(item: ProposalItem, autonomy: Autonomy | undefined): string | undefined {
  if (item.status !== "pending") return undefined
  if (item.kind === "userFile") return t("proposals.reason.userFile")
  if (autonomy === "manual") return t("proposals.reason.manual")
  if (autonomy === "unattended" && item.ceiling === "supervised") return t("proposals.reason.ceiling")
  return t("proposals.reason.waits")
}

const canApprove = (item: ProposalItem, autonomy: Autonomy | undefined): boolean =>
  item.status === "pending" && item.kind !== "userFile" && autonomy !== "manual"
const canReject = (item: ProposalItem): boolean => item.status === "pending"
const canRevert = (item: ProposalItem): boolean => item.status === "applied"

/** The reply of a decide or revert call in words. */
function replyText(reply: Record<string, unknown>): string {
  if (typeof reply.error === "string") return reply.error
  if (typeof reply.status === "string") return t("proposals.status", { status: (STATUSES as string[]).includes(reply.status) ? t(`proposals.status.${reply.status}`) : reply.status })
  return t("proposals.done")
}

/** Next value of a cycle, wrapping around. */
function next<T>(values: readonly T[], current: T): T {
  const at = values.indexOf(current)
  return values[(at + 1) % values.length] as T
}

const firstLine = (text: string): string => (text.split("\n").find((line) => line.trim() !== "") ?? "").trim().slice(0, 60)

/** The tab body. Keys live while the tab is shown: the layer goes with the component. */
function ProposalsBody(props: { host: WbTuiHost }): JSX.Element {
  const host = props.host
  const ctx = host.ctx
  const [items, setItems] = createSignal<ProposalItem[]>([])
  const [loaded, setLoaded] = createSignal(false)
  const [autonomy, setAutonomy] = createSignal<Autonomy | undefined>(undefined)
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [notice, setNotice] = createSignal<string | undefined>(undefined)
  const [status, setStatus] = createSignal<ProposalFilter["status"]>("pending")
  const [kind, setKind] = createSignal<ProposalFilter["kind"]>("all")
  const [cursor, setCursor] = createSignal(0)
  const [busy, setBusy] = createSignal(false)
  const [view, setView] = createSignal<"learn" | "changes">("learn")
  const [learnItems, setLearnItems] = createSignal<LearnItem[]>([])
  const [learnError, setLearnError] = createSignal<string | undefined>(undefined)

  let alive = true

  const visible = () => filterProposals(items(), { status: status(), kind: kind() })
  const rows = (): number => (view() === "learn" ? learnItems().length : visible().length)
  const at = (): number => Math.min(cursor(), Math.max(rows() - 1, 0))
  const selected = (): ProposalItem | undefined => (view() === "changes" ? visible()[at()] : undefined)
  const selectedLearn = (): LearnItem | undefined => (view() === "learn" ? learnItems()[at()] : undefined)

  const load = async (): Promise<void> => {
    const [learn, list, settings] = await Promise.all([host.call("learn.list", {}), host.call("proposals.list", {}), host.call("settings.get", { scope: "global" })])
    if (!alive) return
    if (typeof learn.error === "string") {
      setLearnError(learn.error)
      setLearnItems([])
    } else {
      setLearnError(undefined)
      setLearnItems((Array.isArray(learn.items) ? learn.items : []).map(toLearnItem).filter((item): item is LearnItem => item !== undefined))
    }
    setAutonomy(autonomyOf(settings))
    if (typeof list.error === "string") {
      setError(list.error)
    } else {
      setError(undefined)
      setItems((Array.isArray(list.items) ? list.items : []).map(toItem).filter((item): item is ProposalItem => item !== undefined))
    }
    setLoaded(true)
  }

  /** Approve and revert ask first; reject is immediate. The reply is shown as its words. */
  const act = async (action: "approve" | "reject" | "revert", item: ProposalItem): Promise<void> => {
    if (action !== "reject") {
      const verb = t(action === "approve" ? "proposals.approve" : "proposals.revert")
      const sure = await ctx.ui.dialog.confirm({
        title: t(action === "approve" ? "proposals.approveTitle" : "proposals.revertTitle", { kind: kindLabel(item.kind) }),
        message: `${diffRows(item.diff).rows.join("\n") || t("proposals.noDiff")}\n\n${t(action === "approve" ? "proposals.approveNote" : "proposals.revertNote")}`,
        label: { confirm: verb, cancel: t("proposals.cancel") },
      })
      if (sure !== true) return
    }
    setBusy(true)
    const reply =
      action === "revert"
        ? await host.call("proposals.revert", { id: item.id })
        : await host.call("proposals.decide", { id: item.id, decision: action })
    setBusy(false)
    setNotice(replyText(reply))
    await load()
  }

  /** Approve (asks first) or reject one learn proposal through the learn controller. The reply is the controller's words. */
  const decideLearn = async (decision: "approve" | "reject", item: LearnItem): Promise<void> => {
    if (decision === "approve") {
      const sure = await ctx.ui.dialog.confirm({
        title: t("proposals.learn.approveTitle", { type: t(`proposals.learn.type.${item.type}`) }),
        message: `${item.title}\n\n${item.body.slice(0, 1200)}\n\n${t("proposals.learn.approveNote")}`,
        label: { confirm: t("proposals.approve"), cancel: t("proposals.cancel") },
      })
      if (sure !== true) return
    }
    setBusy(true)
    const reply = await host.call("learn.decide", { id: item.id, decision })
    setBusy(false)
    setNotice(reply.code === "learn-off" ? t("proposals.learn.off") : typeof reply.error === "string" ? reply.error : typeof reply.text === "string" && reply.text.trim() ? reply.text.trim() : t("proposals.done"))
    await load()
  }

  void load()
  host.onEvent((event) => {
    if ((event === "proposals.updated" || event === "learn.pending") && alive) void load()
  })
  onCleanup(() => {
    alive = false
  })

  const move = (delta: number) => setCursor(Math.min(Math.max(at() + delta, 0), Math.max(rows() - 1, 0)))

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      { bind: "up", title: t("proposals.keyPrev"), run: () => move(-1) },
      { bind: "k", title: t("proposals.keyPrev"), run: () => move(-1) },
      { bind: "down", title: t("proposals.keyNext"), run: () => move(1) },
      { bind: "j", title: t("proposals.keyNext"), run: () => move(1) },
      {
        bind: "a",
        title: t("proposals.keyApprove"),
        run: () => {
          const learn = selectedLearn()
          if (learn) return void decideLearn("approve", learn)
          const item = selected()
          if (item && canApprove(item, autonomy())) void act("approve", item)
        },
      },
      {
        bind: "x",
        title: t("proposals.keyReject"),
        run: () => {
          const learn = selectedLearn()
          if (learn) return void decideLearn("reject", learn)
          const item = selected()
          if (item && canReject(item)) void act("reject", item)
        },
      },
      {
        bind: "v",
        title: t("proposals.keyRevert"),
        run: () => {
          const item = selected()
          if (item && canRevert(item)) void act("revert", item)
        },
      },
      {
        bind: "f",
        title: t("proposals.keyStatus"),
        run: () => {
          setStatus(next<ProposalFilter["status"]>(["all", ...STATUSES], status()))
          setCursor(0)
        },
      },
      {
        bind: "g",
        title: t("proposals.keyKind"),
        run: () => {
          setKind(next<ProposalFilter["kind"]>(["all", ...KINDS], kind()))
          setCursor(0)
        },
      },
      {
        bind: "l",
        title: t("proposals.keyView"),
        run: () => {
          setView(view() === "learn" ? "changes" : "learn")
          setCursor(0)
        },
      },
      { bind: "r", title: t("proposals.keyReload"), run: () => void load() },
    ],
  }))

  const detail = (item: ProposalItem): JSX.Element => {
    const now = Date.now()
    const eff = autonomy() ? effectiveCeiling(item.ceiling, autonomy() as Autonomy) : undefined
    const evidence = evidenceLines(item.evidence)
    const diff = diffRows(item.diff)
    const watch = watchText(item.watch, now)
    const pending = pendingReason(item, autonomy())
    return (
      <box flexDirection="column" paddingTop={1}>
        <text fg={ctx.theme.text.muted}>
          {t("proposals.autonomyLine", {
            autonomy: autonomy() ? t(`proposals.autonomy.${autonomy()}`) : t("proposals.unknown"),
            ceiling: t(`proposals.autonomy.${item.ceiling}`),
            effective: autonomy() ? (eff ? t(`proposals.autonomy.${eff}`) : t("proposals.noneManual")) : t("proposals.unknown"),
            mode: item.mode ? t(`proposals.autonomy.${item.mode}`) : t("proposals.notApplied"),
          })}
        </text>
        <For each={evidence.lines}>{(line) => <text fg={ctx.theme.text.base}>{line}</text>}</For>
        <Show when={evidence.hidden > 0}>
          <text fg={ctx.theme.text.muted}>{sayCount(say, LOCALE, "proposals.moreEvidence", evidence.hidden)}</text>
        </Show>
        <For each={diff.rows}>{(line) => <text fg={ctx.theme.text.base}>{line}</text>}</For>
        <Show when={diff.hidden > 0}>
          <text fg={ctx.theme.text.muted}>{sayCount(say, LOCALE, "proposals.moreDiff", diff.hidden)}</text>
        </Show>
        <Show when={watch}>
          <text fg={ctx.theme.text.muted}>{watch}</text>
        </Show>
        <Show when={pending}>
          <text fg={ctx.theme.text.muted}>{pending}</text>
        </Show>
        <Show when={item.reason}>
          <text fg={ctx.theme.text.base}>{item.reason}</text>
        </Show>
      </box>
    )
  }

  const learnDetail = (item: LearnItem): JSX.Element => {
    const body = evidenceLines(item.body, 12)
    return (
      <box flexDirection="column" paddingTop={1}>
        <text fg={ctx.theme.text.muted}>{seenText(item)}</text>
        <Show when={item.flags.length > 0}>
          <text fg={ctx.theme.text.base}>{t("proposals.learn.flags", { flags: item.flags.join(", ") })}</text>
        </Show>
        <Show when={item.why}>
          <text fg={ctx.theme.text.muted}>{t("proposals.learn.why", { why: item.why })}</text>
        </Show>
        <For each={body.lines}>{(line) => <text fg={ctx.theme.text.base}>{line}</text>}</For>
        <Show when={body.hidden > 0}>
          <text fg={ctx.theme.text.muted}>{sayCount(say, LOCALE, "proposals.learn.moreBody", body.hidden)}</text>
        </Show>
        <Show when={item.evidence}>
          <text fg={ctx.theme.text.muted}>{t("proposals.learn.evidence", { evidence: item.evidence.slice(0, 400) })}</text>
        </Show>
      </box>
    )
  }

  const learnView = (): JSX.Element => (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.muted}>{t("proposals.view.learn", { count: learnItems().length })}</text>
      <Show when={loaded()} fallback={<text fg={ctx.theme.text.muted}>{t("proposals.learn.loading")}</text>}>
        <Show
          when={learnError() === undefined}
          fallback={<text fg={ctx.theme.text.base}>{t("proposals.learn.error", { error: learnError() ?? "" })}</text>}
        >
          <Show when={learnItems().length > 0} fallback={<text fg={ctx.theme.text.muted}>{t("proposals.learn.none")}</text>}>
            <For each={learnItems()}>
              {(item, index) => (
                <text
                  fg={index() === at() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}
                  attributes={index() === at() ? TextAttributes.BOLD : undefined}
                >
                  {`${index() === at() ? "›" : " "} ${t(`proposals.learn.type.${item.type}`)} · ${item.title.slice(0, 80)} · ${item.sightings.count}× / ${item.sightings.sessions}`}
                </text>
              )}
            </For>
            <Show when={selectedLearn()} keyed>{(item: LearnItem) => learnDetail(item)}</Show>
          </Show>
        </Show>
      </Show>
      <Show when={busy()}>
        <text fg={ctx.theme.text.muted}>{t("proposals.working")}</text>
      </Show>
      <Show when={notice()}>
        <text fg={ctx.theme.text.muted}>{notice()}</text>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        {t("proposals.learn.hint")}
      </text>
    </box>
  )

  return (
    <Show when={view() === "changes"} fallback={learnView()}>
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.muted}>{t("proposals.view.changes", { count: learnItems().length })}</text>
      <text fg={ctx.theme.text.muted}>{t("proposals.filters", { status: t(`proposals.status.${status()}`), kind: t(`proposals.kind.${kind()}`) })}</text>
      <Show when={loaded()} fallback={<text fg={ctx.theme.text.muted}>{t("proposals.loading")}</text>}>
        <Show
          when={visible().length > 0}
          fallback={<text fg={ctx.theme.text.muted}>{items().length ? t("proposals.noMatch") : t("proposals.none")}</text>}
        >
          <For each={visible()}>
            {(item, index) => (
              <text
                fg={index() === cursor() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}
                attributes={index() === cursor() ? TextAttributes.BOLD : undefined}
              >
                {`${index() === cursor() ? "›" : " "} ${kindLabel(item.kind)} · ${t(`proposals.status.${item.status}`)} · ${firstLine(item.evidence)}`}
              </text>
            )}
          </For>
        </Show>
        <Show when={selected()} keyed>{(item: ProposalItem) => detail(item)}</Show>
      </Show>
      <Show when={error()}>
        <text fg={ctx.theme.text.base}>{error()}</text>
      </Show>
      <Show when={busy()}>
        <text fg={ctx.theme.text.muted}>{t("proposals.working")}</text>
      </Show>
      <Show when={notice()}>
        <text fg={ctx.theme.text.muted}>{notice()}</text>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        {t("proposals.hint")}
      </text>
    </box>
    </Show>
  )
}

export const wbProposalsTuiTab: WbTuiTab = {
  id: "proposals",
  title: say(LOCALE, "tab.proposals"),
  Body: (props) => <ProposalsBody host={props.host} />,
}
