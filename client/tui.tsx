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
 * Refresco sin repintar: la vista vive en un store de solid-js. Cada `plan.updated` se aplica con
 * `reconcile(…, { key: "id", merge: true })`, así que los pasos son los mismos objetos y solo cambian
 * las propiedades que cambian. Las filas son `<For>` sobre el store, y la posición del cursor es el id
 * del paso (no el índice). El reloj es una sola señal de 1 s que solo leen los textos de duración del
 * paso en curso y del total; el intervalo no corre si el plan está cerrado y nada está en curso.
 *
 * Datos: RPC `apex-ui` del servidor (rpc-ui.ts): `plan.view` para leer, `plan.detail` para el detalle y el
 * evento `plan.updated` para refrescar. Los tiempos se cuentan con la hora del servidor (`now`), así que el
 * desfase del reloj local no los altera.
 *
 * Build: client/build.mjs genera dist/tui.js (y dist/rpc-ui.js, que este fichero importa).
 */

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import {
  UI_RPC_DEFINITION,
  type PlanDetail,
  type PlanStepStatus,
  type PlanUpdatedEvent,
  maskText,
  stepMask,
  type CredClaimGranted,
  type CredClaimOutput,
  type CredRequestEvent,
  type PlanView,
  type PlanViewOutput,
  type PlanViewStep,
} from "../rpc-ui.js"

/** Peticiones de credenciales que esta TUI reclamó y aún no ha contestado (para avisar de `cred.settled`). */
const tuiOpenRequests = new Set<string>()

/** Respuesta de `cred.submit` / `cred.cancel`. Nunca lleva valores. */
type CredAck = { status?: string; error?: string }

/** Tiempo de vida de lo mostrado (`show`): igual que el TTL del servidor. */
const CRED_SHOW_TTL_MS = 5 * 60_000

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

