/**
 * apex · plan en la app de escritorio: pestaña «Plan» en el panel lateral de la sesión (GUI experimental).
 *
 *   - La pestaña «Plan» aparece en la región lateral cuando está abierta. El comando de paleta «apex: plan»
 *     la abre en la sesión routed.
 *   - Lee la vista con el RPC `apex-ui` del servidor (rpc-ui.ts): `plan.view`. Vuelve a pedirla al cambiar de sesión.
 *   - Se actualiza en vivo con el evento `plan.updated`, filtrado por la raíz de la sesión que se muestra.
 *   - «Citar» adjunta el paso al compositor como cita nativa (composer.attach). Si no se puede citar, lo inserta en el prompt.
 *
 * Build: client/vite.config.ts genera dist/gui-experimental.cjs (vite + gui() de @opencode/plugin/gui/vite).
 * solid-js y @opencode/plugin/gui los provee la app: no se bundlean.
 */

import { createMemo, createResource, For, Match, onCleanup, Show, Switch } from "solid-js"
import { Command, Panel, Plugin } from "@opencode/plugin/gui"
import type { Context, IconName, MountedSession, PanelTab } from "@opencode/plugin/gui"
import {
  UI_RPC_DEFINITION,
  type PlanStepStatus,
  type PlanView,
  type PlanViewOutput,
  type PlanViewStep,
} from "../rpc-ui.js"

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

// Estilo sobrio oscuro (cadenas inline para no depender de hojas de estilo).
const ROOT =
  "padding:12px;box-sizing:border-box;height:100%;overflow:auto;background:#18181b;color:#d4d4d8;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;"
const HEAD = "display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;color:#a1a1aa;"
const GOAL = "margin:0 0 4px 0;color:#e4e4e7;white-space:pre-wrap;word-break:break-word;"
const ROW = "display:flex;align-items:flex-start;gap:8px;padding:4px 0;border-top:1px solid #27272a;"
const MUTED = "color:#71717a;margin:0;"
const ERROR = "color:#f87171;margin:0;white-space:pre-wrap;"
const BUTTON =
  "background:#27272a;color:#d4d4d8;border:1px solid #3f3f46;border-radius:4px;padding:2px 8px;cursor:pointer;font:inherit;white-space:nowrap;"

type Location = NonNullable<MountedSession["location"]>

/** Resultado de leer la vista: el plan (o null si la raíz no tiene lista), la raíz, o un error legible. */
type ViewState = { kind: "view"; rootID: string; view: PlanView | null } | { kind: "error"; message: string }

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
    return { kind: "view", rootID: out.rootID ?? "", view: out.plan ?? null }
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

/** Una fila del plan: estado, sangría, título, «espera a N», nota y el botón «Citar». */
function StepRow(props: { ctx: Context; view: PlanView; step: PlanViewStep }) {
  return (
    <div style={`${ROW}padding-left:${props.step.depth * 14}px;`}>
      <span style="width:1em;text-align:center;color:#a1a1aa;">{ICON[props.step.status]}</span>
      <div style="flex:1;min-width:0;">
        <div style="color:#e4e4e7;white-space:pre-wrap;word-break:break-word;">
          {props.step.id} {props.step.title}
        </div>
        <Show when={props.step.waitingOn?.length}>
          <div style={MUTED}>espera a {props.step.waitingOn?.join(", ")}</div>
        </Show>
        <Show when={props.step.note}>
          <div style={MUTED}>{props.step.note}</div>
        </Show>
      </div>
      <button type="button" style={BUTTON} onClick={() => citeStep(props.ctx, props.view, props.step)}>
        Citar
      </button>
    </div>
  )
}

/** Cuerpo de la pestaña con un plan: objetivo, avance y pasos. */
function PlanBody(props: { ctx: Context; view: PlanView }) {
  return (
    <>
      <p style={GOAL}>{props.view.goal}</p>
      <p style={MUTED}>
        plan v{props.view.version} · {props.view.progress.done}/{props.view.progress.total}
        {props.view.progress.current ? ` · ▶ ${props.view.progress.current.id} ${props.view.progress.current.title}` : ""}
      </p>
      <div style="margin-top:8px;">
        <For each={props.view.steps}>{(step) => <StepRow ctx={props.ctx} view={props.view} step={step} />}</For>
      </div>
    </>
  )
}

/** Contenido de la pestaña: lee el plan de la sesión routed y se actualiza en vivo. */
function PlanPanel(props: { session: MountedSession; ctx: Context }) {
  // Sin location (el servidor aún no la informa) no hay petición: el source es false.
  const [state, { refetch }] = createResource(
    () => (props.session.location ? { sessionID: props.session.id, location: props.session.location } : false),
    (source) => fetchView(props.session, source.sessionID, source.location),
  )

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

  return (
    <div style={ROOT}>
      <div style={HEAD}>
        <span>apex · plan</span>
        <button type="button" style={BUTTON} onClick={() => refetch()}>
          Actualizar
        </button>
      </div>
      <Switch fallback={<p style={MUTED}>{state.loading ? "cargando plan…" : "esperando al servidor…"}</p>}>
        <Match when={state()?.kind === "error"}>
          <p style={ERROR}>{errorOf()}</p>
        </Match>
        <Match when={view()}>{(current) => <PlanBody ctx={props.ctx} view={current()} />}</Match>
        <Match when={state()}>
          <p style={MUTED}>esta sesión no tiene plan de apex</p>
        </Match>
      </Switch>
    </div>
  )
}

export default Plugin.define({
  setup(ctx) {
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
