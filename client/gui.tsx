/**
 * apex · plan en la app de escritorio: pestaña «Plan» en el panel lateral de la sesión (GUI experimental).
 *
 *   - La pestaña «Plan» aparece en la región lateral cuando está abierta. El comando «apex: plan» (y `/plan`
 *     en el compositor) la abre en la sesión que se ve.
 *   - Vista rica: objetivo, barra de progreso, tiempo total en vivo, paso en curso, árbol de pasos con líneas
 *     guía, chips de estado y de dependencias, duración por paso y «Citar». El plan detallado (el fichero)
 *     se abre en el panel derecho con ctx.links.open.
 *   - Lee la vista con el RPC `apex-ui` del servidor de la sesión (rpc-ui.ts): `plan.view`. Se pide al cambiar
 *     de sesión, al pulsar «Actualizar» y con el evento `plan.updated` filtrado por la raíz que se muestra.
 *
 * Sin repintados completos (ver el informe de la fase 6):
 *   - La vista vive en un store. Cada respuesta se aplica con `reconcile(..., { key: "id", merge: true })`:
 *     solo cambian los nodos de los campos que cambian; las filas (objetos con el mismo id) se conservan.
 *   - No hay rama de «cargando» al refrescar: mientras llega la respuesta se queda lo anterior. Un fallo de
 *     refresco es un aviso pequeño; la vista no se borra.
 *   - El reloj es una sola señal `now` (1 s). Solo la leen los componentes `Elapsed`, que muestran la duración
 *     de un paso en curso y el total de un plan abierto. Ningún memo de la vista depende de `now`.
 *   - El intervalo solo corre si hay algo que contar (plan abierto o paso en curso), y se pausa con la pestaña oculta.
 *
 * Build: client/vite.config.mts genera dist/gui-experimental.cjs (vite + gui() de @opencode/plugin/gui/vite).
 * solid-js y @opencode/plugin/gui los provee la app: no se bundlean. El CSS entra con ?inline y ctx.add(Style).
 */

import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Command, Panel, Plugin, SettingsPage, Style } from "@opencode/plugin/gui"
import type { Context, IconName, MountedSession, PanelTab } from "@opencode/plugin/gui"
import {
  UI_RPC_DEFINITION,
  type CredClaimGranted,
  type CredClaimOutput,
  type CredRequestEvent,
  type PlanStepStatus,
  type PlanView,
  type PlanViewOutput,
  type PlanViewStep,
} from "../rpc-ui.js"
import { apexSettingsPage, loadSettingsSchema } from "./settings-page.js"
import type { SettingRow } from "./settings-model.js"
import css from "./gui.css?inline"

/** Respuesta de `cred.submit` / `cred.cancel`. Solo un show aprobado lleva `items` (con valores), a esta respuesta. */
type CredAck = { status?: string; error?: string; items?: { name: string; field: string; value: string }[] }

/** Tiempo de vida de lo mostrado (`show`): igual que el TTL del servidor. */
const CRED_SHOW_TTL_MS = 5 * 60_000

/** Estilo en línea de las cajas de credenciales (la hoja del plan no las cubre). */
const CRED_ACTIONS = { display: "flex", gap: "8px", "flex-wrap": "wrap", "margin-top": "12px" } as const
const CRED_BOX = { display: "flex", "flex-direction": "column", gap: "10px", padding: "4px 0" } as const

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
  pending: "pending",
  "in-progress": "in progress",
  delivered: "delivered",
  blocked: "blocked",
  failed: "failed",
  skipped: "skipped",
}

/** Guía del árbol de un paso: una columna por nivel de sangría (`columns`) y el codo del propio paso (`last`). */
interface Guide {
  /** Columna de cada ancestro: línea vertical si ese ancestro tiene hermanos posteriores. */
  readonly columns: readonly boolean[]
  /** El paso es el último de sus hermanos: su codo no sigue hacia abajo. */
  readonly last: boolean
}