/** Una entrada del store: la vista y el desfase del reloj (hora del servidor − hora local al recibirla). */
interface Entry {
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

export default Plugin.define({
  id: "apex-tui-plan",
  setup(ctx) {
    const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)

    // Store por raíz de sesión. `null` = la raíz no tiene plan. Cada respuesta se reconcilia con lo que hay.
    const [views, setViews] = createStore<Record<string, Entry | null>>({})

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

    /** Pide la vista de la raíz y la aplica. Un fallo se lanza al llamador. */
    async function refresh(rootID: string): Promise<PlanView | null> {
      const out = (await apex()["plan.view"]({ sessionID: rootID }, { location: ctx.location })) as PlanViewOutput
      if (out.error) throw new Error(out.error)
      const view = out.plan ?? null
      applyView(rootID, view)
      return view
    }

    // `plan.updated`: solo refresca las raíces que ya están en pantalla o en caché.
    const unsubscribe: unknown = apex().events.on("plan.updated", (event) => {
      const rootID = (event?.data as Partial<PlanUpdatedEvent> | undefined)?.rootID
      if (rootID && rootID in views) refresh(rootID).catch(() => undefined)
    })

    // --- Credenciales (core/cred-ui.ts): entrada enmascarada, mostrar y aprobar. El valor llega solo en la
    // respuesta de `cred.claim` y vive en esta caja; al cerrar se envía el acuse o la cancelación y se borra.
    /** Llamada de credenciales: un fallo de red sale como error sin cuerpo (nunca con un valor). */
    const credCall = (
      method: "cred.submit" | "cred.cancel",
      requestID: string,
      token: string,
      fields?: Record<string, unknown>,
    ): Promise<CredAck> =>
      Promise.resolve(apex()[method]({ requestID, token, ...(fields ? { fields } : {}) }, { location: ctx.location })).then(
        (ack) => ack as CredAck,
      )

    function CredEntry(props: { requestID: string; token: string; granted: CredClaimGranted }) {
      const fields = () => props.granted.fields ?? []
      // Start on the first required field that is still empty (usually the secret), else the first field.
      const [index, setIndex] = createSignal(Math.max(0, fields().findIndex((field) => field.required && (field.value ?? "") === "")))
      const [texts, setTexts] = createSignal<string[]>(fields().map((field) => field.value ?? ""))
      const [error, setError] = createSignal<string | undefined>(undefined)
      let settled = false

      const cancel = () => {
        if (settled) return
        settled = true
        tuiOpenRequests.delete(props.requestID)
        void credCall("cred.cancel", props.requestID, props.token).catch(() => undefined)
      }
      const submit = async () => {
        if (settled) return
        const values = Object.fromEntries(fields().map((field, i) => [field.key, texts()[i] ?? ""]))
        try {
          const ack = await credCall("cred.submit", props.requestID, props.token, values)
          if (ack.status !== "accepted") return setError(ack.error ?? "not accepted")
          settled = true
          tuiOpenRequests.delete(props.requestID)
          ctx.ui.dialog.clear()
        } catch {
          setError("could not send the value")
        }
      }
      // Cerrar sin enviar (Esc, clic fuera): se cancela y no queda nada en memoria.
      onCleanup(() => {
        cancel()
        setTexts([])
      })

      useKeyboard((key) => {
        const step = stepMask(texts()[index()] ?? "", key)
        if (step.action === "cancel") return ctx.ui.dialog.clear()
        if (step.action === "submit") return index() >= fields().length - 1 ? void submit() : setIndex(index() + 1)
        if (step.action === "next") return setIndex(Math.min(index() + 1, fields().length - 1))
        if (step.action === "prev") return setIndex(Math.max(index() - 1, 0))
        if (step.action === "edit") setTexts((prev) => prev.map((text, i) => (i === index() ? step.text : text)))
      })

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
            {props.granted.mode === "edit" ? "Edit" : "Add"} credential · {props.granted.name}
          </text>
          <For each={fields()}>
            {(field, i) => (
              <box flexDirection="column" marginTop={1}>
                <text fg={ctx.theme.text.muted}>
                  {field.title}
                  {field.required ? " *" : ""}
                </text>
                <text fg={i() === index() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}>
                  {(field.secret ? maskText(texts()[i()] ?? "") : (texts()[i()] ?? "")) + (i() === index() ? "▏" : "")}
                </text>
              </box>
            )}
          </For>
          <Show when={error()}>
            <text fg={ctx.theme.text.muted} marginTop={1}>
              {error()}
            </text>
          </Show>
          <text fg={ctx.theme.text.muted} marginTop={1}>
            tab / ↑↓ next field · enter submit · esc cancel
          </text>
        </box>
      )
    }

    /** Valores de un show ya aprobado (llegan en la respuesta de `cred.submit`). Se cierra sin más llamadas. */
    function CredShow(props: { name: string; reason?: string; items: { name: string; field: string; value: string }[] }) {
      // Pasado el TTL, se cierra y se olvidan los valores (el servidor ya lo dio por vencido).
      const timer = setTimeout(() => ctx.ui.dialog.clear(), CRED_SHOW_TTL_MS)
      onCleanup(() => clearTimeout(timer))
      useKeyboard((key) => {
        if (key.name === "return" || key.name === "escape") ctx.ui.dialog.clear()
      })

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
            {props.name}
          </text>
          <Show when={props.reason}>
            <text fg={ctx.theme.text.muted}>{props.reason}</text>
          </Show>
          <For each={props.items}>
            {(item) => (
              <box flexDirection="column" marginTop={1}>
                <text fg={ctx.theme.text.muted}>{item.field}</text>
                <text fg={ctx.theme.text.base}>{item.value}</text>
              </box>
            )}
          </For>
          <text fg={ctx.theme.text.muted} marginTop={1}>
            enter or esc to close · hidden after 5 min
          </text>
        </box>
      )
    }

