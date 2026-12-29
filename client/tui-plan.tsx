/**
 * apex · plan in the TUI (docs/design/UI.md, capa 4). Moved out of client/tui.tsx in phase 0 of the workbench,
 * behaviour unchanged. client/tui.tsx calls `setupPlan(ctx)` once per plugin instance.
 *
 *   - `/plan` abre o cierra el panel lateral «apex.plan» de la sesión (si está fuera de una sesión, avisa).
 *   - El panel tiene el plan como árbol (los hijos con conectores), con estado, duración, dependencias
 *     («← 1, 2» de qué depende, «→ 6» qué depende de él) y el paso en curso resaltado. La cabecera
 *     lleva el avance (█░) y el tiempo total, que corre en vivo.
 *   - Teclas del panel (solo con el foco): ↑↓ / j k mueven el cursor, c cita el paso, d abre el plan
 *     detallado en el editor, f pantalla completa, g cambia de vista (lista → compacta → Gantt; se guarda en
 *     el almacén del TUI), Esc cierra.
 *   - El pie del prompt muestra el avance («plan 6/9 · ▶ 7») mientras la raíz tenga pasos abiertos.
 *
 * Refresco sin repintar: la vista vive en un store de solid-js. Cada `plan.updated` se aplica con
 * `reconcile(…, { key: "id", merge: true })`, así que los pasos son los mismos objetos y solo cambian
 * las propiedades que cambian. Las filas son `<For>` sobre el store, y la posición del cursor es el id
 * del paso (no el índice). El reloj es una sola señal de 1 s que solo leen los textos de duración del
 * paso en curso y del total; el intervalo no corre si el plan está cerrado y nada está en curso.
 *
 * Datos: RPC `apex-ui` del servidor (rpc-ui.ts): `plan.view` para leer, `plan.detail` para el detalle y el
 * evento `plan.updated` para refrescar. Los tiempos se cuentan con la hora del servidor (`now`), así que el
 * desfase del reloj local no los altera.
 */

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import {
  UI_RPC_DEFINITION,
  type PlanDetail,
  type PlanStepStatus,
  type PlanUpdatedEvent,
  type PlanView,
  type PlanViewOutput,
  type PlanViewStep,
} from "../rpc-ui.js"
import { barRows, stateWord, type BarRow } from "../gui/plan-bar-model.js"
import { formatDuration as formatDurationIn, localeFromEnv, localeOf } from "../gui/i18n.js"
import { say as sayText, type EN } from "../gui/plan-text.js"

type Context = Plugin.Context

/** The words follow the terminal's language (LC_ALL, LC_MESSAGES, LANG), read once. */
const locale = localeOf(localeFromEnv())
const say = (key: keyof typeof EN, vars?: Record<string, string | number>): string => sayText(locale, key, vars)

const ICON: Record<PlanStepStatus, string> = {
  pending: "·",
  "in-progress": "▶",
  delivered: "✓",
  blocked: "⏸",
  failed: "✗",
  skipped: "–",
}

/** Pasos que cuentan como abiertos para el pie (los mismos que «pasos sin terminar»). */
const OPEN: ReadonlySet<PlanStepStatus> = new Set<PlanStepStatus>(["pending", "in-progress", "blocked"])

/** Programas que son paginadores: abren el detalle en solo lectura, sin «copia» que avisar. */
const PAGER_NAMES: ReadonlySet<string> = new Set(["less", "more", "most", "bat", "moar"])

/**
 * Vistas del panel. Las recorre la tecla g. Copia de core/plan-views.ts (este módulo no puede importar core/:
 * client/build.mjs solo transforma los ficheros de client/ y rpc-ui.ts). Mantener ambas en sintonía.
 */
export const PLAN_MODES = ["list", "compact", "gantt"] as const
export type PlanMode = (typeof PLAN_MODES)[number]

/** Un valor guardado que no es una vista conocida cae en la lista, la vista de siempre. */
export function parsePlanMode(value: unknown): PlanMode {
  return (PLAN_MODES as readonly unknown[]).includes(value) ? (value as PlanMode) : "list"
}

