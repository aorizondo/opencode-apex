/**
 * apex · plan en la app de escritorio: pestaña «Plan» en el panel lateral de la sesión (GUI experimental).
 *
 *   - La pestaña «Plan» aparece en la región lateral cuando está abierta. El comando «apex: plan» (y `/plan`
 *     en el compositor) la abre en la sesión que se ve.
 *   - Vista rica: objetivo, barra de progreso, tiempo total en vivo, paso en curso, árbol de pasos con líneas
 *     guía, chips de estado y de dependencias, duración por paso y «Citar». El plan detallado (el fichero)
 *     se abre en el panel derecho con ctx.links.open.
 *   - Lee la vista con el RPC `apex-ui` del servidor de la sesión (rpc-ui.ts): `plan.view`. Vuelve a pedirla al
 *     cambiar de sesión, y con el evento `plan.updated` filtrado por la raíz que se muestra.
 *   - Reloj de 1 s mientras la pestaña está montada. La hora del servidor (`now` de la vista) corrige el desfase.
 *   - «Citar» adjunta el paso al compositor como cita nativa (composer.attach). Si no se puede citar, lo inserta en el prompt.
 *
 * Build: client/vite.config.mts genera dist/gui-experimental.cjs (vite + gui() de @opencode/plugin/gui/vite).
 * solid-js y @opencode/plugin/gui los provee la app: no se bundlean. El CSS entra con ?inline y ctx.add(Style).
 */

