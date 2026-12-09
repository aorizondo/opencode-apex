/**
 * apex · plan en la TUI, como /btw (docs/design/UI.md, capa 4).
 *
 *   - `/plan` (también «apex: plan» en la paleta) abre la lista del plan de la sesión: pasos con su
 *     estado y sangría. «c» cita el paso (copia al portapapeles); «v» o Enter muestra el plan completo.
 *   - El pie del prompt muestra el avance («plan 6/9 · ▶ 7») mientras la raíz tenga pasos abiertos.
 *
 * Datos: RPC `apex-ui` del servidor (rpc-ui.ts): `plan.view` para leer y el evento `plan.updated` para
 * refrescar el pie. El evento es solo en vivo; al abrir el pie se pide la vista.
 *
 * Build: client/build.mjs genera dist/tui.js (y dist/rpc-ui.js, que este fichero importa).
 */

import { createEffect, createSignal, on, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { SyntaxStyle } from "@opentui/core"
import { UI_RPC_DEFINITION, type PlanStepStatus, type PlanUpdatedEvent, type PlanView, type PlanViewOutput } from "../rpc-ui.js"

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

const errorText = (error: unknown): string => (error as { message?: string } | undefined)?.message ?? String(error)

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

    // --- Diálogo: lista, cita y vista completa -----------------------------------------

    const row = (step: PlanView["steps"][number]): string => {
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

    /** El plan completo (Markdown), grande y centrado, como la respuesta de /btw. */
    function showMarkdown(view: PlanView): void {
      ctx.ui.dialog.show(() => (
        <box flexDirection="column" padding={1}>
          <markdown
            content={view.markdown}
            syntaxStyle={SyntaxStyle.fromStyles({ default: { fg: ctx.theme.text.base } }, ctx.renderer.nativeScene)}
            conceal
          />
        </box>
      ))
      ctx.ui.dialog.set({ size: "large", centered: true })
    }

    async function openPlan(sessionID: string): Promise<void> {
      let view: PlanView | null
      try {
        view = await refresh(ctx.data.session.root(sessionID))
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
          { bind: "v", title: "Ver", selection: "required", onTrigger: () => showMarkdown(current) },
        ],
      })
      if (picked !== undefined) showMarkdown(current)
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
            return openPlan(route.sessionID)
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