const NO_GUIDE: Guide = { columns: [], last: true }

/**
 * Pide la vista de la sesión AL SERVIDOR DE LA SESIÓN (`session.server.client`), no al local de la app
 * (`ctx.client`): con la app conectada a un servidor remoto, el local no conoce esa location («Location
 * not found», visto en vivo 2026-12-09). El cliente se lee aquí, al llamar: tras un reinicio del servidor
 * cambia.
 */
async function requestView(session: MountedSession, location: NonNullable<MountedSession["location"]>): Promise<PlanViewOutput> {
  return (await session.server.client.rpc(UI_RPC_DEFINITION)["plan.view"]({ sessionID: session.id }, { location })) as PlanViewOutput
}

/**
 * Cita un paso en el compositor de la sesión routed en este momento. `composer.quotable()` es false en una
 * sesión de subagente o con comandos de shell en curso: entonces el texto va al prompt como texto plano.
 */
function citeStep(ctx: Context, view: PlanView, step: PlanViewStep): void {
  const head = `[plan v${view.version} · step ${step.id}] ${step.title}`
  const text = step.note ? `${head}\n${step.note}` : head
  const composer = ctx.screen.current()?.composer
  if (!composer) {
    ctx.toast.show({ title: "Open a session first" })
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

const hora = (ms: number): string => new Date(ms).toLocaleTimeString()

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

/**
 * Tiempo transcurrido. Solo este componente lee el reloj (`clock`): cuando hay `to` (un paso cerrado, un plan
 * cerrado) no lee nada que cambie, y el texto es fijo. Es el único nodo que se repinta cada segundo.
 */
function Elapsed(props: { from: number; to?: number; clock: () => number }) {
  return <>{formatDuration((props.to ?? props.clock()) - props.from)}</>
}

/** Dueño de un paso en una etiqueta: la persona, build, o el subagente con su estado real (generando, ocioso, NEEDS, terminado). */
function ownerLabel(step: PlanViewStep): string {
  if (step.owner === "person") return "waiting on you"
  if (step.owner === "build") return "build"
  const who = step.specialist ?? "subagent"
  const state = step.ownerState === "needs" ? "NEEDS" : (step.ownerState ?? "")
  return state ? `${who} · ${state}` : who
}

/** Para un proceso de fondo: parar lo que la tarea arrancó (acción de la persona, sin modelo) y volver a pedir la vista. */
async function stopProcess(session: MountedSession, pid: number, after: () => void): Promise<void> {
  const location = session.location
  if (!location) return
  try {
    await session.server.client.rpc(UI_RPC_DEFINITION)["plan.stopProcess"]({ sessionID: session.id, pid }, { location })
  } finally {
    after()
  }
}

/** Un paso: guía del árbol, chip de estado, dueño, título, duración, dependencias, nota y «Citar». */
function StepRow(props: {
  ctx: Context
  view: PlanView
  step: PlanViewStep
  guide: Guide
  focus: readonly number[]
  setFocus: (ids: readonly number[]) => void
  clock: () => number
}) {
  const ui = props.ctx.ui
  const running = () => props.step.status === "in-progress" && props.step.startedAt !== undefined
  // Memos de cadena: el DOM solo se toca cuando la clase cambia de verdad (no en cada hover ni alta).
  const rowClass = createMemo(() =>
    [
      "apex-plan-row",
      `apex-plan-row--${props.step.status}`,
      props.focus.includes(props.step.id) ? "apex-plan-row--focus" : "",
    ]
      .filter(Boolean)
      .join(" "),
  )
  const elbowClass = createMemo(() =>
    props.guide.last ? "apex-plan-col apex-plan-col--last" : "apex-plan-col apex-plan-col--mid",
  )
  const durationTip = () => {
    const start = props.step.startedAt
    if (start === undefined) return "not started"
    const end = props.step.finishedAt === undefined ? "in progress" : hora(props.step.finishedAt)
    return `Start ${hora(start)} · End ${end}`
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
          <span class={elbowClass()} />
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
          <span class={`apex-plan-owner apex-plan-owner--${props.step.owner}`}>{ownerLabel(props.step)}</span>
          <Show when={props.step.unverified}>
            <span class="apex-plan-chip apex-plan-chip--block">unverified</span>
          </Show>
          <Show when={running() || props.step.durationMs !== undefined}>
            <ui.Tooltip value={durationTip()}>
              <span class="apex-plan-duration">
                <Show when={running()} fallback={formatDuration(props.step.durationMs ?? 0)}>
                  <Elapsed from={props.step.startedAt ?? 0} clock={props.clock} />
                </Show>
              </span>
            </ui.Tooltip>
          </Show>
        </div>
        <Show when={props.step.waitingOn?.length}>
          <div class="apex-plan-waiting">waits on {props.step.waitingOn?.join(", ")}</div>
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
                blocks {props.step.dependents?.join(", ")}
              </span>
            </Show>
          </div>
        </Show>
        <Show when={props.step.question}>
          <div class="apex-plan-waiting">question: {props.step.question}</div>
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
          Quote
        </ui.Button>
      </div>
    </div>
  )
}

/**
 * Cuerpo de la pestaña con un plan: cabecera (objetivo, progreso, tiempos, detalle) y el árbol de pasos.
 * `view` es el objeto del store: sus campos se leen donde se pintan, así que un refresco solo toca esos nodos.
 */
function PlanBody(props: { ctx: Context; session: MountedSession; view: PlanView; clock: () => number; refresh: () => void }) {
  const [focus, setFocus] = createSignal<readonly number[]>([])
  const guides = createMemo(() => treeGuides(props.view.steps))
  const ui = props.ctx.ui
  const pct = () =>
    props.view.progress.total > 0 ? Math.round((props.view.progress.done / props.view.progress.total) * 100) : 0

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
            total time <Elapsed from={props.view.createdAt} to={props.view.closedAt} clock={props.clock} />
            {props.view.closedAt !== undefined ? " (closed)" : ""}
          </span>
          <Show when={props.view.progress.current}>
            {(current) => (
              <span>
                ▶ {current().id} {current().title}
              </span>
            )}
          </Show>
        </div>
        <Show when={props.view.header}>
          <div class="apex-plan-waiting">{props.view.header}</div>
        </Show>
        <Show when={props.view.detail}>
          {(detail) => (
            <div class="apex-plan-actions">
              <ui.Button
                size="small"
                variant="ghost"
                icon="file-document"
                onClick={() => props.ctx.links.open({ href: detail().path, session: props.session, exact: true })}
              >
                Plan detail
              </ui.Button>
            </div>
          )}
        </Show>
        <Show when={props.view.processes.length > 0}>
          <div class="apex-plan-processes">
            <span class="apex-plan-muted">background processes</span>
            <For each={props.view.processes}>
              {(proc) => (
                <div class="apex-plan-process">
                  <code>pid {proc.pid}</code>
                  <span>{proc.head}</span>
                  <Show when={proc.ports.length > 0}>
                    <span class="apex-plan-muted">:{proc.ports.join(", :")}</span>
                  </Show>
                  <ui.Button size="small" variant="ghost" onClick={() => void stopProcess(props.session, proc.pid, props.refresh)}>
                    Stop
                  </ui.Button>
                </div>
              )}
            </For>
          </div>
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
              clock={props.clock}
            />
          )}
        </For>
      </div>
    </>
  )
}