/** Siguiente vista al pulsar g: lista → compacta → Gantt → lista. */
export function nextPlanMode(mode: PlanMode): PlanMode {
  return PLAN_MODES[(PLAN_MODES.indexOf(mode) + 1) % PLAN_MODES.length] ?? "list"
}

/** Capa del Gantt tal como la devuelve `plan.gantt` (core/plan-gantt.ts, rpc-ui.ts). */
export interface TuiGanttLayout {
  rootID: string
  t0: number
  t1: number
  ticks: { t: number; label: string }[]
  rows: {
    stepID: number
    label: string
    status: PlanStepStatus
    start?: number
    end?: number
    blocked: [number, number][]
    depth: number
    blockedApprox?: boolean
    blockedApproxIndex?: number
  }[]
}

/** Una fila por estado, para la columna de etiquetas del Gantt (copia de core/plan-gantt.ts). */
const GANTT_MARK: Record<PlanStepStatus, string> = {
  pending: " ",
  "in-progress": ">",
  delivered: "✓",
  blocked: "!",
  failed: "✗",
  skipped: "-",
}

const ganttClip = (text: string, width: number): string =>
  text.length <= width ? text.padEnd(width) : `${text.slice(0, Math.max(0, width - 1))}…`

/**
 * Gantt en texto, `width` columnas: columna de etiquetas (~30% del ancho, 8..40) y gráfica; dos líneas de
 * cabecera (ticks y marcas) y una por fila. █ tramo, ░ bloqueo, · reposo. Copia de ganttText (core/plan-gantt.ts):
 * este módulo no puede importar core/ (client/build.mjs solo transforma client/ y rpc-ui.ts). Mantener en sintonía.
 */
export function tuiGanttText(layout: TuiGanttLayout, width: number): string[] {
  const labelW = Math.max(8, Math.min(40, Math.floor(width * 0.3)))
  const cols = Math.max(10, width - labelW - 1)
  const span = layout.t1 - layout.t0
  const col = (t: number): number => Math.min(cols, Math.max(0, Math.floor(((t - layout.t0) / span) * cols)))
  const fill = (cells: string[], a: number, b: number, ch: string): void => {
    const c0 = Math.min(cols - 1, col(a))
    const c1 = Math.min(cols, Math.max(c0 + 1, col(b)))
    for (let c = c0; c < c1; c++) cells[c] = ch
  }
  const pad = " ".repeat(labelW + 1)
  const labels = Array<string>(cols).fill(" ")
  const marks = Array<string>(cols).fill(" ")
  let nextFree = 0
  for (const tick of layout.ticks) {
    const at = Math.min(col(tick.t), cols - 1)
    const pos = Math.min(at, cols - tick.label.length)
    marks[at] = "|"
    if (pos < nextFree) continue
    for (let i = 0; i < tick.label.length; i++) labels[pos + i] = tick.label[i]!
    nextFree = pos + tick.label.length + 1
  }
  const lines = [pad + labels.join(""), pad + marks.join("")]
  for (const row of layout.rows) {
    const cells = Array<string>(cols).fill("·")
    if (row.start !== undefined) {
      fill(cells, row.start, row.end ?? layout.t1, "█")
      for (const [s, e] of row.blocked) fill(cells, s, e, "░")
    }
    const indent = "  ".repeat(Math.min(row.depth, Math.floor(labelW / 4)))
    lines.push(ganttClip(`${GANTT_MARK[row.status]} ${indent}${row.label}`, labelW) + " " + cells.join(""))
  }
  return lines
}

/** Una entrada del store: la vista y el desfase del reloj (hora del servidor − hora local al recibirla). */
interface Entry {
  view: PlanView
  offset: number
}

/** Duración legible en el idioma del terminal: «3 min», «1 h 04 min», «42 s». */
export const formatDuration = (ms: number): string => formatDurationIn(locale, ms)

/** Barra de avance en texto: █ por hecho, ░ por el resto. */
export function progressBar(done: number, total: number, width = 20): string {
  const filled = total > 0 ? Math.min(width, Math.round((done / total) * width)) : 0
  return "█".repeat(filled) + "░".repeat(width - filled)
}

