/**
 * TUI proposals tab of the workbench (WORKBENCH.md §3 W13). Lists the proposals of the envelope store (D10) with kind,
 * mode, ceiling, evidence, diff, status and watch window, and approves, rejects or reverts the one under the cursor.
 *
 *   - Reads `proposals.list` and `settings.get` (`workbench.autonomy`) on show and on `proposals.updated`.
 *   - Approve and revert ask first (dialog.confirm). Reject is immediate.
 *   - Keys: ↑/↓ or j/k move · a approve · x reject · v revert · f status filter · g kind filter · r reload.
 *   - Every server reply is shown as its words; a refusal is a notice, not a crash.
 *
 * The pure helpers below are copies of gui/wb-proposals.ts: this build cannot import gui/ (client/build.mjs only rewrites
 * the imports it knows). Keep them in step.
 */
import { createSignal, For, onCleanup, Show } from "solid-js"
import type { JSX } from "solid-js"
import { TextAttributes } from "@opentui/core"
import type { WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"

const KIND_LABEL: Record<ProposalKind, string> = {
  memory: "Memory",
  route: "Route",
  prompt: "Prompt",
  userFile: "User file",
  maintenance: "Maintenance",
  hex: "Hex vocabulary",
}
const KINDS: ProposalKind[] = ["memory", "route", "prompt", "userFile", "maintenance", "hex"]
const STATUSES: ProposalStatus[] = ["pending", "applied", "rejected", "reverted"]
const RANK: Record<Autonomy, number> = { manual: 0, supervised: 1, unattended: 2 }

type ProposalKind = "memory" | "route" | "prompt" | "userFile" | "maintenance" | "hex"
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
  if (watch.revertProposed) return "Regressed in the watch window: revert proposed"
  if (watch.until <= now) return "Watch window closed: the change is kept"
  return `Watched until ${new Date(watch.until).toISOString().slice(0, 10)}`
}

/** Why a pending proposal does not apply by itself. */
function pendingReason(item: ProposalItem, autonomy: Autonomy | undefined): string | undefined {
  if (item.status !== "pending") return undefined
  if (item.kind === "userFile") return "apex never applies user files (AGENTS.md, skills): apply it yourself, from the diff"
  if (autonomy === "manual") return "workbench.autonomy is manual: viewer only, nothing is applied"
  if (autonomy === "unattended" && item.ceiling === "supervised") return "ceiling is supervised: waits for you to approve"
  return "waits for you to approve"
}

const canApprove = (item: ProposalItem, autonomy: Autonomy | undefined): boolean =>
  item.status === "pending" && item.kind !== "userFile" && autonomy !== "manual"
const canReject = (item: ProposalItem): boolean => item.status === "pending"
const canRevert = (item: ProposalItem): boolean => item.status === "applied"

/** The reply of a decide or revert call in words. */
function replyText(reply: Record<string, unknown>): string {
  if (typeof reply.error === "string") return reply.error
  if (typeof reply.status === "string") return `Status: ${reply.status}`
  return "Done."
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

  let alive = true

  const visible = () => filterProposals(items(), { status: status(), kind: kind() })
  const selected = (): ProposalItem | undefined => visible()[Math.min(cursor(), Math.max(visible().length - 1, 0))]

  const load = async (): Promise<void> => {
    const [list, settings] = await Promise.all([host.call("proposals.list", {}), host.call("settings.get", { scope: "global" })])
    if (!alive) return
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
      const verb = action === "approve" ? "Approve" : "Revert"
      const sure = await ctx.ui.dialog.confirm({
        title: `${verb} ${KIND_LABEL[item.kind]} proposal`,
        message: `${diffRows(item.diff).rows.join("\n") || "(no diff)"}\n\n${action === "approve" ? "It is watched after applying." : "The change goes back to its snapshot."}`,
        label: { confirm: verb, cancel: "Cancel" },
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

  void load()
  host.onEvent((event) => {
    if (event === "proposals.updated" && alive) void load()
  })
  onCleanup(() => {
    alive = false
  })

  const move = (delta: number) => setCursor(Math.min(Math.max(cursor() + delta, 0), Math.max(visible().length - 1, 0)))

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      { bind: "up", title: "Previous proposal", run: () => move(-1) },
      { bind: "k", title: "Previous proposal", run: () => move(-1) },
      { bind: "down", title: "Next proposal", run: () => move(1) },
      { bind: "j", title: "Next proposal", run: () => move(1) },
      {
        bind: "a",
        title: "Approve",
        run: () => {
          const item = selected()
          if (item && canApprove(item, autonomy())) void act("approve", item)
        },
      },
      {
        bind: "x",
        title: "Reject",
        run: () => {
          const item = selected()
          if (item && canReject(item)) void act("reject", item)
        },
      },
      {
        bind: "v",
        title: "Revert",
        run: () => {
          const item = selected()
          if (item && canRevert(item)) void act("revert", item)
        },
      },
      {
        bind: "f",
        title: "Filter by status",
        run: () => {
          setStatus(next<ProposalFilter["status"]>(["all", ...STATUSES], status()))
          setCursor(0)
        },
      },
      {
        bind: "g",
        title: "Filter by kind",
        run: () => {
          setKind(next<ProposalFilter["kind"]>(["all", ...KINDS], kind()))
          setCursor(0)
        },
      },
      { bind: "r", title: "Reload", run: () => void load() },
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
          {`workbench.autonomy: ${autonomy() ?? "unknown"} · ceiling ${item.ceiling}${autonomy() ? ` · effective ${eff ?? "none (manual)"}` : ""} · mode ${item.mode ?? "not applied"}`}
        </text>
        <For each={evidence.lines}>{(line) => <text fg={ctx.theme.text.base}>{line}</text>}</For>
        <Show when={evidence.hidden > 0}>
          <text fg={ctx.theme.text.muted}>{`… ${evidence.hidden} more lines of evidence`}</text>
        </Show>
        <For each={diff.rows}>{(line) => <text fg={ctx.theme.text.base}>{line}</text>}</For>
        <Show when={diff.hidden > 0}>
          <text fg={ctx.theme.text.muted}>{`… ${diff.hidden} more lines of diff`}</text>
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

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.muted}>{`status: ${status()} · kind: ${kind()} · f status · g kind`}</text>
      <Show when={loaded()} fallback={<text fg={ctx.theme.text.muted}>Loading proposals…</text>}>
        <Show
          when={visible().length > 0}
          fallback={<text fg={ctx.theme.text.muted}>{items().length ? "No proposals match the filter." : "No proposals yet."}</text>}
        >
          <For each={visible()}>
            {(item, index) => (
              <text
                fg={index() === cursor() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}
                attributes={index() === cursor() ? TextAttributes.BOLD : undefined}
              >
                {`${index() === cursor() ? "›" : " "} ${KIND_LABEL[item.kind]} · ${item.status} · ${firstLine(item.evidence)}`}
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
        <text fg={ctx.theme.text.muted}>Working…</text>
      </Show>
      <Show when={notice()}>
        <text fg={ctx.theme.text.muted}>{notice()}</text>
      </Show>
      <text fg={ctx.theme.text.muted} paddingTop={1}>
        ↑/↓ move · a approve · x reject · v revert · r reload
      </text>
    </box>
  )
}

export const wbProposalsTuiTab: WbTuiTab = {
  id: "proposals",
  title: "Proposals",
  Body: (props) => <ProposalsBody host={props.host} />,
}