import { createMemo, createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import { Command, Panel, Plugin, Style } from "@opencode/plugin/gui"
import type { Context, IconName, MountedSession, PanelTab } from "@opencode/plugin/gui"
import {
  UI_RPC_DEFINITION,
  type PlanStepStatus,
  type PlanView,
  type PlanViewOutput,
  type PlanViewStep,
} from "../rpc-ui.js"
import css from "./gui.css?inline"

// Pestaña única del panel. Constante: el host la reconoce entre sesiones.
const PLAN_TAB: PanelTab = { id: "plan", title: "Plan" }

// Icono de la cita: uno de la app (catálogo de iconos), el mismo que el de la lista de pasos.
const QUOTE_ICON: IconName = "checklist"

// Mismos iconos de estado que la TUI (client/tui.tsx).
const ICON: Record<PlanStepStatus, string> = {
  pending: "·",
  "in-progress": "▶",
  delivered: "✓",
  blocked: "⏸",
  failed: "✗",
  skipped: "–",
}

const STATUS_LABEL: Record<PlanStepStatus, string> = {
  pending: "pendiente",
  "in-progress": "en curso",
  delivered: "entregado",
  blocked: "bloqueado",
  failed: "fallido",
  skipped: "saltado",
}

/** Guía del árbol de un paso: una columna por nivel de sangría (`columns`) y el codo del propio paso (`last`). */
interface Guide {
  /** Columna de cada ancestro: línea vertical si ese ancestro tiene hermanos posteriores. */
  readonly columns: readonly boolean[]
  /** El paso es el último de sus hermanos: su codo no sigue hacia abajo. */
  readonly last: boolean
}

const NO_GUIDE: Guide = { columns: [], last: true }

type Location = NonNullable<MountedSession["location"]>

/**
 * Resultado de leer la vista: el plan (o null si la raíz no tiene lista), la raíz y el desfase del reloj
 * (`skewMs` = hora del servidor − hora local al recibirla), o un error legible.
 */
type ViewState =
  | { kind: "view"; rootID: string; view: PlanView | null; skewMs: number }
  | { kind: "error"; message: string }

/**
 * Pide la vista de la sesión AL SERVIDOR DE LA SESIÓN (`session.server.client`), no al local de la app
 * (`ctx.client`): con la app conectada a un servidor remoto, el local no conoce esa location («Location
 * not found», visto en vivo 2026-12-09). El cliente se lee aquí, al llamar: tras un reinicio del servidor
 * cambia. Todo va dentro del try para que ningún fallo llegue a createResource como error sin tratar.
 */
async function fetchView(session: MountedSession, sessionID: string, location: Location): Promise<ViewState> {
  try {
    const out = (await session.server.client.rpc(UI_RPC_DEFINITION)["plan.view"]({ sessionID }, { location })) as PlanViewOutput
    if (out.error) return { kind: "error", message: `apex: ${out.error}` }
    const view = out.plan ?? null
    return { kind: "view", rootID: out.rootID ?? "", view, skewMs: view ? view.now - Date.now() : 0 }
  } catch (error) {
    const message = (error as { message?: string } | undefined)?.message ?? String(error)
    return { kind: "error", message: `no se pudo leer el plan: ${message}` }
  }
}

/**
 * Cita un paso en el compositor de la sesión routed en este momento. `composer.quotable()` es false en una
 * sesión de subagente o con comandos de shell en curso: entonces el texto va al prompt como texto plano.
 */
function citeStep(ctx: Context, view: PlanView, step: PlanViewStep): void {
  const head = `[plan v${view.version} · paso ${step.id}] ${step.title}`
  const text = step.note ? `${head}\n${step.note}` : head
  const composer = ctx.screen.current()?.composer
  if (!composer) {
    ctx.toast.show({ title: "Abre una sesión primero" })
    return
  }
  if (composer.quotable()) {
    composer.attach({
      type: "quote",
      commentID: `apex-plan-${view.version}-${step.id}-${Date.now()}`,
      text,
      source: { label: "Plan", icon: QUOTE_ICON, subject: "the apex plan" },
    })
  } else {
    composer.insert(text)
  }
}

/** Duración legible: «45s», «3m 12s», «2h 5m». */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString()

/**
 * Guías del árbol para cada paso, según `parent` y el orden de la vista. Un ancestro dibuja su línea vertical
 * si tiene hermanos posteriores; el propio paso dibuja su codo (y el tramo que sigue si no es el último).
 */
function treeGuides(steps: readonly PlanViewStep[]): Map<number, Guide> {
  const byId = new Map(steps.map((step) => [step.id, step]))
  const withLaterSibling = new Set<number>()
  steps.forEach((step, index) => {
    const later = steps.slice(index + 1).some((other) => other.parent === step.parent && other.depth === step.depth)
    if (later) withLaterSibling.add(step.id)
  })

  const guides = new Map<number, Guide>()
  for (const step of steps) {
    const last = !withLaterSibling.has(step.id)
    if (step.depth === 0) {
      guides.set(step.id, { columns: [], last })
      continue
    }
    // Cadena de ancestros desde la raíz hasta el paso: chain[d] es el propio paso si la profundidad cuadra.
    const chain: PlanViewStep[] = [step]
    let current: PlanViewStep = step
    while (current.parent !== undefined) {
      const parent = byId.get(current.parent)
      if (!parent) break
      chain.unshift(parent)
      current = parent
    }
    const consistent = chain.length === step.depth + 1
    // Columnas 1..d-1: ancestros en niveles 1..d-1; la columna d es el codo del paso.
    const columns = Array.from({ length: step.depth - 1 }, (_, index) => {
      const ancestor = consistent ? chain[index + 1] : undefined
      return ancestor !== undefined && withLaterSibling.has(ancestor.id)
    })
    guides.set(step.id, { columns, last })
  }
  return guides
}

/** Ids que se resaltan al pasar sobre un paso: él mismo, de quien depende y quien depende de él. */
const related = (step: PlanViewStep): number[] => [step.id, ...(step.dependsOn ?? []), ...(step.dependents ?? [])]

/** Tiempo de un paso: en curso, el que lleva corriendo; cerrado, el que duró. */
function stepDuration(step: PlanViewStep, now: number): number | undefined {
  if (step.status === "in-progress" && step.startedAt !== undefined) return now - step.startedAt
  return step.durationMs
}

/** Un paso: guía del árbol, chip de estado, título, duración, dependencias, nota y «Citar». */
function StepRow(props: {
  ctx: Context
  view: PlanView
  step: PlanViewStep
  guide: Guide
  focus: readonly number[]
  setFocus: (ids: readonly number[]) => void
  now: number
}) {
  const ui = props.ctx.ui
  const duration = () => stepDuration(props.step, props.now)
  const rowClass = () =>
    [
      "apex-plan-row",
      `apex-plan-row--${props.step.status}`,
      props.focus.includes(props.step.id) ? "apex-plan-row--focus" : "",
    ]
      .filter(Boolean)
      .join(" ")
  const durationTip = () => {
    const start = props.step.startedAt
    if (start === undefined) return "sin empezar"
    const end = props.step.finishedAt === undefined ? "en curso" : clock(props.step.finishedAt)
    return `Inicio ${clock(start)} · Fin ${end}`
  }

  return (
    <div
      class={rowClass()}
      onMouseEnter={() => props.setFocus(related(props.step))}
      onMouseLeave={() => props.setFocus([])}
    >
      <span class="apex-plan-tree" aria-hidden="true">
        <For each={props.guide.columns}>
          {(line) => <span class={line ? "apex-plan-col apex-plan-col--line" : "apex-plan-col"} />}
        </For>
        <Show when={props.step.depth > 0}>
          <span
            class={
              props.guide.last
                ? "apex-plan-col apex-plan-col--last"
                : "apex-plan-col apex-plan-col--mid"
            }
          />
        </Show>
      </span>
      <div class="apex-plan-body">
        <div class="apex-plan-line">
          <span class={`apex-plan-chip apex-plan-chip--${props.step.status}`}>
            {ICON[props.step.status]} {STATUS_LABEL[props.step.status]}
          </span>
          <span class="apex-plan-title">
            <span class="apex-plan-id">{props.step.id}</span>
            {props.step.title}
          </span>
          <Show when={duration() !== undefined}>
            <ui.Tooltip value={durationTip()}>
              <span class="apex-plan-duration">{formatDuration(duration() ?? 0)}</span>
            </ui.Tooltip>
          </Show>
        </div>
        <Show when={props.step.waitingOn?.length}>
          <div class="apex-plan-waiting">espera a {props.step.waitingOn?.join(", ")}</div>
        </Show>
        <Show when={props.step.dependsOn?.length || props.step.dependents?.length}>
          <div class="apex-plan-chips">
            <Show when={props.step.dependsOn?.length}>
              <span
                class="apex-plan-chip apex-plan-chip--dep"
                onMouseEnter={() => props.setFocus(props.step.dependsOn ?? [])}
                onMouseLeave={() => props.setFocus(related(props.step))}
              >
                depende de {props.step.dependsOn?.join(", ")}
              </span>
            </Show>
            <Show when={props.step.dependents?.length}>
              <span
                class="apex-plan-chip apex-plan-chip--block"
                onMouseEnter={() => props.setFocus(props.step.dependents ?? [])}
                onMouseLeave={() => props.setFocus(related(props.step))}
              >
                bloquea a {props.step.dependents?.join(", ")}
              </span>
            </Show>
          </div>
        </Show>
        <Show when={props.step.note}>
          <div class="apex-plan-note">
            <ui.Markdown class="apex-plan-md" text={props.step.note ?? ""} />
          </div>
        </Show>
      </div>
      <div class="apex-plan-cite">
        <ui.Button
          size="small"
          variant="ghost-muted"
          icon="outline-quote"
          onClick={() => citeStep(props.ctx, props.view, props.step)}
        >
          Citar
        </ui.Button>
      </div>
    </div>
  )
}

/** Cuerpo de la pestaña con un plan: cabecera (objetivo, progreso, tiempos, detalle) y el árbol de pasos. */
function PlanBody(props: { ctx: Context; session: MountedSession; view: PlanView; now: number }) {
  const [focus, setFocus] = createSignal<readonly number[]>([])
  const guides = createMemo(() => treeGuides(props.view.steps))
  const ui = props.ctx.ui
  const pct = () =>
    props.view.progress.total > 0 ? Math.round((props.view.progress.done / props.view.progress.total) * 100) : 0
  const totalMs = () => (props.view.closedAt ?? props.now) - props.view.createdAt

  return (
    <>
      <header>
        <div class="apex-plan-goal">
          <ui.Markdown class="apex-plan-md" text={props.view.goal} />
        </div>
        <div class="apex-plan-progress">
          <div
            class="apex-plan-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={props.view.progress.total}
            aria-valuenow={props.view.progress.done}
          >
            <div class="apex-plan-bar-fill" style={`width:${pct()}%`} />
          </div>
          <span class="apex-plan-pct">
            {props.view.progress.done}/{props.view.progress.total} · {pct()}%
          </span>
        </div>
        <div class="apex-plan-meta">
          <span>
            tiempo total {formatDuration(totalMs())}
            {props.view.closedAt !== undefined ? " (cerrado)" : ""}
          </span>
          <Show when={props.view.progress.current}>
            {(current) => (
              <span>
                ▶ {current().id} {current().title}
              </span>
            )}
          </Show>
        </div>
        <Show when={props.view.detail}>
          {(detail) => (
            <div class="apex-plan-actions">
              <ui.Button
                size="small"
                variant="ghost"
                icon="file-document"
                onClick={() => props.ctx.links.open({ href: detail().path, session: props.session, exact: true })}
              >
                Plan detallado
              </ui.Button>
            </div>
          )}
        </Show>
      </header>
      <div class="apex-plan-list">
        <For each={props.view.steps}>
          {(step) => (
            <StepRow
              ctx={props.ctx}
              view={props.view}
              step={step}
              guide={guides().get(step.id) ?? NO_GUIDE}
              focus={focus()}
              setFocus={setFocus}
              now={props.now}
            />
          )}
        </For>
      </div>
    </>
  )
}

/** Contenido de la pestaña: lee el plan de la sesión routed, se actualiza en vivo y lleva el reloj. */
function PlanPanel(props: { session: MountedSession; ctx: Context }) {
  // Sin location (el servidor aún no la informa) no hay petición: el source es false.
  const [state, { refetch }] = createResource(
    () => (props.session.location ? { sessionID: props.session.id, location: props.session.location } : false),
    (source) => fetchView(props.session, source.sessionID, source.location),
  )

  // Reloj de 1 s, solo mientras la pestaña está montada. `serverNow` pasa a hora del servidor con el desfase.
  const [tick, setTick] = createSignal(0)
  const timer = setInterval(() => setTick((n) => n + 1), 1000)
  onCleanup(() => clearInterval(timer))
  const serverNow = () => {
    tick()
    const current = state()
    return Date.now() + (current?.kind === "view" ? current.skewMs : 0)
  }

  const view = createMemo(() => {
    const current = state()
    return current?.kind === "view" ? current.view : null
  })
  const errorOf = () => {
    const current = state()
    return current?.kind === "error" ? current.message : ""
  }

  // `plan.updated`: vuelve a pedir la vista solo si es la raíz que se muestra. El evento es solo en vivo y
  // llega del servidor de la sesión (el mismo al que se pide la vista).
  const off = props.session.server.client.rpc(UI_RPC_DEFINITION).events.on("plan.updated", (event) => {
    const current = state()
    if (current?.kind === "view" && current.rootID === event.data.rootID) refetch()
  })
  onCleanup(off)

  const ui = props.ctx.ui

  return (
    <div class="apex-plan-root">
      <div class="apex-plan-top">
        <span>apex · plan</span>
        <ui.Button size="small" variant="ghost" icon="refresh" onClick={() => refetch()}>
          Actualizar
        </ui.Button>
      </div>
      <Switch fallback={<p class="apex-plan-muted">{state.loading ? "cargando plan…" : "esperando al servidor…"}</p>}>
        <Match when={state()?.kind === "error"}>
          <p class="apex-plan-error">{errorOf()}</p>
        </Match>
        <Match when={view()}>
          {(current) => <PlanBody ctx={props.ctx} session={props.session} view={current()} now={serverNow()} />}
        </Match>
        <Match when={state()}>
          <p class="apex-plan-muted">esta sesión no tiene plan de apex</p>
        </Match>
      </Switch>
    </div>
  )
}

export default Plugin.define({
  setup(ctx) {
    // Estilos de la pestaña: el host los añade al documento mientras el plugin está activo.
    ctx.add(Style, css)

    // Pestaña «Plan» en la región lateral. Se lista mientras esté abierta en la sesión (la abre el comando).
    ctx.add(Panel, {
      id: PLAN_TAB.id,
      region: "side",
      list: (input) => (input.open.includes(PLAN_TAB.id) ? [PLAN_TAB] : []),
      render: (props) => <PlanPanel session={props.session} ctx={ctx} />,
    })

    // Paleta «apex: plan» y `/plan` en el compositor (como en la TUI): abre la pestaña en la sesión que se ve.
    ctx.add(Command, {
      id: "plan",
      title: "apex: plan",
      description: "Abre el plan de apex de la sesión",
      group: "apex",
      keywords: "plan pasos apex",
      slash: { name: "plan" },
      run: () => {
        const session = ctx.sessions.current()
        if (!session) {
          ctx.toast.show({ title: "Abre una sesión primero" })
          return
        }
        ctx.layout.open(`${ctx.id}:${PLAN_TAB.id}`, session)
      },
    })
  },
})