/** Contenido de la pestaña: plan de la sesión routed en un store, refresco sin parpadeo y reloj mínimo. */
function PlanPanel(props: { session: MountedSession; ctx: Context }) {
  const ui = props.ctx.ui

  // La vista: un objeto del store, que se reconcilia con cada respuesta (las filas se conservan por id).
  const [store, setStore] = createStore<{ view: PlanView | null }>({ view: null })
  // Sesión a la que pertenece `store.view`: mientras no llegue su respuesta, no se pinta la de otra sesión.
  const [shownKey, setShownKey] = createSignal<string | undefined>(undefined)
  const [rootID, setRootID] = createSignal<string | undefined>(undefined)
  // Desfase del reloj: hora del servidor − hora local al recibir la vista.
  const [skew, setSkew] = createSignal(0)
  // Aviso de un refresco fallido; la vista anterior se queda.
  const [notice, setNotice] = createSignal<string | undefined>(undefined)

  // Un único reloj de 1 s. `clock` es la hora del servidor; solo la leen los componentes `Elapsed`.
  const [now, setNow] = createSignal(Date.now())
  const clock = () => now() + skew()

  // Raíz del panel: es el contenedor que hace scroll. Un refresco no la toca (el scroll se conserva); al
  // cambiar de sesión vuelve arriba.
  let rootEl: HTMLDivElement | undefined

  let requestSeq = 0
  async function refresh(): Promise<void> {
    const session = props.session
    const location = session.location
    if (!location) return
    const key = session.key
    const mine = ++requestSeq
    try {
      const out = await requestView(session, location)
      // Una respuesta vieja (otra petición la ha superado, o cambió la sesión): se descarta.
      if (mine !== requestSeq) return
      if (out.error) {
        setNotice(`apex: ${out.error}`)
        return
      }
      const plan = out.plan ?? null
      // El desfase solo se actualiza si cambia de verdad (>1 s): el jitter de red no debe reescribir los relojes.
      if (plan) {
        const measured = plan.now - Date.now()
        if (Math.abs(measured - skew()) > 1000) setSkew(measured)
      }
      setRootID(out.rootID ?? "")
      setStore("view", reconcile(plan, { key: "id", merge: true }))
      setShownKey(key)
      setNotice(undefined)
    } catch (error) {
      if (mine !== requestSeq) return
      const message = (error as { message?: string } | undefined)?.message ?? String(error)
      setNotice(`could not read plan: ${message}`)
    }
  }

  // Al tener sesión con location, se pide su plan. Cambiar de sesión dispara una petición nueva.
  createEffect(
    on(
      () => (props.session.location ? props.session.key : undefined),
      (key) => {
        if (key === undefined) return
        if (rootEl) rootEl.scrollTop = 0
        void refresh()
      },
    ),
  )

  // `plan.updated`: se vuelve a pedir solo si es la raíz que se muestra. El evento es solo en vivo y llega
  // del servidor de la sesión (el mismo al que se pide la vista).
  const off = props.session.server.client.rpc(UI_RPC_DEFINITION).events.on("plan.updated", (event) => {
    const root = rootID()
    if (root && event.data.rootID === root) void refresh()
  })
  onCleanup(off)

  // Hay algo que contar: plan abierto (el total corre) o algún paso en curso. Solo esto cambia el boolean;
  // ningún memo de la vista depende de `now`.
  const needsClock = createMemo(() => {
    const view = store.view
    return view !== null && (view.closedAt === undefined || view.steps.some((step) => step.status === "in-progress"))
  })

  let timer: ReturnType<typeof setInterval> | undefined
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"
  function startClock(): void {
    if (timer !== undefined || hidden()) return
    setNow(Date.now())
    timer = setInterval(() => setNow(Date.now()), 1000)
  }
  function stopClock(): void {
    if (timer === undefined) return
    clearInterval(timer)
    timer = undefined
  }
  createEffect(() => {
    if (needsClock()) startClock()
    else stopClock()
  })
  // Pestaña oculta: se para el intervalo; al volver, se reanuda si hay algo que contar.
  const onVisibility = () => {
    if (hidden()) stopClock()
    else if (needsClock()) startClock()
  }
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility)
  onCleanup(() => {
    stopClock()
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility)
  })

  // La vista se pinta solo si es de la sesión que se ve.
  const visiblePlan = () => (shownKey() === props.session.key ? store.view : null)
  const fallbackText = () => {
    if (!props.session.location) return "waiting for server…"
    if (shownKey() === props.session.key) return "this session has no apex plan"
    return "loading plan…"
  }

  return (
    <div class="apex-plan-root" ref={(el) => (rootEl = el)}>
      <div class="apex-plan-top">
        <span>apex · plan</span>
        <ui.Button size="small" variant="ghost" icon="refresh" onClick={() => void refresh()}>
          Refresh
        </ui.Button>
      </div>
      {/* Un fallo de refresco es un aviso: si hay vista, se queda y el aviso va pequeño encima. */}
      <Show when={notice()}>
        {(message) => <p class={visiblePlan() ? "apex-plan-notice" : "apex-plan-error"}>{message()}</p>}
      </Show>
      <Show when={visiblePlan()} fallback={<p class="apex-plan-muted">{fallbackText()}</p>}>
        {(view) => <PlanBody ctx={props.ctx} session={props.session} view={view()} clock={clock} refresh={() => void refresh()} />}
      </Show>
    </div>
  )
}

