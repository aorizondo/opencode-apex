/**
 * apex · plan en la TUI, como /btw (docs/design/UI.md, capa 4).
 *
 *   - `/plan` (también «apex: plan» en la paleta) abre la lista del plan de la sesión: pasos con su
 *     estado y sangría. «c» cita el paso (copia al portapapeles); «v» o Enter abre el detalle.
 *   - El detalle se dibuja de los datos estructurados (PlanView), sin Markdown: cabecera, pasos con
 *     colores del tema y un scrollbox. ↑↓/j/k, PgUp/PgDn desplazan; «c» copia el plan en texto plano;
 *     Esc o «q» vuelven a la lista (el host llama onClose al cerrar, y ahí se reabre la lista).
 *   - El pie del prompt muestra el avance («plan 6/9 · ▶ 7») mientras la raíz tenga pasos abiertos.
 *
 * Datos: RPC `apex-ui` del servidor (rpc-ui.ts): `plan.view` para leer y el evento `plan.updated` para
 * refrescar el pie. El evento es solo en vivo; al abrir el pie se pide la vista.
 *
 * Build: client/build.mjs genera dist/tui.js (y dist/rpc-ui.js, que este fichero importa).
 */

import { createEffect, createSignal, For, on, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { UI_RPC_DEFINITION, type PlanStepStatus, type PlanUpdatedEvent, type PlanView, type PlanViewOutput } from "../rpc-ui.js"

type PlanStepView = PlanView["steps"][number]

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

/** Tras el paso actual: el host termina de cerrar el diálogo (desapila) antes de abrir el siguiente. */
const later = (task: () => void): void => {
  void Promise.resolve().then(task)
}

const errorText = (error: unknown): string => (error as { message?: string } | undefined)?.message ?? String(error)

/** Texto plano del plan entero: lo que copia «c» en el detalle. */
function planText(view: PlanView): string {
  const head = `Plan v${view.version} · ${view.progress.done}/${view.progress.total} — ${view.goal}`
  const lines = view.steps.map((step) => {
    const waiting = step.waitingOn?.length ? ` · espera a ${step.waitingOn.join(", ")}` : ""
    const note = step.note ? `\n${"  ".repeat(step.depth + 1)}${step.note}` : ""
    return `${"  ".repeat(step.depth)}${ICON[step.status]} ${step.id}. ${step.title}${waiting}${note}`
  })
  return [head, "", ...lines].join("\n")
}

export default Plugin.define({
  id: "apex-tui-plan",
  setup(ctx) {
    const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)

    // Vista por raíz de sesión. `null` = la raíz no tiene plan (se guarda para no pedirlo a cada render).
    const [views, setViews] = createSignal<Record<string, PlanView | null>>({})

    /** Pide la vista de la raíz y la guarda. Un fallo de red o de RPC se lanza al llamador, sin guardar nada. */
    async function refresh(rootID: string): Promise<PlanView | null> {
      const out = (await apex()["plan.view"]({ sessionID: rootID }, { location: ctx.location })) as PlanViewOutput
      if (out.error) throw new Error(out.error)
      const view = out.plan ?? null
      setViews((previous) => ({ ...previous, [rootID]: view }))
      return view
    }

    // `plan.updated`: solo refresca las raíces que ya están en pantalla o en caché.
    const unsubscribe: unknown = apex().events.on("plan.updated", (event) => {
      const rootID = (event?.data as Partial<PlanUpdatedEvent> | undefined)?.rootID
      if (rootID && rootID in views()) refresh(rootID).catch(() => undefined)
    })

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
        const view = views()[ctx.data.session.root(props.sessionID)]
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

    const offSlot = ctx.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <PlanFooter sessionID={input.sessionID} />,
    })

    // --- Lista (dialog.select): cita y paso al detalle ------------------------------

    const row = (step: PlanStepView): string => {
      const waiting = step.waitingOn?.length ? ` · espera a ${step.waitingOn.join(", ")}` : ""
      return `${ICON[step.status]} ${"  ".repeat(step.depth)}${step.id} ${step.title}${waiting}`
    }

    /** Pega en el portapapeles (OSC 52 por el renderer de OpenTUI) el paso citado. */
    function cite(view: PlanView, id: number): void {
      const step = view.steps.find((candidate) => candidate.id === id)
      const text = `[plan v${view.version} · paso ${id}] ${step?.title ?? ""}`
      if (ctx.renderer.copyToClipboardOSC52(text)) {
        ctx.ui.toast.show({ message: `Copiado: paso ${id} — pégalo en el prompt`, variant: "success" })
      } else {
        ctx.ui.toast.show({ message: `No pude copiar. Texto: ${text}`, variant: "warning" })
      }
    }

    /** Pide la vista fresca de la raíz y abre la lista. Sin plan, avisa y no abre nada. */
    async function openList(rootID: string): Promise<void> {
      let view: PlanView | null
      try {
        view = await refresh(rootID)
      } catch (error) {
        ctx.ui.toast.show({ message: `no se pudo leer el plan: ${errorText(error)}`, variant: "warning" })
        return
      }
      if (!view) {
        ctx.ui.toast.show({ message: "Esta sesión no tiene plan", variant: "info" })
        return
      }
      const current = view
      const picked = await ctx.ui.dialog.select<number>({
        title: `Plan v${current.version} · ${current.progress.done}/${current.progress.total} — ${current.goal}`,
        options: current.steps.map((step) => ({ title: row(step), value: step.id })),
        actions: [
          { bind: "c", title: "Citar", selection: "required", onTrigger: (id: number) => cite(current, id) },
          {
            bind: "v",
            title: "Ver",
            selection: "none",
            onTrigger: () => openDetail(rootID, current),
          },
        ],
      })
      if (picked !== undefined) openDetail(rootID, current)
    }

    /** Cierra la lista (si sigue abierta) y abre el detalle: Esc del detalle vuelve a una sola lista. */
    function openDetail(rootID: string, view: PlanView): void {
      ctx.ui.dialog.clear()
      later(() => showDetail(rootID, view))
    }

    // --- Detalle: render nativo con scroll y teclas -------------------------------

    /** Copia el plan entero en texto plano y avisa. */
    function copyPlan(view: PlanView): void {
      if (ctx.renderer.copyToClipboardOSC52(planText(view))) {
        ctx.ui.toast.show({ message: "Plan copiado", variant: "success" })
      } else {
        ctx.ui.toast.show({ message: "No pude copiar el plan", variant: "warning" })
      }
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

    function StepRow(props: { step: PlanStepView }) {
      const waiting = () => props.step.waitingOn?.join(", ")
      return (
        <box flexDirection="column" paddingLeft={props.step.depth * 2}>
          <box flexDirection="row">
            <text fg={statusColor(props.step.status)} flexShrink={0}>
              {`${ICON[props.step.status]} `}
            </text>
            <text fg={ctx.theme.text.base}>{`${props.step.id}. ${props.step.title}`}</text>
            <Show when={waiting()}>
              <text fg={ctx.theme.text.muted} flexShrink={0}>
                {` · espera a ${waiting()}`}
              </text>
            </Show>
          </box>
          <Show when={props.step.note}>
            <text fg={ctx.theme.text.muted} paddingLeft={2}>
              {props.step.note}
            </text>
          </Show>
        </box>
      )
    }

    function PlanDetail(props: { view: PlanView; onCopy: () => void; onClose: () => void }) {
      let scroll: { scrollBy(delta: number): void } | undefined
      // Página = 60 % de la altura, como /btw (mínimo 8 líneas).
      const page = () => Math.max(8, Math.floor(ctx.renderer.height * 0.6))

      // Solo mientras el detalle está montado: al cerrarlo, useKeyboard se da de baja.
      useKeyboard((key) => {
        switch (key.name) {
          case "up":
          case "k":
            scroll?.scrollBy(-1)
            return
          case "down":
          case "j":
            scroll?.scrollBy(1)
            return
          case "pageup":
            scroll?.scrollBy(-page())
            return
          case "pagedown":
            scroll?.scrollBy(page())
            return
          case "c":
            props.onCopy()
            return
          case "q":
            // clear() llama a onClose del detalle, que reabre la lista.
            props.onClose()
            return
        }
      })

      return (
        <box flexDirection="column" paddingTop={1} paddingBottom={1} paddingLeft={2} paddingRight={2}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
            {`Plan v${props.view.version}`}
          </text>
          <text fg={ctx.theme.text.base}>{props.view.goal}</text>
          <text fg={ctx.theme.text.muted}>{`${props.view.progress.done}/${props.view.progress.total} hechos`}</text>
          <scrollbox ref={(element: unknown) => (scroll = element as typeof scroll)} maxHeight={page()} paddingTop={1}>
            <box flexDirection="column">
              <For each={props.view.steps}>{(step) => <StepRow step={step} />}</For>
            </box>
          </scrollbox>
          <text fg={ctx.theme.text.muted} paddingTop={1}>
            ↑↓ desplazar · c copiar · Esc volver
          </text>
        </box>
      )
    }

    /** Abre el detalle. Cerrarlo (Esc, q o clear) reabre la lista; si ya no hay plan, la lista avisa y se queda cerrada. */
    function showDetail(rootID: string, view: PlanView): void {
      ctx.ui.dialog.show(
        () => <PlanDetail view={view} onCopy={() => copyPlan(view)} onClose={() => ctx.ui.dialog.clear()} />,
        () => {
          later(() => {
            openList(rootID).catch(() => undefined)
          })
        },
      )
      ctx.ui.dialog.set({ size: "large", centered: true })
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "apex-tui-plan.show",
          title: "apex: plan",
          group: "apex",
          palette: true,
          slash: { name: "plan" },
          run: () => {
            const route = ctx.ui.router.current()
            if (route.type !== "session") {
              ctx.ui.toast.show({ message: "Abre una sesión primero", variant: "info" })
              return
            }
            return openList(ctx.data.session.root(route.sessionID))
          },
        },
      ],
    }))

    return () => {
      offSlot()
      if (typeof unsubscribe === "function") (unsubscribe as () => void)()
    }
  },
})
