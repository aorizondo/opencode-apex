/**
 * apex · plan en la TUI (docs/design/UI.md, capa 4).
 *
 *   - `/plan` abre o cierra el panel lateral «apex.plan» de la sesión (si está fuera de una sesión, avisa).
 *   - El panel tiene el plan como árbol (los hijos con conectores), con estado, duración, dependencias
 *     («← 1, 2» de qué depende, «→ 6» qué depende de él) y el paso en curso resaltado. La cabecera
 *     lleva el avance (█░) y el tiempo total, que corre en vivo.
 *   - Teclas del panel (solo con el foco): ↑↓ / j k mueven el cursor, c cita el paso, d abre el plan
 *     detallado en el editor, f pantalla completa, Esc cierra.
 *   - El pie del prompt muestra el avance («plan 6/9 · ▶ 7») mientras la raíz tenga pasos abiertos.
 *
 * Datos: RPC `apex-ui` del servidor (rpc-ui.ts): `plan.view` para leer, `plan.detail` para el detalle y el
 * evento `plan.updated` para refrescar. Los tiempos se cuentan con la hora del servidor (`now`), así que el
 * desfase del reloj local no los altera.
 *
 * Build: client/build.mjs genera dist/tui.js (y dist/rpc-ui.js, que este fichero importa).
 */

import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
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

/** Vista guardada con el desfase del reloj: `offset` = hora del servidor − hora local al recibirla. */
interface Snapshot {
  view: PlanView
  offset: number
}

/** Estructura pura: duración legible, «3m 12s», «1h 4m». */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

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

/** Pasos del panel con su prefijo de árbol. */
const rowsOf = (steps: readonly PlanViewStep[]): { step: PlanViewStep; prefix: string }[] => {
  const prefixes = treePrefixes(steps)
  return steps.map((step, index) => ({ step, prefix: prefixes[index] ?? "" }))
}