/** Llamada de credenciales ya con el token de la reclamación. Un rechazo se trata como fallo fijo. */
type CredSend = (method: "cred.submit" | "cred.cancel", fields?: Record<string, unknown>) => Promise<CredAck>

/**
 * Caja de entrada: campos de contraseña enmascarados (`Ui.TextInput type="password"`). Los valores viven en
 * señales de esta caja; al cerrar sin enviar se cancela, y al enviar se vacían. Nada va a un evento.
 */
function CredEntryDialog(props: { ctx: Context; granted: CredClaimGranted; send: CredSend; done: () => void }) {
  const ui = props.ctx.ui
  const fields = props.granted.fields ?? []
  const [values, setValues] = createSignal<Record<string, string>>(Object.fromEntries(fields.map((field) => [field.key, field.value ?? ""])))
  const [error, setError] = createSignal<string | undefined>(undefined)
  let settled = false

  const submit = async () => {
    if (settled) return
    try {
      const ack = await props.send("cred.submit", Object.fromEntries(fields.map((field) => [field.key, values()[field.key] ?? ""])))
      if (ack.status !== "accepted") return setError(ack.error ?? "not accepted")
      settled = true
      setValues({})
      props.done()
    } catch {
      setError("could not send the value")
    }
  }
  onCleanup(() => {
    if (!settled) {
      settled = true
      void props.send("cred.cancel").catch(() => undefined)
    }
    setValues({})
  })

  return (
    <div style={CRED_BOX}>
      <strong>
        {props.granted.mode === "edit" ? "Edit" : "Add"} credential · {props.granted.name}
      </strong>
      <For each={fields}>
        {(field) => (
          <ui.TextInput
            label={field.title}
            type={field.secret ? "password" : "text"}
            value={values()[field.key] ?? ""}
            placeholder={field.required ? "required" : undefined}
            onInput={(text) => setValues((prev) => ({ ...prev, [field.key]: text }))}
            onSubmit={() => void submit()}
          />
        )}
      </For>
      <Show when={error()}>{(message) => <p class="apex-plan-error">{message()}</p>}</Show>
      <div style={CRED_ACTIONS}>
        <ui.Button size="small" variant="ghost" onClick={() => props.done()}>
          Cancel
        </ui.Button>
        <ui.Button size="small" variant="submit" onClick={() => void submit()}>
          Save
        </ui.Button>
      </div>
    </div>
  )
}