    /** Reclama la petición y abre su caja. Solo la primera UI la obtiene; las demás reciben `claimed`. */
    async function openCredRequest(request: CredRequestEvent): Promise<void> {
      const reply = (await apex()["cred.claim"]({ requestID: request.requestID }, { location: ctx.location })) as CredClaimOutput
      if (!("status" in reply) || reply.status !== "granted") return
      const granted = reply
      const { requestID } = request
      const { token } = granted
      tuiOpenRequests.add(requestID)

      if (granted.kind === "entry") {
        ctx.ui.dialog.show(() => <CredEntry requestID={requestID} token={token} granted={granted} />)
        return
      }
      if (granted.kind === "show") {
        // Deny first (the server sends it first): Enter or Esc declines. Only "show" gets the values back.
        const choice = await ctx.ui.dialog.select({
          title: granted.title ?? "Show secrets",
          options: (granted.options ?? []).map((item) => ({ title: item.label, value: item.id, description: granted.description })),
        })
        tuiOpenRequests.delete(requestID)
        if (choice !== "show") {
          await credCall("cred.cancel", requestID, token).catch(() => undefined)
          return
        }
        const reply = (await credCall("cred.submit", requestID, token, { option: "show" })) as CredAck & { items?: { name: string; field: string; value: string }[] }
        if (reply.status !== "accepted" || !reply.items) return
        ctx.ui.dialog.show(() => <CredShow name={granted.name} reason={granted.reason} items={reply.items ?? []} />)
        return
      }
      // Aprobación: opciones del servidor; la elección y las escrituras son de la persona.
      const option = await ctx.ui.dialog.select({
        title: granted.title ?? "Approval",
        options: (granted.options ?? []).map((item) => ({ title: item.label, value: item.id, description: granted.description })),
      })
      tuiOpenRequests.delete(requestID)
      if (!option) {
        await credCall("cred.cancel", requestID, token).catch(() => undefined)
        return
      }
      const writes = granted.writesCheckbox ? (await ctx.ui.dialog.confirm({ title: "Allow writes?", message: granted.name })) === true : false
      await credCall("cred.submit", requestID, token, { option, writes }).catch(() => undefined)
    }

    const offCred: unknown = apex().events.on("cred.request", (event) => {
      const data = event?.data as Partial<CredRequestEvent> | undefined
      if (data?.requestID && data.sessionID) openCredRequest(data as CredRequestEvent).catch(() => undefined)
    })
    // `cred.settled`: otra vía (formulario del móvil, GUI) contestó una petición que esta TUI tenía abierta.
    // Su caja se cierra (`dialog.clear`); si la TUI no la cerrara, su respuesta llega como `gone`.
    const offSettled: unknown = apex().events.on("cred.settled", (event) => {
      const requestID = (event?.data as { requestID?: unknown } | undefined)?.requestID
      if (typeof requestID === "string" && tuiOpenRequests.delete(requestID)) {
        try {
          ctx.ui.dialog.clear()
        } catch {
          // la caja ya estaba cerrada
        }
        ctx.ui.toast.show({ message: "A credential request was answered elsewhere (mobile app or desktop).", variant: "info" })
      }
    })

