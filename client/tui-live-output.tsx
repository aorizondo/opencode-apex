/**
 * apex · Live output in the TUI (2.4.11): a side panel beside the session, `/apex-live-output`, that follows what a shell
 * command prints while it runs, for the commands of this session and its subagents.
 *
 * What the TUI already does: the command's own row in the transcript streams its output while it runs, and the subagent
 * popup opens a shell output dialog. Both belong to one transcript row. This panel is the one place that lists every command
 * of the tree (running or ended in the last 15 minutes) and keeps the one you pick.
 *
 *   - ←/→ (or h/l) previous and next command · c copy · r reload the list · f fullscreen · esc close. The output scrolls by itself
 *     (sticky at the bottom) until you scroll up.
 *   - The list is read when the panel opens and on each `shell.live` event (a command started or ended). The output is read
 *     once a second while the command runs, and only while the panel is open: the reads belong to the component, which dies
 *     with the panel.
 *   - `shell.liveOutput.autoOpen` (default off): a command that starts in the session you look at opens the panel.
 *   - Not tied to `workbench.enabled`; needs `modules.ui` (where the `apex-ui` RPC lives), as the plan panel does.
 *
 * The pure part is gui/live-output-model.ts (shared with Desktop). Build: client/build.mjs → dist/tui-live-output.js.
 */

import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { UI_RPC_DEFINITION } from "../rpc-ui.js"
import {
  READ_EVERY_SECONDS,
  applyRead,
  bytesLabel,
  commandLine,
  commandsOf,
  copyText,
  drawText,
  emptyBuffer,
  opensView,
  pickCommand,
  shouldRead,
  statusLabel,
  type LiveBuffer,
  type LiveCommand,
} from "../gui/live-output-model.js"

type Context = Plugin.Context
type Reply = Record<string, unknown>

const PANEL = "apex.live-output"

/** An RPC reply as a plain object. A rejected call becomes `{ error }`, never a throw. */
function reply(promise: unknown): Promise<Reply> {
  return Promise.resolve(promise as Promise<unknown>).then(
    (value) => (value && typeof value === "object" ? (value as Reply) : { error: "no answer from apex" }),
    (error: unknown) => {
      const { type, message } = (error ?? {}) as { type?: unknown; message?: unknown }
      if (typeof message === "string") return { error: typeof type === "string" ? `${type}: ${message}` : message }
      return { error: error instanceof Error ? error.message : "the apex server did not answer" }
    },
  )
}