/** Caja de `show`: los valores solo se pintan aquí. Se cierra con el TTL; al cerrar se acusa y se borra. */
/** Valores de un show ya aprobado (llegan en la respuesta de `cred.submit`). Se cierra sin más llamadas. */
function CredShowDialog(props: { ctx: Context; granted: CredClaimGranted; items: { name: string; field: string; value: string }[]; done: () => void }) {
  const ui = props.ctx.ui
  const timer = setTimeout(() => props.done(), CRED_SHOW_TTL_MS)
  onCleanup(() => clearTimeout(timer))

  return (
    <div style={CRED_BOX}>
      <strong>{props.granted.name}</strong>
      <Show when={props.granted.reason}>{(reason) => <p class="apex-plan-muted">{reason()}</p>}</Show>
      <For each={props.items}>
        {(item) => (
          <div style={CRED_BOX}>
            <span class="apex-plan-muted">{item.field}</span>
            <code>{item.value}</code>
          </div>
        )}
      </For>
      <div style={CRED_ACTIONS}>
        <ui.Button
          size="small"
          variant="ghost"
          onClick={() => props.done()}
        >
          Close
        </ui.Button>
      </div>
    </div>
  )
}

/** Caja de aprobación: opciones del servidor y, si lo pide, una casilla de escrituras (decide la persona). */
function CredApproveDialog(props: {
  ctx: Context
  granted: CredClaimGranted
  send: CredSend
  done: () => void
  /** Recibe la respuesta del submit (un show aprobado trae ahí sus valores). */
  onAnswer?: (option: string, ack: CredAck) => void
}) {
  const ui = props.ctx.ui
  const [writes, setWrites] = createSignal(false)
  let settled = false
  onCleanup(() => {
    if (!settled) {
      settled = true
      void props.send("cred.cancel").catch(() => undefined)
    }
  })
  const answer = (option: string) => {
    if (settled) return
    settled = true
    void props
      .send("cred.submit", { option, writes: props.granted.writesCheckbox === true && writes() })
      .then((ack) => props.onAnswer?.(option, ack))
      .catch(() => undefined)
    props.done()
  }

  return (
    <div style={CRED_BOX}>
      <strong>{props.granted.title ?? "Approval"}</strong>
      <Show when={props.granted.description}>{(text) => <p class="apex-plan-muted">{text()}</p>}</Show>
      <Show when={props.granted.writesCheckbox}>
        <label class="apex-plan-muted">
          <input type="checkbox" checked={writes()} onChange={(event) => setWrites(event.currentTarget.checked)} /> Allow writes
        </label>
      </Show>
      <div style={CRED_ACTIONS}>
        <For each={props.granted.options ?? []}>
          {(option) => (
            <ui.Button size="small" variant="submit" onClick={() => answer(option.id)}>
              {option.label}
            </ui.Button>
          )}
        </For>
        <ui.Button size="small" variant="ghost" onClick={() => props.done()}>
          Cancel
        </ui.Button>
      </div>
    </div>
  )
}