/**
 * Prefijo de árbol de cada paso (en orden de vista): «├─ », «└─ » y las guías «│  » de sus ancestros.
 * Un paso tiene hermano después si, antes de que la profundidad baje de la suya, aparece otro al mismo nivel.
 */
export function treePrefixes(steps: readonly PlanViewStep[]): string[] {
  const hasSiblingAfter = (index: number, depth: number): boolean => {
    for (let j = index + 1; j < steps.length; j++) {
      const d = steps[j]?.depth ?? 0
      if (d < depth) return false
      if (d === depth) return true
    }
    return false
  }
  return steps.map((step, index) => {
    if (step.depth === 0) return ""
    let prefix = ""
    for (let level = 1; level < step.depth; level++) prefix += hasSiblingAfter(index, level) ? "│  " : "   "
    return prefix + (hasSiblingAfter(index, step.depth) ? "├─ " : "└─ ")
  })
}

/** Editor para el detalle: VISUAL, luego EDITOR, luego PAGER y less. `pager` = es un paginador (solo lectura). */
export function editorCommand(env: Record<string, string | undefined>): { command: string; pager: boolean } {
  const pick = (name: string): string | undefined => env[name]?.trim() || undefined
  const command = pick("VISUAL") ?? pick("EDITOR") ?? pick("PAGER") ?? "less"
  const program = command.split(/\s+/)[0] ?? ""
  return { command, pager: PAGER_NAMES.has(basename(program)) }
}