export default Plugin.define({
  id: "apex-tui-plan",
  setup(ctx) {
    const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)

    // Vista por raíz de sesión. `null` = la raíz no tiene plan (se guarda para no pedirlo a cada render).
    const [views, setViews] = createSignal<Record<string, Snapshot | null>>({})

    /** Pide la vista de la raíz y la guarda con el desfase del reloj. Un fallo se lanza al llamador. */
    async function refresh(rootID: string): Promise<PlanView | null> {
      const out = (await apex()["plan.view"]({ sessionID: rootID }, { location: ctx.location })) as PlanViewOutput
      if (out.error) throw new Error(out.error)
      const view = out.plan ?? null
      setViews((previous) => ({ ...previous, [rootID]: view ? { view, offset: view.now - Date.now() } : null }))
      return view
    }

    // `plan.updated`: solo refresca las raíces que ya están en pantalla o en caché.
    const unsubscribe: unknown = apex().events.on("plan.updated", (event) => {
      const rootID = (event?.data as Partial<PlanUpdatedEvent> | undefined)?.rootID
      if (rootID && rootID in views()) refresh(rootID).catch(() => undefined)
    })

    /** Copia la cita del paso (texto pegable en el prompt) por OSC 52 del renderer. */
    function cite(view: PlanView, step: PlanViewStep | undefined): void {
      if (!step) return
      const text = `[plan v${view.version} · paso ${step.id}] ${step.title}`
      if (ctx.renderer.copyToClipboardOSC52(text)) {
        ctx.ui.toast.show({ message: `Copiado: paso ${step.id} — pégalo en el prompt`, variant: "success" })
      } else {
        ctx.ui.toast.show({ message: `No pude copiar. Texto: ${text}`, variant: "warning" })
      }
    }

    /**
     * Plan detallado: se lee del servidor (puede estar en otra máquina), se escribe en un directorio temporal
     * local y se abre con el editor. La TUI se suspende mientras dura el editor.
     */
    async function openDetail(rootID: string, view: PlanView): Promise<void> {
      if (!view.detail) {
        ctx.ui.toast.show({ message: "Este plan no tiene plan detallado", variant: "info" })
        return
      }
      let detail: PlanDetail
      try {
        const out = (await apex()["plan.detail"]({ sessionID: rootID }, { location: ctx.location })) as PlanDetail | { error: string }
        if ("error" in out) {
          ctx.ui.toast.show({ message: `no se pudo leer el plan detallado: ${out.error}`, variant: "warning" })
          return
        }
        detail = out
      } catch (error) {
        ctx.ui.toast.show({ message: `no se pudo leer el plan detallado: ${errorText(error)}`, variant: "warning" })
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
          ctx.ui.toast.show({ message: `no se pudo abrir el editor: ${result.error.message}`, variant: "warning" })
        } else if (result.status !== 0 && result.status !== null) {
          ctx.ui.toast.show({ message: `el editor terminó con código ${result.status}`, variant: "warning" })
        } else if (!pager) {
          ctx.ui.toast.show({
            message: "Plan detallado: copia de solo lectura, los cambios no vuelven al plan",
            variant: "info",
          })
        }
      } catch (error) {
        ctx.ui.toast.show({ message: `no se pudo abrir el editor: ${errorText(error)}`, variant: "warning" })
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
        const view = views()[ctx.data.session.root(props.sessionID)]?.view
        if (!view || !view.steps.some((step) => OPEN.has(step.status))) return undefined
        const { done, total, current } = view.progress
        return `plan ${done}/${total}${current ? ` · ▶ ${current.id}` : ""}`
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

    // --- Panel lateral -----------------------------------------------------------------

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

    /** Una fila del árbol: cursor, prefijo, icono, título, duración y dependencias. La nota va debajo. */
    function StepRow(props: {
      step: PlanViewStep
      prefix: string
      cursor: boolean
      current: boolean
      duration: number | undefined
    }) {
      return (
        <box flexDirection="column" id={`apex-step-${props.step.id}`} flexShrink={0}>
          <box flexDirection="row">
            <text fg={ctx.theme.text.muted} flexShrink={0}>
              {`${props.cursor ? "›" : " "} ${props.prefix}`}
            </text>
            <text fg={statusColor(props.step.status)} flexShrink={0}>
              {`${ICON[props.step.status]} `}
            </text>
            <text
              fg={props.current ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}
              attributes={props.cursor || props.current ? TextAttributes.BOLD : TextAttributes.NONE}
            >
              {`${props.step.id}. ${props.step.title}`}
            </text>
            <Show when={props.duration !== undefined}>
              <text fg={ctx.theme.text.muted} flexShrink={0}>
                {` · ${formatDuration(props.duration ?? 0)}`}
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
          <Show when={props.step.note}>
            <text fg={ctx.theme.text.muted}>{`${" ".repeat(4 + props.prefix.length)}${props.step.note}`}</text>
          </Show>
        </box>
      )
    }

    function PlanPanel(props: {
      name: string
      sessionID: string
      focused: boolean
      focus: () => void
      close: () => void
      toggleFullscreen: () => void
    }) {
      const root = () => ctx.data.session.root(props.sessionID)
      const loaded = () => root() in views()
      const snapshot = (): Snapshot | null => views()[root()] ?? null

      // Reloj de 1 s, solo mientras el panel está montado: cuenta los tiempos en vivo.
      const [tick, setTick] = createSignal(0)
      const timer = setInterval(() => setTick((n) => n + 1), 1000)
      onCleanup(() => clearInterval(timer))

      /** Hora del servidor, corregida con el desfase de la última vista. */
      const serverNow = (): number => {
        tick()
        return Date.now() + (snapshot()?.offset ?? 0)
      }

      const durationOf = (step: PlanViewStep): number | undefined => {
        if (step.status === "in-progress" && step.startedAt !== undefined) return serverNow() - step.startedAt
        return step.durationMs
      }

      const steps = (): PlanViewStep[] => snapshot()?.view.steps ?? []

      // Cursor por id: sobrevive a los refrescos. Sin cursor, el paso en curso o el primero.
      const [cursorID, setCursorID] = createSignal<number | undefined>(undefined)
      const cursorIndex = (): number => {
        const list = steps()
        const byId = cursorID() === undefined ? -1 : list.findIndex((step) => step.id === cursorID())
        if (byId >= 0) return byId
        const inProgress = list.findIndex((step) => step.status === "in-progress")
        return inProgress >= 0 ? inProgress : 0
      }
      const cursorStep = (): PlanViewStep | undefined => steps()[cursorIndex()]

      let scroll: { scrollChildIntoView(child: string): void } | undefined

      const move = (delta: number): void => {
        const list = steps()
        if (list.length === 0) return
        const next = Math.min(list.length - 1, Math.max(0, cursorIndex() + delta))
        const step = list[next]
        if (!step) return
        setCursorID(step.id)
        scroll?.scrollChildIntoView(`apex-step-${step.id}`)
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
          { bind: "up", title: "Paso anterior", run: () => move(-1) },
          { bind: "k", title: "Paso anterior", run: () => move(-1) },
          { bind: "down", title: "Paso siguiente", run: () => move(1) },
          { bind: "j", title: "Paso siguiente", run: () => move(1) },
          {
            bind: "c",
            title: "Citar paso",
            run: () => {
              const snap = snapshot()
              if (snap) cite(snap.view, cursorStep())
            },
          },
          {
            bind: "d",
            title: "Plan detallado",
            run: () => {
              const snap = snapshot()
              if (snap) void openDetail(root(), snap.view)
            },
          },
          { bind: "f", title: "Pantalla completa", run: () => props.toggleFullscreen() },
          { bind: "escape", title: "Cerrar panel", run: () => props.close() },
        ],
      }))

      const barLine = (view: PlanView): string => {
        const { done, total } = view.progress
        const elapsed = view.closedAt !== undefined ? view.elapsedMs : serverNow() - view.createdAt
        return `${progressBar(done, total)} ${done}/${total} hechos · ${formatDuration(elapsed)}`
      }

      return (
        <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={1} paddingRight={1}>
          <Show
            when={snapshot()}
            fallback={<text fg={ctx.theme.text.muted}>{loaded() ? "Esta sesión no tiene plan" : "cargando plan…"}</text>}
          >
            <box flexDirection="column" flexGrow={1} minHeight={0}>
                <box flexDirection="column" flexShrink={0}>
                  <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
                    {`Plan v${snapshot()!.view.version}`}
                  </text>
                  <text fg={ctx.theme.text.base}>{snapshot()!.view.goal}</text>
                  <text fg={ctx.theme.text.muted}>{barLine(snapshot()!.view)}</text>
                </box>
                <scrollbox
                  ref={(element: unknown) => (scroll = element as typeof scroll)}
                  flexGrow={1}
                  minHeight={0}
                  paddingTop={1}
                >
                  <box flexDirection="column">
                    <For each={rowsOf(steps())}>
                      {(row) => (
                        <StepRow
                          step={row.step}
                          prefix={row.prefix}
                          cursor={cursorStep()?.id === row.step.id}
                          current={row.step.status === "in-progress"}
                          duration={durationOf(row.step)}
                        />
                      )}
                    </For>
                  </box>
                </scrollbox>
                <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
                  ↑↓ paso · c citar · d detalle · f pantalla completa · Esc cerrar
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
          title: "apex: plan",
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
              ctx.ui.toast.show({ message: "Abre una sesión primero", variant: "info" })
            }
          },
        },
      ],
    }))

    return () => {
      offFooter()
      offPanel()
      if (typeof unsubscribe === "function") (unsubscribe as () => void)()
    }
  },
})