/**
 * Reclama una petición `cred.request` en el servidor que la emitió y abre su caja, en la sesión de la petición.
 * Solo la primera UI la obtiene; las demás reciben `claimed` y no hacen nada.
 */
async function openCredRequest(ctx: Context, serverID: string, request: CredRequestEvent): Promise<void> {
  const session = ctx.sessions.list().find((item) => item.id === request.sessionID && item.server.id === serverID)
  const server = ctx.servers.get(serverID)
  const location = session?.location
  if (!session || !location || !server) return
  const rpc = server.client.rpc(UI_RPC_DEFINITION)
  const reply = (await rpc["cred.claim"]({ requestID: request.requestID }, { location })) as CredClaimOutput
  if (!("status" in reply) || reply.status !== "granted") return
  const granted = reply
  const send: CredSend = (method, fields) =>
    Promise.resolve(
      rpc[method]({ requestID: request.requestID, token: granted.token, ...(fields ? { fields } : {}) }, { location }),
    ).then((ack) => ack as CredAck)

  // Cuando otra vía contesta (formulario del móvil, otra UI): `cred.settled` cierra esta caja. La caja de los
  // valores de un show no se registra: la aprobación ya se contestó y lo que se muestra no debe cerrarse.
  if (granted.kind === "entry") {
    ctx.dialogs.open((dialog) => {
      credClosers.set(request.requestID, () => dialog.close())
      return <CredEntryDialog ctx={ctx} granted={granted} send={send} done={() => dialog.close()} />
    })
  } else if (granted.kind === "show") {
    // Deny first; the values come back only in the reply to the submit that approves "show".
    ctx.dialogs.open((dialog) => {
      credClosers.set(request.requestID, () => dialog.close())
      return (
        <CredApproveDialog
          ctx={ctx}
          granted={granted}
          send={send}
          done={() => dialog.close()}
          onAnswer={(option, ack) => {
            credClosers.delete(request.requestID)
            if (option === "show" && ack.items) {
              ctx.dialogs.open((next) => <CredShowDialog ctx={ctx} granted={granted} items={ack.items ?? []} done={() => next.close()} />)
            }
          }}
        />
      )
    })
  } else {
    ctx.dialogs.open((dialog) => {
      credClosers.set(request.requestID, () => dialog.close())
      return <CredApproveDialog ctx={ctx} granted={granted} send={send} done={() => dialog.close()} />
    })
  }
}