    /** Copia la cita del paso (texto pegable en el prompt) por OSC 52 del renderer. */
    function cite(view: PlanView, step: PlanViewStep | undefined): void {
      if (!step) return
      const text = `[plan v${view.version} · step ${step.id}] ${step.title}`
      if (ctx.renderer.copyToClipboardOSC52(text)) {
        ctx.ui.toast.show({ message: `Copied: step ${step.id} — paste it in the prompt`, variant: "success" })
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
        ctx.ui.toast.show({ message: "This plan has no detail file", variant: "info" })
        return
      }
      let detail: PlanDetail
      try {
        const out = (await apex()["plan.detail"]({ sessionID: rootID }, { location: ctx.location })) as PlanDetail | { error: string }
        if ("error" in out) {
          ctx.ui.toast.show({ message: `could not read plan detail: ${out.error}`, variant: "warning" })
          return
        }
        detail = out
      } catch (error) {
        ctx.ui.toast.show({ message: `could not read plan detail: ${errorText(error)}`, variant: "warning" })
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
          ctx.ui.toast.show({ message: `could not open editor: ${result.error.message}`, variant: "warning" })
        } else if (result.status !== 0 && result.status !== null) {
          ctx.ui.toast.show({ message: `editor exited with code ${result.status}`, variant: "warning" })
        } else if (!pager) {
          ctx.ui.toast.show({
            message: "Plan detail: read-only copy; changes do not go back to the plan",
            variant: "info",
          })
        }
      } catch (error) {
        ctx.ui.toast.show({ message: `could not open editor: ${errorText(error)}`, variant: "warning" })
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

    /** Dueño de un paso: la persona, build, o el subagente con su estado real (generando, ocioso, NEEDS, terminado). */
    const ownerLabel = (step: PlanViewStep): string => {
      if (step.owner === "person") return "waiting on you"
      if (step.owner === "build") return "build"
      const who = step.specialist ?? "subagent"
      const state = step.ownerState === "needs" ? "NEEDS" : (step.ownerState ?? "")
      return state ? `${who} · ${state}` : who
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
                {" · unverified"}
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
            <text fg={ctx.theme.text.feedback.warning.base}>{`${" ".repeat(4 + prefix().length)}question: ${props.step.question}`}</text>
          </Show>
          <Show when={props.step.note}>
            <text fg={ctx.theme.text.muted}>{`${" ".repeat(4 + prefix().length)}${props.step.note}`}</text>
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
      const entry = () => views[root()]
      const view = () => entry()?.view
      const loaded = () => root() in views
      const steps = () => view()?.steps ?? []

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
          { bind: "up", title: "Previous step", run: () => move(-1) },
          { bind: "k", title: "Previous step", run: () => move(-1) },
          { bind: "down", title: "Next step", run: () => move(1) },
          { bind: "j", title: "Next step", run: () => move(1) },
          {
            bind: "c",
            title: "Quote step",
            run: () => {
              const v = view()
              const step = steps().find((candidate) => candidate.id === cursorId())
              if (v) cite(v, step)
            },
          },
          {
            bind: "d",
            title: "Plan detail",
            run: () => {
              const v = view()
              if (v) void openDetail(root(), v)
            },
          },
          { bind: "f", title: "Fullscreen", run: () => props.toggleFullscreen() },
          { bind: "escape", title: "Close panel", run: () => props.close() },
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
            fallback={<text fg={ctx.theme.text.muted}>{loaded() ? "This session has no plan" : "loading plan…"}</text>}
          >
            <box flexDirection="column" flexGrow={1} minHeight={0}>
              <box flexDirection="column" flexShrink={0}>
                <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
                  {`Plan v${view()?.version ?? ""}`}
                </text>
                <text fg={ctx.theme.text.base}>{view()?.goal ?? ""}</text>
                <Show when={view()?.header}>
                  <text fg={ctx.theme.text.feedback.warning.base}>{view()?.header ?? ""}</text>
                </Show>
                <Show when={(view()?.processes.length ?? 0) > 0}>
                  <text fg={ctx.theme.text.muted}>
                    {`background: ${(view()?.processes ?? []).map((proc) => `pid ${proc.pid} ${proc.head}`).join(" · ")}`}
                  </text>
                </Show>
                <box flexDirection="row">
                  <text fg={ctx.theme.text.muted}>
                    {`${progressBar(view()?.progress.done ?? 0, view()?.progress.total ?? 0)} ${view()?.progress.done ?? 0}/${view()?.progress.total ?? 0} done`}
                  </text>
                  <text fg={ctx.theme.text.muted}>{` · ${formatDuration(totalMs())}`}</text>
                </box>
              </box>
              <scrollbox
                ref={(element: unknown) => (scroll = element as typeof scroll)}
                flexGrow={1}
                minHeight={0}
                paddingTop={1}
              >
                <box flexDirection="column">
                  <For each={steps()}>
                    {(step) => <StepRow step={step} prefixOf={prefixOf} cursorId={cursorId} stepMs={stepMs} />}
                  </For>
                </box>
              </scrollbox>
              <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
                ↑↓ step · c quote · d detail · f fullscreen · Esc close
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
              ctx.ui.toast.show({ message: "Open a session first", variant: "info" })
            }
          },
        },
      ],
    }))

    return () => {
      offFooter()
      offPanel()
      if (typeof unsubscribe === "function") (unsubscribe as () => void)()
      if (typeof offCred === "function") (offCred as () => void)()
      if (typeof offSettled === "function") (offSettled as () => void)()
    }
  },
})