export function setupLiveOutput(ctx: Context): () => void {
  const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)
  const call = (method: "shell.list" | "shell.read", input: Record<string, unknown>): Promise<Reply> =>
    reply((apex() as unknown as Record<string, (input: unknown, options: { location: unknown }) => unknown>)[method]?.(input, { location: ctx.location }))

  /** The command an auto-open asked for; the panel picks it once, then forgets it. */
  let wanted: string | undefined

  function LivePanel(props: { sessionID: string; width: number; focused: boolean; focus: () => void; close: () => void; toggleFullscreen: () => void }) {
    const [commands, setCommands] = createSignal<LiveCommand[]>([])
    const [picked, setPicked] = createSignal<string | undefined>(undefined)
    const [buffers, setBuffers] = createSignal<Record<string, LiveBuffer>>({})
    const [skew, setSkew] = createSignal(0)
    const [clock, setClock] = createSignal(Date.now())
    const [listError, setListError] = createSignal<string | undefined>(undefined)
    const [loaded, setLoaded] = createSignal(false)
    let alive = true
    onCleanup(() => {
      alive = false
    })
    props.focus()

    const current = (): LiveCommand | undefined => commands().find((item) => item.id === picked())
    const buffer = (): LiveBuffer => {
      const id = picked()
      return (id && buffers()[id]) || emptyBuffer(id ?? "")
    }
    const serverNow = () => clock() + skew()

    const load = async () => {
      const out = await call("shell.list", { sessionID: props.sessionID })
      if (!alive) return
      setLoaded(true)
      if (typeof out.error === "string") return setListError(out.error)
      setListError(undefined)
      const list = commandsOf(out)
      setCommands(list)
      if (typeof out.now === "number") setSkew(out.now - Date.now())
      setPicked((was) => {
        if (wanted !== undefined && list.some((item) => item.id === wanted)) {
          const id = wanted
          wanted = undefined
          return id
        }
        return pickCommand(list, was)
      })
    }
    void load()

    const off: unknown = apex().events.on("shell.live", () => void load())
    onCleanup(() => {
      if (typeof off === "function") (off as () => void)()
    })

    // The reads: one loop per picked command, ended with the panel (alive) or with a new pick (the effect re-runs).
    createEffect(
      on(picked, (id) => {
        if (!id) return
        let mine = true
        onCleanup(() => {
          mine = false
        })
        void (async () => {
          while (mine && alive) {
            const have = buffers()[id] ?? emptyBuffer(id)
            if (!shouldRead(commands().find((item) => item.id === id), have)) return
            const input = { sessionID: props.sessionID, id, ...(have.next !== undefined ? { offset: have.next } : {}) }
            const out = await call("shell.read", input)
            if (!mine || !alive) return
            const next = applyRead(buffers()[id] ?? have, out)
            setBuffers((all) => ({ ...all, [id]: next }))
            setClock(Date.now())
            if (next.error !== undefined) return
            if (next.done) return void load()
            // Read again at once only when this read moved on AND the file has more (a full page). A held unfinished line
            // leaves `next` behind `size` for as long as it stays unfinished: that must wait, not spin.
            const advanced = next.next !== undefined && (have.next === undefined || next.next > have.next)
            const more = advanced && typeof out.size === "number" && next.next! < out.size
            if (!more) await new Promise<void>((resolve) => setTimeout(resolve, READ_EVERY_SECONDS * 1000))
          }
        })()
      }),
    )

    const move = (step: number) => {
      const list = commands()
      if (list.length === 0) return
      const index = Math.max(0, list.findIndex((item) => item.id === picked()))
      const id = list[(index + step + list.length) % list.length]?.id
      if (!id) return
      // A new pick starts the reads again, also after a failed one.
      setBuffers((all) => {
        const { error: _dropped, ...rest } = all[id] ?? emptyBuffer(id)
        return { ...all, [id]: rest }
      })
      setPicked(id)
    }

    const copy = () => {
      const text = copyText(current(), buffer())
      ctx.ui.toast.show(
        ctx.renderer.copyToClipboardOSC52(text)
          ? { message: "Copied the command and its output", variant: "success" }
          : { message: "Could not copy: this terminal does not accept the clipboard", variant: "warning" },
      )
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      enabled: () => props.focused,
      commands: [
        { bind: "left", title: "Previous command", run: () => move(-1) },
        { bind: "h", title: "Previous command", run: () => move(-1) },
        { bind: "right", title: "Next command", run: () => move(1) },
        { bind: "l", title: "Next command", run: () => move(1) },
        { bind: "c", title: "Copy command and output", run: copy },
        { bind: "r", title: "Reload the list", run: () => void load() },
        { bind: "f", title: "Fullscreen", run: () => props.toggleFullscreen() },
        { bind: "escape", title: "Close panel", run: () => props.close() },
      ],
    }))

    return (
      <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={1} paddingRight={1}>
        <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD} flexShrink={0}>
          Live output
        </text>
        <Show when={listError()}>
          <text fg={ctx.theme.text.feedback.warning.base} flexShrink={0}>{`could not read the commands: ${listError()}`}</text>
        </Show>
        <Show when={loaded() && !listError() && commands().length === 0}>
          <text fg={ctx.theme.text.muted}>No shell command runs in this session or its subagents, and none ended in the last 15 minutes. New ones appear here by themselves.</text>
        </Show>
        <Show when={commands().length > 0}>
          <box flexDirection="column" flexShrink={0}>
            <For each={commands()}>
              {(item) => (
                <text
                  fg={item.id === picked() ? ctx.theme.text.action.primary.focused : ctx.theme.text.muted}
                  attributes={item.id === picked() ? TextAttributes.BOLD : TextAttributes.NONE}
                  flexShrink={0}
                >
                  {`${item.id === picked() ? "›" : " "} ${commandLine(item, serverNow(), Math.max(20, props.width - 6))}`}
                </text>
              )}
            </For>
          </box>
          <Show when={current()}>
            {(command: () => LiveCommand) => (
              <text fg={ctx.theme.text.muted} flexShrink={0}>
                {`${statusLabel(command(), serverNow())} · ${bytesLabel(command().bytes)}${buffer().trimmed ? " · older output not shown" : ""}`}
              </text>
            )}
          </Show>
          <Show when={buffer().error}>
            <text fg={ctx.theme.text.feedback.warning.base} flexShrink={0}>{`could not read the output: ${buffer().error}`}</text>
          </Show>
          <scrollbox flexGrow={1} minHeight={0} paddingTop={1} stickyScroll={true} stickyStart="bottom">
            <text fg={ctx.theme.text.base}>{drawText(buffer(), 20_000) || (current()?.status === "running" ? "waiting for output…" : "no output")}</text>
          </scrollbox>
        </Show>
        <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
          ←/→ command · c copy · r reload · f fullscreen · Esc close
        </text>
      </box>
    )
  }

  const offPanel = ctx.ui.slot({
    append: "session.panel",
    render: (panel) => (
      <Show when={panel.name === PANEL}>
        <LivePanel sessionID={panel.sessionID} width={panel.width} focused={panel.focused} focus={panel.focus} close={panel.close} toggleFullscreen={panel.toggleFullscreen} />
      </Show>
    ),
  })

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "apex-tui-live-output.panel",
        title: "apex: live output",
        group: "apex",
        palette: true,
        slash: { name: "apex-live-output" },
        run: () => {
          // With the panel open, the command closes it.
          if (ctx.ui.panel.current()?.name === PANEL) return ctx.ui.panel.close()
          if (ctx.ui.router.current().type !== "session" || !ctx.ui.panel.open(PANEL)) ctx.ui.toast.show({ message: "Open a session first", variant: "info" })
        },
      },
    ],
  }))

  // `shell.liveOutput.autoOpen`: a command that starts in the session shown opens the panel on it. The server says whether
  // the person asked (the event carries the setting); the root of the session shown is the TUI's own data.
  const offAuto: unknown = apex().events.on("shell.live", (event) => {
    const route = ctx.ui.router.current()
    if (route.type !== "session") return
    const open = opensView((event as { data?: unknown } | undefined)?.data, ctx.data.session.root(route.sessionID))
    if (!open) return
    wanted = open.id
    if (ctx.ui.panel.current()?.name !== PANEL) ctx.ui.panel.open(PANEL)
  })

  return () => {
    offPanel()
    if (typeof offAuto === "function") (offAuto as () => void)()
  }
}