/** Cajas de credenciales abiertas por requestID: `cred.settled` las cierra. */
const credClosers = new Map<string, () => void>()

export default Plugin.define({
  setup(ctx) {
    // Estilos de la pestaña: el host los añade al documento mientras el plugin está activo.
    ctx.add(Style, css)

    // Credenciales: cada servidor conocido escucha `cred.request`. Se sigue la lista de servidores (reactiva).
    const credSubs = new Map<string, () => void>()
    createEffect(() => {
      const ids = new Set(ctx.servers.list())
      for (const id of ids) {
        if (credSubs.has(id)) continue
        const server = ctx.servers.get(id)
        if (!server) continue
        const rpcEvents = server.client.rpc(UI_RPC_DEFINITION).events
        const offRequest = rpcEvents.on("cred.request", (event) => {
          void openCredRequest(ctx, id, event.data as unknown as CredRequestEvent).catch(() => undefined)
        })
        const offSettled = rpcEvents.on("cred.settled", (event) => {
          const requestID = (event.data as unknown as { requestID?: unknown }).requestID
          if (typeof requestID !== "string") return
          credClosers.get(requestID)?.()
          credClosers.delete(requestID)
        })
        credSubs.set(id, (() => {
          ;(offRequest as () => void)()
          ;(offSettled as () => void)()
        }) as () => void)
      }
      for (const [id, off] of credSubs) {
        if (ids.has(id)) continue
        off()
        credSubs.delete(id)
      }
    })
    onCleanup(() => {
      for (const off of credSubs.values()) off()
      credSubs.clear()
    })

    // Ajustes «apex» (Settings): el esquema da las entradas de búsqueda; se carga al tener una sesión enrutada.
    const [settingsSchema, setSettingsSchema] = createSignal<SettingRow[]>([])
    createEffect(() => {
      const session = ctx.sessions.current()
      if (!session?.location || settingsSchema().length > 0) return
      void loadSettingsSchema(session, setSettingsSchema).catch(() => undefined)
    })
    ctx.add(SettingsPage, apexSettingsPage(ctx, settingsSchema))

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
      description: "Open this session's apex plan",
      group: "apex",
      keywords: "plan steps apex",
      slash: { name: "plan" },
      run: () => {
        const session = ctx.sessions.current()
        if (!session) {
          ctx.toast.show({ title: "Open a session first" })
          return
        }
        ctx.layout.open(`${ctx.id}:${PLAN_TAB.id}`, session)
      },
    })
  },
})