/** Entrecomillado para `sh -c`: una ruta con espacios o comillas no rompe el comando. */
const shellQuote = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`

const errorText = (error: unknown): string => (error as { message?: string } | undefined)?.message ?? String(error)

export function setupPlan(ctx: Context): () => void {
  const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)

  // Store por raíz de sesión. `null` = la raíz no tiene plan. Cada respuesta se reconcilia con lo que hay.
  const [views, setViews] = createStore<Record<string, Entry | null>>({})

  // Vista elegida con g: en el almacén del TUI, así sobrevive a reinicios y se sincroniza entre TUIs abiertas.
  const [saved, saveSaved] = ctx.storage.store<{ view: string }>("apex.plan.view", { initial: { view: "list" } })

  // `workbench.enabled` of the server (core/workbench-gate.ts). Off until the server says on.
  const [switchOn, setSwitchOn] = createSignal(false)
  const workbenchOn = (): boolean => switchOn()
  apex()["workbench.status"]({}, { location: ctx.location })
    .then((out) => setSwitchOn((out as { enabled?: unknown }).enabled === true))
    .catch(() => setSwitchOn(false))

  // Capa del Gantt por raíz. `version` es la versión del plan con la que se pidió; si el plan cambia, se repite.
  const [gantts, setGantts] = createStore<Record<string, { version: number; layout: TuiGanttLayout | null; error?: string }>>({})

  async function loadGantt(rootID: string, version: number): Promise<void> {
    try {
      const out = (await apex()["plan.gantt"]({ sessionID: rootID }, { location: ctx.location })) as TuiGanttLayout & { error?: string; code?: string }
      if (typeof out.error === "string" && out.code !== "no-plan") {
        setGantts(rootID, { version, layout: null, error: out.error })
        return
      }
      setGantts(rootID, { version, layout: typeof out.error === "string" ? null : out })
    } catch (error) {
      setGantts(rootID, { version, layout: null, error: errorText(error) })
    }
  }

  /** Aplica una vista al store sin repintar lo que no cambia: pasos por id, propiedades por valor. */
  function applyView(rootID: string, view: PlanView | null): void {
    if (!view) {
      setViews(rootID, null)
      return
    }
    const offset = view.now - Date.now()
    if (!views[rootID]) {
      setViews(rootID, { view, offset })
      return
    }
    setViews(rootID, "offset", offset)
    setViews(rootID, "view", reconcile(view, { key: "id", merge: true }))
  }

  // plan.bar: lo dice el servidor en cada respuesta de plan.view (no se sondea nada aparte).
  const [barOn, setBarOn] = createSignal(false)

  /** Pide la vista de la raíz y la aplica. Un fallo se lanza al llamador. */
  async function refresh(rootID: string): Promise<PlanView | null> {
    const out = (await apex()["plan.view"]({ sessionID: rootID }, { location: ctx.location })) as PlanViewOutput
    if (out.error) throw new Error(out.error)
    setBarOn(out.bar === true)
    const view = out.plan ?? null
    applyView(rootID, view)
    return view
  }

  // `plan.updated`: solo refresca las raíces que ya están en pantalla o en caché.
  const unsubscribe: unknown = apex().events.on("plan.updated", (event) => {
    const rootID = (event?.data as Partial<PlanUpdatedEvent> | undefined)?.rootID
    if (rootID && rootID in views) refresh(rootID).catch(() => undefined)
  })

  /** Copia la cita del paso (texto pegable en el prompt) por OSC 52 del renderer. */
  function cite(view: PlanView, step: PlanViewStep | undefined): void {
    if (!step) return
    const text = `[plan v${view.version} · step ${step.id}] ${step.title}`
    if (ctx.renderer.copyToClipboardOSC52(text)) {
      ctx.ui.toast.show({ message: say("citeCopied", { id: step.id }), variant: "success" })
    } else {
      ctx.ui.toast.show({ message: say("citeFailed", { text }), variant: "warning" })
    }
  }

  /**
   * Plan detallado: se lee del servidor (puede estar en otra máquina), se escribe en un directorio temporal
   * local y se abre con el editor. La TUI se suspende mientras dura el editor.
   */
  async function openDetail(rootID: string, view: PlanView): Promise<void> {
    if (!view.detail) {
      ctx.ui.toast.show({ message: say("noDetail"), variant: "info" })
      return
    }
    let detail: PlanDetail
    try {
      const out = (await apex()["plan.detail"]({ sessionID: rootID }, { location: ctx.location })) as PlanDetail | { error: string }
      if ("error" in out) {
        ctx.ui.toast.show({ message: say("detailFailed"), variant: "warning" })
        return
      }
      detail = out
    } catch (error) {
      ctx.ui.toast.show({ message: say("detailFailed"), variant: "warning" })
      return
    }

    const dir = mkdtempSync(join(tmpdir(), "apex-plan-"))
    const file = join(dir, `apex-plan-v${view.version}-detail.md`)
    try {
      writeFileSync(file, detail.markdown, "utf8")
      const { command, pager } = editorCommand(process.env)
      await ctx.renderer.suspend()
      let result: ReturnType<typeof spawnSync>
      try {
        result = spawnSync(`${command} ${shellQuote(file)}`, { shell: true, stdio: "inherit" })
      } finally {
        await ctx.renderer.resume()
      }
      if (result.error) {
        ctx.ui.toast.show({ message: say("editorFailed"), variant: "warning" })
      } else if (result.status !== 0 && result.status !== null) {
        ctx.ui.toast.show({ message: say("editorExit", { code: result.status }), variant: "warning" })
      } else if (!pager) {
        ctx.ui.toast.show({
          message: say("detailReadOnly"),
          variant: "info",
        })
      }
    } catch (error) {
      ctx.ui.toast.show({ message: say("editorFailed"), variant: "warning" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // --- Pie: «plan 6/9 · ▶ 7» -------------------------------------------------------

  function PlanFooter(props: { sessionID?: string }) {
    createEffect(
      on(
        () => props.sessionID,
        (sessionID) => {
          if (sessionID) refresh(ctx.data.session.root(sessionID)).catch(() => undefined)
        },
      ),
    )
    const line = (): string | undefined => {
      if (!props.sessionID) return undefined
      const view = views[ctx.data.session.root(props.sessionID)]?.view
      if (!view || !view.steps.some((step) => OPEN.has(step.status))) return undefined
      const { done, total, current } = view.progress
      return current ? say("footerCurrent", { done, total, id: current.id }) : say("footer", { done, total })
    }
    return (
      <Show when={line()}>
        <text>{line()}</text>
      </Show>
    )
  }

  const offFooter = ctx.ui.slot({
    append: "prompt.footer.status",
    render: (input) => <PlanFooter sessionID={input.sessionID} />,
  })

  // --- Barra del plan (plan.bar, 2.4.12) ------------------------------------------------
  // Slot `sidebar.content` (desde OpenCode 2.6.0). Compacta: junto a la conversación. Invisible sin plan o con el
  // ajuste apagado. Se refresca con `plan.updated` (el mismo evento y el mismo store que el panel y el pie); el
  // reloj es una señal de 1 s que solo corre mientras hay un paso en curso.

  function PlanBar(props: { sessionID: string }) {
    const root = (): string => ctx.data.session.root(props.sessionID)
    createEffect(on(root, (rootID) => void refresh(rootID).catch(() => undefined)))
    const [tick, setTick] = createSignal(Date.now())
    const entry = (): Entry | null | undefined => views[root()]
    const live = (): boolean => !!entry()?.view.steps.some((step) => step.status === "in-progress") && entry()?.view.closedAt === undefined
    createEffect(() => {
      if (!barOn() || !live()) return
      const timer = setInterval(() => setTick(Date.now()), 1000)
      onCleanup(() => clearInterval(timer))
    })
    const rows = createMemo((): BarRow[] | null => {
      const current = entry()
      if (!barOn() || !current) return null
      const view = current.view
      // Server time: local clock offset corrected, as in the panel.
      return barRows({ ...view, now: view.closedAt === undefined ? tick() + current.offset : view.now }, 34, 8, locale)
    })
    const toneColor = (tone: BarRow["tone"]): string => {
      const text = ctx.theme.text
      return tone === "good" ? text.feedback.success.base : tone === "bad" ? text.feedback.error.base : tone === "warn" ? text.feedback.warning.base : tone === "active" ? text.action.primary.focused : tone === "muted" ? text.muted : text.base
    }
    return (
      <Show when={rows()}>
        {(list: () => BarRow[]) => (
          <box flexDirection="column" flexShrink={0} paddingTop={1}>
            <For each={list()}>{(row) => <text fg={toneColor(row.tone)}>{row.text}</text>}</For>
          </box>
        )}
      </Show>
    )
  }

  const offBar = ctx.ui.slot({
    append: "sidebar.content",
    render: (input) => <PlanBar sessionID={input.sessionID} />,
  })

  // --- Panel lateral -----------------------------------------------------------------

  /** Dueño de un paso: la persona, build, o el subagente con su estado real (generando, ocioso, NEEDS, terminado). */
  const ownerLabel = (step: PlanViewStep): string => {
    if (step.owner === "person") return say("waitingOnYou")
    if (step.owner === "build") return say("owner.agent")
    const who = step.specialist ?? say("subagent")
    return step.ownerState ? say("ownerStateDot", { who, state: stateWord(step.ownerState, locale) }) : who
  }

  /** Color del icono según el estado, con los colores del tema. */
  const statusColor = (status: PlanStepStatus): string => {
    const text = ctx.theme.text
    switch (status) {
      case "delivered":
        return text.feedback.success.base
      case "in-progress":
        return text.action.primary.focused
      case "blocked":
        return text.feedback.warning.base
      case "failed":
        return text.feedback.error.base
      default:
        return text.muted
    }
  }

  /**
   * Una fila del árbol. Sus props son estables (el objeto del paso del store, funciones que leen memos),
   * así que solo se actualizan los textos o atributos cuyo valor cambia (prefijo, cursor, estado, duración).
   */
  function StepRow(props: {
    step: PlanViewStep
    prefixOf: (id: number) => string
    cursorId: () => number | undefined
    stepMs: (step: PlanViewStep) => number | undefined
  }) {
    // Memos con igualdad por valor: un cambio de cursor o de prefijo solo toca las filas afectadas.
    const prefix = createMemo(() => props.prefixOf(props.step.id))
    const cursor = createMemo(() => props.cursorId() === props.step.id)
    const current = createMemo(() => props.step.status === "in-progress")
    const ms = () => props.stepMs(props.step)
    return (
      <box flexDirection="column" id={`apex-step-${props.step.id}`} flexShrink={0}>
        <box flexDirection="row">
          <text fg={ctx.theme.text.muted} flexShrink={0}>
            {`${cursor() ? "›" : " "} ${prefix()}`}
          </text>
          <text fg={statusColor(props.step.status)} flexShrink={0}>
            {`${ICON[props.step.status]} `}
          </text>
          <text
            fg={current() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}
            attributes={cursor() || current() ? TextAttributes.BOLD : TextAttributes.NONE}
          >
            {`${props.step.id}. ${props.step.title}`}
          </text>
          <text fg={props.step.owner === "person" ? ctx.theme.text.feedback.warning.base : ctx.theme.text.muted} flexShrink={0}>
            {` · ${ownerLabel(props.step)}`}
          </text>
          <Show when={props.step.unverified}>
            <text fg={ctx.theme.text.feedback.warning.base} flexShrink={0}>
              {` · ${say("unverified")}`}
            </text>
          </Show>
          <Show when={ms() !== undefined}>
            <text fg={ctx.theme.text.muted} flexShrink={0}>
              {` · ${formatDuration(ms() ?? 0)}`}
            </text>
          </Show>
          <Show when={props.step.dependsOn?.length}>
            <text fg={ctx.theme.text.muted} flexShrink={0}>
              {` ← ${props.step.dependsOn?.join(", ")}`}
            </text>
          </Show>
          <Show when={props.step.dependents?.length}>
            <text fg={ctx.theme.text.muted} flexShrink={0}>
              {` → ${props.step.dependents?.join(", ")}`}
            </text>
          </Show>
        </box>
        <Show when={props.step.question}>
          <text fg={ctx.theme.text.feedback.warning.base}>{`${" ".repeat(4 + prefix().length)}${say("question", { question: props.step.question ?? "" })}`}</text>
        </Show>
        <Show when={props.step.note}>
          <text fg={ctx.theme.text.muted}>{`${" ".repeat(4 + prefix().length)}${props.step.note}`}</text>
        </Show>
      </box>
    )
  }

  /** Filas del Gantt a partir de la capa pedida por `plan.gantt`; se recalcula con el ancho y la versión. */
  function GanttLines(props: { width: number; rootID: string; viewVersion: number }) {
    const lines = createMemo(() => {
      const got = gantts[props.rootID]
      if (!got || got.version !== props.viewVersion) return undefined
      if (!got.layout) return { error: got.error ? say("ganttFailed") : say("ganttNone"), lines: [] as string[] }
      return { error: undefined, lines: tuiGanttText(got.layout, Math.max(20, props.width - 2)) }
    })
    return (
      <Show
        when={lines()}
        fallback={<text fg={ctx.theme.text.muted}>{say("ganttLoading")}</text>}
      >
        {(got: () => { error: string | undefined; lines: string[] }) => (
          <Show
            when={!got().error}
            fallback={<text fg={ctx.theme.text.feedback.warning.base}>{got().error}</text>}
          >
            <box flexDirection="column" flexShrink={0}>
              <For each={got().lines}>{(line) => <text fg={ctx.theme.text.base}>{line}</text>}</For>
              <text fg={ctx.theme.text.muted}>{say(got().lines.some((line: string) => line.includes("░")) ? "ganttTuiApprox" : "ganttTui")}</text>
            </box>
          </Show>
        )}
      </Show>
    )
  }

  function PlanPanel(props: {
    name: string
    sessionID: string
    width: number
    focused: boolean
    focus: () => void
    close: () => void
    toggleFullscreen: () => void
  }) {
    const root = () => ctx.data.session.root(props.sessionID)
    const entry = () => views[root()]
    const view = () => entry()?.view
    const loaded = () => root() in views
    const steps = () => view()?.steps ?? []
    // With the workbench switch off (`workbench.status`) the view stays on the list and g does nothing.
    const mode = (): PlanMode => (workbenchOn() ? parsePlanMode(saved.view) : "list")
    const cycleMode = (): void => {
      if (!workbenchOn()) return
      void saveSaved((draft) => {
        draft.view = nextPlanMode(mode())
      })
    }

    // En vista Gantt, la capa se pide al servidor y se repite cuando cambia la versión del plan.
    createEffect(() => {
      if (mode() !== "gantt") return
      const rootID = root()
      const v = view()
      if (!v) return
      const got = gantts[rootID]
      if (got && got.version === v.version) return
      void loadGantt(rootID, v.version)
    })

    // Reloj: una señal de 1 s, leída solo por los textos de duración. Sin plan abierto ni paso en curso, no corre.
    const serverNow = (): number => Date.now() + (entry()?.offset ?? 0)
    const [clock, setClock] = createSignal(serverNow())
    const live = createMemo(() => {
      const v = view()
      if (!v) return false
      return v.closedAt === undefined || v.steps.some((step) => step.status === "in-progress")
    })
    createEffect(() => {
      if (!live()) return
      setClock(untrack(serverNow))
      const timer = setInterval(() => setClock(serverNow()), 1000)
      onCleanup(() => clearInterval(timer))
    })

    /** Duración de un paso: en curso, desde su inicio (lee el reloj); cerrado, la del servidor. */
    const stepMs = (step: PlanViewStep): number | undefined => {
      if (step.status === "in-progress" && step.startedAt !== undefined) return clock() - step.startedAt
      return step.durationMs
    }

    /** Prefijo de árbol por id: un memo que solo cambia cuando cambia la estructura. */
    const prefixes = createMemo(() => {
      const list = steps()
      const pre = treePrefixes(list)
      return new Map(list.map((step, index) => [step.id, pre[index] ?? ""] as const))
    })
    const prefixOf = (id: number): string => prefixes().get(id) ?? ""

    // Cursor por id: sobrevive a los refrescos. Sin cursor válido, el paso en curso o el primero.
    const [cursorID, setCursorID] = createSignal<number | undefined>(undefined)
    const cursorId = createMemo((): number | undefined => {
      const list = steps()
      const wanted = cursorID()
      if (wanted !== undefined && list.some((step) => step.id === wanted)) return wanted
      return (list.find((step) => step.status === "in-progress") ?? list[0])?.id
    })

    let scroll: { scrollChildIntoView(child: string): void } | undefined

    const move = (delta: number): void => {
      const list = steps()
      if (list.length === 0) return
      const index = list.findIndex((step) => step.id === cursorId())
      const next = Math.min(list.length - 1, Math.max(0, index + delta))
      const step = list[next]
      if (!step) return
      setCursorID(step.id)
      // La vista Gantt no tiene filas con id: solo la lista y la compacta se desplazan al paso.
      if (mode() !== "gantt") scroll?.scrollChildIntoView(`apex-step-${step.id}`)
    }

    createEffect(
      on(
        () => props.sessionID,
        (sessionID) => {
          setCursorID(undefined)
          refresh(ctx.data.session.root(sessionID)).catch(() => undefined)
        },
      ),
    )

    // El panel toma el foco al abrirse: las teclas funcionan sin clic.
    onMount(() => props.focus())

    // Teclas: solo mientras el panel tiene el foco. El layer nace con el componente y muere con él.
    ctx.keymap.layer(() => ({
      mode: "global",
      enabled: () => props.focused,
      commands: [
        { bind: "up", title: say("keyPrevious"), run: () => move(-1) },
        { bind: "k", title: say("keyPrevious"), run: () => move(-1) },
        { bind: "down", title: say("keyNext"), run: () => move(1) },
        { bind: "j", title: say("keyNext"), run: () => move(1) },
        {
          bind: "c",
          title: say("keyQuote"),
          run: () => {
            const v = view()
            const step = steps().find((candidate) => candidate.id === cursorId())
            if (v) cite(v, step)
          },
        },
        {
          bind: "d",
          title: say("keyDetail"),
          run: () => {
            const v = view()
            if (v) void openDetail(root(), v)
          },
        },
        { bind: "f", title: say("keyFullscreen"), run: () => props.toggleFullscreen() },
        { bind: "g", title: say("keyCycle"), run: cycleMode },
        { bind: "escape", title: say("keyClose"), run: () => props.close() },
      ],
    }))

    /** Total del plan: cerrado, el del servidor; abierto, desde su creación con el reloj corregido. */
    const totalMs = (): number => {
      const v = view()
      if (!v) return 0
      return v.closedAt !== undefined ? v.elapsedMs : clock() - v.createdAt
    }

    return (
      <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={1} paddingRight={1}>
        <Show
          when={view()}
          fallback={<text fg={ctx.theme.text.muted}>{loaded() ? say("noPlan") : say("planLoading")}</text>}
        >
          <box flexDirection="column" flexGrow={1} minHeight={0}>
            <box flexDirection="column" flexShrink={0}>
              <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
                {say("planVersion", { version: view()?.version ?? "" })}
              </text>
              <text fg={ctx.theme.text.base}>{view()?.goal ?? ""}</text>
              <Show when={view()?.header}>
                <text fg={ctx.theme.text.feedback.warning.base}>{view()?.header ?? ""}</text>
              </Show>
              <Show when={(view()?.processes.length ?? 0) > 0}>
                <text fg={ctx.theme.text.muted}>
                  {say("background", { list: (view()?.processes ?? []).map((proc) => say("process", { pid: proc.pid, head: proc.head })).join(" · ") })}
                </text>
              </Show>
              <box flexDirection="row">
                <text fg={ctx.theme.text.muted}>
                  {say("progressLine", { bar: progressBar(view()?.progress.done ?? 0, view()?.progress.total ?? 0), done: view()?.progress.done ?? 0, total: view()?.progress.total ?? 0 })}
                </text>
                <text fg={ctx.theme.text.muted}>{` · ${formatDuration(totalMs())}`}</text>
              </box>
              <Show when={view()?.detail}>
                <text fg={ctx.theme.text.muted}>{say("detailPath", { path: view()?.detail?.path ?? "" })}</text>
              </Show>
            </box>
            <scrollbox
              ref={(element: unknown) => (scroll = element as typeof scroll)}
              flexGrow={1}
              minHeight={0}
              paddingTop={1}
            >
              <box flexDirection="column">
                <Show when={mode() === "list"}>
                  <For each={steps()}>
                    {(step) => <StepRow step={step} prefixOf={prefixOf} cursorId={cursorId} stepMs={stepMs} />}
                  </For>
                </Show>
                <Show when={mode() === "compact"}>
                  <For each={steps()}>
                    {(step) => (
                      <box flexDirection="row" id={`apex-step-${step.id}`} flexShrink={0} paddingLeft={Math.min(step.depth, 6) * 2}>
                        <text fg={statusColor(step.status)} flexShrink={0}>
                          {`${cursorId() === step.id ? "›" : " "}${ICON[step.status]} `}
                        </text>
                        <text fg={ctx.theme.text.base} attributes={cursorId() === step.id ? TextAttributes.BOLD : TextAttributes.NONE}>
                          {`${step.id}. ${step.title}`}
                        </text>
                        <text fg={ctx.theme.text.muted} flexShrink={0}>
                          {` · ${ownerLabel(step)}${step.durationMs !== undefined ? ` · ${formatDuration(stepMs(step) ?? 0)}` : ""}`}
                        </text>
                      </box>
                    )}
                  </For>
                </Show>
                <Show when={mode() === "gantt"}>
                  <GanttLines width={props.width} rootID={root()} viewVersion={view()?.version ?? 0} />
                </Show>
              </box>
            </scrollbox>
            <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
              {say("viewLine", { mode: say(`mode.${mode()}`) })}
            </text>
          </box>
        </Show>
      </box>
    )
  }

  const offPanel = ctx.ui.slot({
    append: "session.panel",
    render: (panel) => (
      <Show when={panel.name === "apex.plan"}>
        <PlanPanel
          name={panel.name}
          sessionID={panel.sessionID}
          width={panel.width}
          focused={panel.focused}
          focus={panel.focus}
          close={panel.close}
          toggleFullscreen={panel.toggleFullscreen}
        />
      </Show>
    ),
  })

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "apex-tui-plan.panel",
        title: say("tuiCommand"),
        group: "apex",
        palette: true,
        slash: { name: "plan" },
        run: () => {
          // Con el panel abierto, /plan lo cierra.
          if (ctx.ui.panel.current()?.name === "apex.plan") {
            ctx.ui.panel.close()
            return
          }
          if (ctx.ui.router.current().type !== "session" || !ctx.ui.panel.open("apex.plan")) {
            ctx.ui.toast.show({ message: say("openSessionFirst"), variant: "info" })
          }
        },
      },
    ],
  }))

  return () => {
    offBar()
    offFooter()
    offPanel()
    if (typeof unsubscribe === "function") (unsubscribe as () => void)()
  }
}
