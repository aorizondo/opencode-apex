/**
 * Setup view of the machines panel (gui/machines-panel.ts): providers, machines (environments) and the variables each
 * machine receives. Every write goes: stage (machines.config.stage) -> a review card with the diff and any warnings ->
 * Confirm (settings.confirm) or Cancel (settings.cancel). Credentials are asked through machines.cred.ask: no value
 * crosses this view. The rules are in gui/machines-config-model.ts (tested); the words in gui/machines-config-text.ts.
 *
 * The record is read on every draw that finds it older than READ_AGE_MS, and again when a machines event or a settings
 * conflict arrives: a stale read showed no busy state before. While an operation runs every staging control is off.
 *
 * Not in the view, on purpose: the rarely changed keys (server, worker, door, confirmDestroy) stay in the settings page;
 * the last line of the view says where they are. Desktop loads gui/ as it is (gui/README.md).
 */
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { middleCut } from "./settings-view"
import { IDLE, canConfirm, errorOf, isRpcUnavailable, type PendingState } from "./settings-model"
import { onServerEvents } from "./server-events"
import { freshEditor } from "./fresh-editor"
import { say as sayText, type ConfigKey } from "./machines-config-text"
import {
  DOOR_CREDENTIAL,
  PHASES,
  addArg,
  addStep,
  addVar,
  applyConfirm,
  confirmOutcomeOf,
  credPayload,
  credProblems,
  environmentPayload,
  environmentProblems,
  environmentRemovePayload,
  environmentValue,
  flowKey,
  isDoorCredential,
  moveArg,
  moveStep,
  needsWildcardConfirm,
  newEnvironment,
  newProvider,
  openReview,
  parseView,
  pressCancel,
  pressConfirm,
  providerPayload,
  providerProblems,
  providerRemovePayload,
  providerValue,
  providerWriteProblems,
  refusalKey,
  refusalLine,
  removeArg,
  removeEnvironmentProblems,
  removeProviderProblems,
  removeStep,
  removeVar,
  replacementCancels,
  reviewOf,
  sameContent,
  secondsLeft,
  selectAll,
  selectVar,
  setArgv,
  setHttp,
  stageOutcomeOf,
  stagingBlocked,
  valueFromText,
  warningKey,
  problemKey,
  type CredEntry,
  type CredSelection,
  type EnvDraft,
  type EnvEntry,
  type Phase,
  type Problem,
  type ProviderDraft,
  type ProviderEntry,
  type Review,
  type SetupModel,
  type StagePayload,
  type StepDraft,
  type StepKind,
  type Warning,
  type Refusal,
} from "./machines-config-model"

type UiNode = ReturnType<typeof ui.text>
type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
type Editor = ReturnType<WindowCtx["CreateEditor"]>

/** What the setup view needs from the panel. */
export interface MachinesSetupDeps {
  /** One RPC call on the routed server and directory; undefined when the window shows no session. */
  call(method: string, input?: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
  /** The app's language (App.Locale()): the words come from gui/machines-config-text.ts. */
  locale(): string
  /** Back to the machines view. */
  back(): void
  /** Draws the panel again after a change made here. Optional: without it the view draws on the panel's next draw. */
  redraw?(): void
}

/** A read older than this is read again on the next draw. */
const READ_AGE_MS = 2000
const MACHINES_PREFIX = "rpc.apex-ui.machines."
const MACHINES_CHANGED = "rpc.apex-ui.machines.changed"
const SETTINGS_PREFIX = "rpc.apex-ui.settings."
/** The settings write that failed after it was accepted (core/settings.ts emits settings.conflict; apex-ui prefixes it). */
const SETTINGS_CONFLICT = "rpc.apex-ui.settings.conflict"

type Editing =
  | { kind: "provider"; isNew: boolean; draft: ProviderDraft; original?: ProviderDraft; openStep?: { phase: Phase; index: number } }
  | { kind: "environment"; isNew: boolean; draft: EnvDraft; original?: EnvDraft; previousProvider?: string }

/** Everything the view remembers between two draws of the same window. */
interface SetupState {
  loaded: boolean
  loading: boolean
  /** A machines or settings event arrived: the record is read again on the next draw. */
  stale: boolean
  /** Date.now() of the last read that answered. */
  lastRead: number
  listening: boolean
  redraw?: () => void
  failure?: ConfigKey
  model?: SetupModel
  editing?: Editing
  /** Read-only entries whose raw value is open (`provider:name`, `machine:name`). */
  rawOpen: Set<string>
  problems: Problem[]
  /**
   * Where `problems` are drawn, and only there: EDITOR_PLACE (the open editor), `provider:name` or `machine:name` (under
   * that list row, for its Remove), `cred:machine` (that machine's credentials row). Set with every non-empty `problems`.
   */
  problemsAt: string
  notice?: ConfigKey
  /** The stage refusal the notice stands for, with its field and reason: drawn in the person's language (refusalLine). */
  refusal?: Refusal
  flow: PendingState
  review?: Review
  warnings: Warning[]
  /** A stage call is in flight. */
  staging: boolean
  /** Credential drafts: a machine's selection before it is staged. */
  credDraft: Map<string, CredSelection>
  credOpen: Set<string>
  /** The machine whose "all variables" choice waits for its confirmation. */
  askAll?: string
  editors: Map<string, Editor>
}

/** The place of the problems raised inside the open editor (save, remove, variables): one editor is open at a time. */
const EDITOR_PLACE = "editor"

const states = new WeakMap<object, SetupState>()

function stateOf(ctx: WindowCtx): SetupState {
  let state = states.get(ctx)
  if (!state) {
    state = { loaded: false, loading: false, stale: false, lastRead: 0, listening: false, rawOpen: new Set(), problems: [], problemsAt: EDITOR_PLACE, flow: IDLE, warnings: [], staging: false, credDraft: new Map(), credOpen: new Set(), editors: new Map() }
    states.set(ctx, state)
  }
  return state
}

/** Subscribes once per window: a machines change or a settings conflict makes the next draw read the record again. */
function listen(ctx: WindowCtx, state: SetupState): void {
  if (state.listening) return
  state.listening = true
  const Server = ctx.GetService("Server")
  onServerEvents(Server, MACHINES_PREFIX).Connect((event) => {
    if (event.type !== MACHINES_CHANGED) return
    state.stale = true
    state.redraw?.()
  })
  onServerEvents(Server, SETTINGS_PREFIX).Connect((event) => {
    if (event.type !== SETTINGS_CONFLICT) return
    // Only a conflict about machines matters here: the payload names the paths it touched.
    if (!String(JSON.stringify(event) ?? "").includes("machines")) return
    state.stale = true
    state.notice = refusalKey("conflict")
    state.refusal = undefined
    state.redraw?.()
  })
}

const WEAK = { size: 11, color: "text-weak" as const }
const CARD_RADIUS = 8
const SPACE = { gap: 8, inset: 12 }

const present = (items: readonly (UiNode | false | null | undefined)[]): UiNode[] => items.filter((item): item is UiNode => Boolean(item))
const hairline = (): UiNode => ui.frame({ w: "full", h: 1, fill: "border-weak" }, [])

/** The sum of the versions of the setup view's open editors. Editors are made lazily and dropped on close, so the sum follows them; the panel's memo key carries it. */
export function setupEditorsVersion(ctx: WindowCtx): number {
  let total = 0
  for (const editor of stateOf(ctx).editors.values()) total += editor.Version()
  return total
}

export function machinesSetup(ctx: WindowCtx, deps: MachinesSetupDeps): UiNode {
  const App = ctx.GetService("App")
  const state = stateOf(ctx)
  state.redraw = () => deps.redraw?.()
  listen(ctx, state)
  const t = (key: ConfigKey, vars?: Record<string, string | number>): string => sayText(deps.locale(), key, vars)
  const redraw = (): void => deps.redraw?.()
  const model = (): SetupModel | undefined => state.model
  const blocked = (): boolean => stagingBlocked(state.model)

  // --- Reading and staging ---------------------------------------------------------------------------------------------

  async function load(): Promise<void> {
    state.loading = true
    state.stale = false
    state.failure = undefined
    redraw()
    const reply = await deps.call("machines.config.get", {})
    state.loading = false
    state.lastRead = Date.now()
    if (reply === undefined) state.failure = "needSession"
    else if (isRpcUnavailable(reply)) state.failure = "unavailable"
    else if (typeof reply.code === "string" || errorOf(reply)) state.failure = refusalKey(typeof reply.code === "string" ? reply.code : (errorOf(reply)?.code ?? "other"))
    else {
      const parsed = parseView(reply)
      if (parsed) {
        state.model = parsed
        state.loaded = true
        state.failure = undefined
      } else state.failure = "unreadable"
    }
    redraw()
  }

  /** Writes the editor texts of the open editor into its draft, so a change of structure keeps what was typed. */
  function commit(): void {
    const editing = state.editing
    if (!editing) return
    const text = (key: string): string | undefined => state.editors.get(key)?.Text()
    const varsFrom = (vars: EnvDraft["vars"]) =>
      vars.map((item, index) => {
        const value = text(`vv-${index}`)
        const key = text(`vk-${index}`)
        return { key: key ?? item.key, value: value === undefined ? item.value : valueFromText(item.value, value) }
      })
    if (editing.kind === "environment") {
      const name = text("name")
      const draft = editing.draft
      state.editing = { ...editing, draft: { ...draft, name: name === undefined ? draft.name : name.trim(), vars: varsFrom(draft.vars) } }
      return
    }
    let draft = editing.draft
    const name = text("name")
    if (name !== undefined) draft = { ...draft, name: name.trim() }
    for (const phase of PHASES)
      draft.phases[phase].forEach((step, index) => {
        if (step.kind === "exec") {
          const argv = step.argv.map((arg, at) => text(`arg-${phase}-${index}-${at}`) ?? arg)
          draft = setArgv(draft, phase, index, argv)
        } else {
          const method = text(`method-${phase}-${index}`)
          const url = text(`url-${phase}-${index}`)
          if (method !== undefined || url !== undefined) draft = setHttp(draft, phase, index, method ?? step.method, url ?? step.url)
        }
      })
    state.editing = { ...editing, draft: { ...draft, vars: varsFrom(draft.vars) } }
  }

  /** Applies a change of structure to the open editor. The editors are cleared, so the next draw starts from the draft. */
  function change(apply: (draft: any) => any, openStep?: { phase: Phase; index: number } | undefined | "keep"): void {
    commit()
    const editing = state.editing
    if (!editing) return
    if (editing.kind === "provider") {
      state.editing = { ...editing, draft: apply(editing.draft), openStep: openStep === "keep" ? editing.openStep : openStep }
    } else {
      state.editing = { ...editing, draft: apply(editing.draft) }
    }
    state.editors.clear()
    state.problems = []
    redraw()
  }

  function editorOf(key: string, initial: string): Editor {
    let editor = state.editors.get(key)
    if (!editor) {
      editor = freshEditor(ctx, initial)
      state.editors.set(key, editor)
    }
    return editor
  }

  function readEditor(key: string): string | undefined {
    return state.editors.get(key)?.Text()
  }

  /** The pending change the view holds is cancelled when a new stage replaces it, or when the view closes or goes back. */
  function dropReview(): void {
    const pendingID = replacementCancels(state.review)
    if (pendingID === undefined) return
    state.review = undefined
    state.flow = IDLE
    void deps.call("settings.cancel", { pendingID })
  }

  /**
   * Stages one edit. Problems found here stop the call and are drawn at `place` (the control pressed: the open editor by
   * default, or a list row); a refusal or a review comes back from the server.
   */
  async function stage(payload: StagePayload, problems: Problem[], place: string = EDITOR_PLACE): Promise<void> {
    const current = model()
    const lock = current && payload.op.startsWith("provider.") ? providerWriteProblems(current) : []
    state.problems = [...problems, ...lock]
    state.problemsAt = place
    if (state.problems.length > 0) return redraw()
    if (!current || blocked()) {
      state.notice = current ? "busy" : "unreadable"
      state.refusal = undefined
      return redraw()
    }
    dropReview()
    state.notice = undefined
    state.refusal = undefined
    state.flow = IDLE
    state.staging = true
    redraw()
    const reply = await deps.call("machines.config.stage", { ...payload })
    state.staging = false
    const outcome = stageOutcomeOf(reply)
    if (outcome.kind === "review") {
      const review = reviewOf(outcome.reply)
      if (review) {
        state.review = review
        state.warnings = outcome.warnings
        state.flow = openReview(IDLE, review)
      } else state.notice = "unreadable"
    } else if (outcome.kind === "refused") {
      state.notice = refusalKey(outcome.code)
      const { kind: _kind, ...refusal } = outcome
      state.refusal = refusal
    }
    else if (outcome.kind === "unavailable") state.notice = "unavailable"
    else state.notice = "unreadable"
    redraw()
  }

  async function confirm(): Promise<void> {
    const review = state.review
    if (!review || blocked()) return
    state.flow = pressConfirm(state.flow, Date.now())
    if (state.flow.phase !== "confirming") {
      if (state.flow.phase !== "review") state.review = undefined
      return redraw()
    }
    redraw()
    const reply = await deps.call("settings.confirm", { pendingID: review.pendingID, nonce: review.nonce })
    const outcome = confirmOutcomeOf(reply)
    state.flow = applyConfirm(state.flow, outcome)
    // kept: true keeps the review (and its nonce) for another Confirm; otherwise the card closes and the draft stays in the editor.
    if (state.flow.phase !== "review") state.review = undefined
    if (outcome.kind === "accepted") {
      state.editing = undefined
      state.problems = []
      state.editors.clear()
      state.credDraft.clear()
      await load()
      return
    }
    redraw()
  }

  async function cancel(): Promise<void> {
    const review = state.review
    if (!review) return
    state.flow = pressCancel(state.flow)
    state.review = undefined
    redraw()
    await deps.call("settings.cancel", { pendingID: review.pendingID })
  }

  async function askCredential(mode: "add" | "edit", name?: string): Promise<void> {
    const route = App.Route()
    if (route.kind !== "session" || !route.sessionId || !route.directory) {
      state.notice = "needSession"
      state.refusal = undefined
      return redraw()
    }
    const reply = await deps.call("machines.cred.ask", { mode, ...(name ? { name } : {}), sessionID: route.sessionId, directory: route.directory })
    state.refusal = undefined
    state.notice = reply?.ok === true ? "credOpened" : reply === undefined ? "needSession" : typeof reply.code === "string" ? refusalKey(reply.code) : "refusal.other"
    redraw()
  }

  // --- Opening and closing editors -----------------------------------------------------------------------------------------

  function openProvider(entry: ProviderEntry | undefined, name?: string): void {
    state.editing = entry ? { kind: "provider", isNew: false, draft: entry.draft, original: entry.draft } : { kind: "provider", isNew: true, draft: newProvider(name ?? "") }
    state.editors.clear()
    state.problems = []
    redraw()
  }

  function openEnvironment(entry: EnvEntry | undefined, name?: string): void {
    state.editing = entry
      ? { kind: "environment", isNew: false, draft: entry.draft, original: entry.draft, previousProvider: entry.draft.provider }
      : { kind: "environment", isNew: true, draft: newEnvironment(name ?? "", "") }
    state.editors.clear()
    state.problems = []
    redraw()
  }

  function closeEditor(): void {
    dropReview()
    state.editing = undefined
    state.editors.clear()
    state.problems = []
    redraw()
  }

  // --- Drawing ------------------------------------------------------------------------------------------------------------

  /** A plain control (Back, Retry, Edit of a step, Close). It keeps its natural width at the row's end. */
  function button(text: string, onPress: () => void, disabled = false): UiNode {
    return ui.button({ text, variant: "ghost", size: "small", onPress, disabled, shrink: false })
  }

  /** A write control (Add, Remove, Save, Confirm): off while a machine operation runs. stage() refuses too. */
  function writeButton(text: string, onPress: () => void, disabled = false): UiNode {
    return button(text, onPress, disabled || blocked())
  }

  /** A row's title: the press target (hover and press as the plan panel). It takes the free width and may shrink. */
  function titlePress(text: string, onPress: () => void, key: string): UiNode {
    return ui.frame({ key, direction: "row", px: 6, py: 4, radius: 4, focusable: true, role: "button", label: text, hover: "surface-hover", press: "surface-press", hoverTransition: 0.18, onPress, grow: 1, shrink: true, minW: 0 }, [
      ui.text(text, { size: 12, weight: "semibold", truncate: true }),
    ])
  }

  /**
   * One row of a card: the first child (a title or a text field) takes the free width (grow 1, may shrink to 0), every
   * control after it keeps its natural width (shrink false) at the row's right end. Fields are sized by grow, never by w:
   * w "full" would give the field the whole row and push its siblings out of the panel.
   */
  function listRow(title: UiNode, right: readonly (UiNode | false | null | undefined)[]): UiNode {
    return ui.row({ gap: SPACE.gap, align: "center", w: "full" }, [title, ...present(right)])
  }

  /** A text field that takes what the row leaves (shares it with the other fields of the row). */
  function fieldIn(key: string, editor: Editor, label: string, mono = false, placeholder?: string): UiNode {
    return ui.field({ key, editor, size: "small", grow: 1, minW: 0, shrink: true, label, mono, ...(placeholder ? { placeholder } : {}) })
  }

  function card(title: string, help: string, children: UiNode[]): UiNode {
    return ui.frame(
      { direction: "col", w: "full", radius: CARD_RADIUS, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true, px: SPACE.inset, py: 10, gap: SPACE.gap },
      [ui.text(title, { size: 12, weight: "semibold", color: "text-weak" }), ui.text(help, { ...WEAK, wrap: true }), hairline(), ...children],
    )
  }

  function notes(readOnly: string | undefined): UiNode | undefined {
    // "locked" is said once, on the providers card, not on every row.
    if (readOnly === undefined || readOnly === "locked") return undefined
    return ui.text(t(readOnly === "personal" ? "personal" : readOnly === "masked" ? "masked" : "unknownShape"), { ...WEAK, wrap: true, color: "status-warning" })
  }

  function rawLines(value: unknown): UiNode {
    let text = ""
    try {
      text = JSON.stringify(value, null, 2) ?? ""
    } catch {
      text = ""
    }
    return ui.col({ gap: 2, w: "full" }, [ui.text(t("unknownShapeRaw"), WEAK), ...text.split("\n").map((line) => ui.text(line, { ...WEAK, mono: true, wrap: true }))])
  }

  /** The current problems, drawn only at the place they were raised (state.problemsAt). */
  function problemsNode(place: string): UiNode | undefined {
    if (state.problems.length === 0 || state.problemsAt !== place) return undefined
    return ui.col({ gap: 4, w: "full" }, state.problems.map((problem) => ui.text(t(problemKey(problem.code), problem.subject ? { subject: problem.subject } : {}), { size: 12, wrap: true, color: "status-danger" })))
  }

  function stepsOf(draft: ProviderDraft): number {
    return PHASES.reduce((count, phase) => count + draft.phases[phase].length, 0)
  }

  function providersCard(current: SetupModel): UiNode {
    const locked = current.lockedBy.length > 0
    const lockedNote = locked ? ui.text(t("providersLocked", { names: current.lockedBy.join(", ") }), { ...WEAK, wrap: true, color: "status-warning" }) : undefined
    const rows = current.providers.map((entry) => {
      const editable = entry.readOnly === undefined
      const title = titlePress(
        entry.name,
        () => (entry.readOnly ? (state.rawOpen.has(`provider:${entry.name}`) ? state.rawOpen.delete(`provider:${entry.name}`) : state.rawOpen.add(`provider:${entry.name}`), redraw()) : openProvider(entry)),
        `provider-${entry.name}`,
      )
      const removal = removeProviderProblems(entry.name, { environments: current.environments.map((env) => ({ name: env.name, provider: env.draft.provider })), recorded: current.recorded })
      return ui.col({ gap: 4, w: "full" }, present([
        listRow(title, [ui.text(t(stepsOf(entry.draft) === 1 ? "stepsCount.one" : "stepsCount.other", { count: stepsOf(entry.draft) }), WEAK), editable ? writeButton(t("providerRemove"), () => void stage(providerRemovePayload(entry.name), removal, `provider:${entry.name}`)) : undefined]),
        problemsNode(`provider:${entry.name}`),
        notes(entry.readOnly),
        state.rawOpen.has(`provider:${entry.name}`) ? rawLines(entry.raw) : undefined,
      ]))
    })
    return card(
      t("providersTitle"),
      t("providersHelp"),
      present([
        lockedNote,
        ...(rows.length > 0 ? rows : [ui.text(t("providerNone"), WEAK)]),
        hairline(),
        listRow(fieldIn("new-provider", editorOf("newprov", ""), t("providerNameLabel"), false, t("providerNameLabel")), [
          writeButton(t("providerNew"), () => openProvider(undefined, readEditor("newprov")?.trim() ?? ""), locked),
        ]),
        state.editing?.kind === "provider" ? providerEditor(state.editing, current) : undefined,
      ]),
    )
  }

  function providerEditor(editing: Extract<Editing, { kind: "provider" }>, current: SetupModel): UiNode {
    const draft = editing.draft
    const phases = PHASES.map((phase) => {
      const steps = draft.phases[phase].map((step, index) => {
        const open = editing.openStep?.phase === phase && editing.openStep.index === index
        const summary = step.kind === "exec" ? step.argv.join(" ") : `${step.method || "GET"} ${step.url}`
        const detail = open
          ? step.kind === "exec"
            ? argsEditor(phase, index, step)
            : ui.col({ gap: 4, w: "full" }, [
                listRow(fieldIn(`method-${phase}-${index}`, editorOf(`method-${phase}-${index}`, step.method), t("stepMethod")), []),
                listRow(fieldIn(`url-${phase}-${index}`, editorOf(`url-${phase}-${index}`, step.url), t("stepUrl"), true), []),
                ui.text(t("headersKept"), WEAK),
              ])
          : undefined
        return ui.col({ gap: 4, w: "full" }, present([
          listRow(titlePress(`${index + 1}. ${t(`stepKind.${step.kind}` as ConfigKey)} · ${middleCut(summary, 60)}`, () => change((d) => d, open ? undefined : { phase, index }), `step-${phase}-${index}`), [
            button(t("stepUp"), () => change((d) => moveStep(d, phase, index, -1), undefined), index === 0),
            button(t("stepDown"), () => change((d) => moveStep(d, phase, index, 1), undefined), index === draft.phases[phase].length - 1),
            writeButton(t("stepRemove"), () => change((d) => removeStep(d, phase, index), undefined)),
          ]),
          detail,
          open ? button(t("stepDone"), () => change((d) => d, undefined)) : undefined,
        ]))
      })
      const full = draft.phases[phase].length >= 20
      return ui.col({ gap: 4, w: "full" }, [
        hairline(),
        ui.row({ gap: SPACE.gap, align: "center", w: "full" }, [ui.text(t(`phase.${phase}` as ConfigKey), { size: 12, weight: "semibold" }), ui.text(t(`phaseHelp.${phase}` as ConfigKey), { ...WEAK, grow: 1, shrink: true, wrap: true })]),
        ...(steps.length > 0 ? steps : [ui.text(t("providerNoSteps"), WEAK)]),
        ui.row({ gap: SPACE.gap }, [
          writeButton(t("stepAddCommand"), () => change((d) => addStep(d, phase, "exec"), { phase, index: draft.phases[phase].length }), full),
          writeButton(t("stepAddRequest"), () => change((d) => addStep(d, phase, "http"), { phase, index: draft.phases[phase].length }), full),
        ]),
        full ? ui.text(t("stepMax"), WEAK) : undefined,
      ]);
    })
    return ui.col({ gap: SPACE.gap, w: "full" }, present([
      hairline(),
      ui.text(editing.isNew ? t("providerNewTitle") : t("providerEditTitle", { name: draft.name }), { size: 13, weight: "semibold" }),
      editing.isNew ? listRow(fieldIn("name", editorOf("name", draft.name), t("providerNameLabel"), true), []) : undefined,
      ui.text(t("providerNameHelp"), WEAK),
      ...phases,
      varsEditor(draft.vars, (fn) => change((d) => ({ ...d, vars: fn(d.vars) }), "keep"), "provider"),
      notes(current.providers.find((entry) => entry.name === draft.name)?.readOnly),
      problemsNode(EDITOR_PLACE),
      ui.row({ gap: SPACE.gap }, present([
        writeButton(t("providerSave"), () => saveProvider(current)),
        !editing.isNew ? writeButton(t("providerRemove"), () => void stage(providerRemovePayload(draft.name), removeProviderProblems(draft.name, { environments: current.environments.map((env) => ({ name: env.name, provider: env.draft.provider })), recorded: current.recorded }))) : undefined,
        button(t("close"), closeEditor),
      ])),
    ]))
  }

  /** A command as its list of arguments: one field each, kept exactly as stored. The first is the program. */
  function argsEditor(phase: Phase, index: number, step: StepDraft): UiNode {
    const last = step.argv.length - 1
    const rows = step.argv.map((arg, at) =>
      listRow(fieldIn(`arg-${phase}-${index}-${at}`, editorOf(`arg-${phase}-${index}-${at}`, arg), at === 0 ? t("argProgram") : t("argLabel"), true), [
        button(t("stepUp"), () => change((d) => moveArg(d, phase, index, at, -1), "keep"), at === 0),
        button(t("stepDown"), () => change((d) => moveArg(d, phase, index, at, 1), "keep"), at === last),
        writeButton(t("argRemove"), () => change((d) => removeArg(d, phase, index, at), "keep")),
      ]),
    )
    return ui.col({ gap: 4, w: "full" }, [
      ...rows,
      ui.row({ gap: SPACE.gap }, [writeButton(t("argAdd"), () => change((d) => addArg(d, phase, index), "keep"))]),
      ui.text(t("stepArgvHelp"), WEAK),
    ])
  }

  function saveProvider(current: SetupModel): void {
    commit()
    const editing = state.editing
    if (!editing || editing.kind !== "provider") return
    if (!editing.isNew && editing.original && sameContent(providerValue(editing.draft), providerValue(editing.original))) {
      state.problems = [{ code: "no-changes" }]
      state.problemsAt = EDITOR_PLACE
      return redraw()
    }
    void stage(providerPayload(editing.draft), providerProblems(editing.draft, { isNew: editing.isNew, providers: current.providers.map((entry) => entry.name) }))
  }

  /** The variables table: one row per variable (name and value), and a row to add one. */
  function varsEditor(vars: readonly { key: string; value: unknown }[], edit: (fn: (current: any[]) => any[]) => void, scope: "provider" | "environment"): UiNode {
    const rows = vars.map((item, index) =>
      listRow(fieldIn(`vk-${scope}-${index}`, editorOf(`vk-${index}`, item.key), t("varKey"), true), [
        fieldIn(`vv-${scope}-${index}`, editorOf(`vv-${index}`, typeof item.value === "string" ? item.value : JSON.stringify(item.value) ?? ""), t("varValue"), true),
        writeButton(t("varRemove"), () => edit((current) => removeVar(current, index))),
      ]),
    )
    return ui.col({ gap: SPACE.gap, w: "full" }, [
      ui.text(t("varsTitle"), { size: 12, weight: "semibold" }),
      ui.text(t("varsHelp"), WEAK),
      ...(rows.length > 0 ? rows : [ui.text(t("varNone"), WEAK)]),
      listRow(fieldIn(`newvk-${scope}`, editorOf("newvk", ""), t("varKey"), true), [
        fieldIn(`newvv-${scope}`, editorOf("newvv", ""), t("varValue"), true),
        writeButton(t("varAdd"), () => {
          commit()
          const key = (readEditor("newvk") ?? "").trim()
          const value = readEditor("newvv") ?? ""
          if (key === "") {
            state.problems = [{ code: "var-key" }]
            state.problemsAt = EDITOR_PLACE
            return redraw()
          }
          edit((current) => addVar(current, key, value))
        }),
      ]),
    ])
  }

  function environmentsCard(current: SetupModel): UiNode {
    const rows = current.environments.map((entry) => {
      const removal = removeEnvironmentProblems(entry.name, current.recorded)
      return ui.col({ gap: 4, w: "full" }, present([
        listRow(
          titlePress(entry.name, () => (entry.readOnly ? (state.rawOpen.has(`machine:${entry.name}`) ? state.rawOpen.delete(`machine:${entry.name}`) : state.rawOpen.add(`machine:${entry.name}`), redraw()) : openEnvironment(entry)), `env-${entry.name}`),
          [ui.text(entry.draft.provider || "–", { ...WEAK, mono: true }), entry.readOnly === undefined ? writeButton(t("environmentRemove"), () => void stage(environmentRemovePayload(entry.name), removal, `machine:${entry.name}`)) : undefined],
        ),
        problemsNode(`machine:${entry.name}`),
        notes(entry.readOnly),
        state.rawOpen.has(`machine:${entry.name}`) ? rawLines(entry.raw) : undefined,
      ]))
    })
    return card(
      t("environmentsTitle"),
      t("environmentsHelp"),
      present([
        ...(rows.length > 0 ? rows : [ui.text(t("environmentNone"), WEAK)]),
        hairline(),
        listRow(fieldIn("new-env", editorOf("newenv", ""), t("environmentNameLabel"), false, t("environmentNameLabel")), [
          writeButton(t("environmentNew"), () => openEnvironment(undefined, readEditor("newenv")?.trim() ?? "")),
        ]),
        state.editing?.kind === "environment" ? environmentEditor(state.editing, current) : undefined,
      ]),
    )
  }

  function environmentEditor(editing: Extract<Editing, { kind: "environment" }>, current: SetupModel): UiNode {
    const draft = editing.draft
    const names = current.providers.map((entry) => entry.name)
    return ui.col({ gap: SPACE.gap, w: "full" }, present([
      hairline(),
      ui.text(editing.isNew ? t("environmentNewTitle") : t("environmentEditTitle", { name: draft.name }), { size: 13, weight: "semibold" }),
      editing.isNew ? listRow(fieldIn("envname", editorOf("name", draft.name), t("environmentNameLabel"), true), []) : undefined,
      names.length === 0
        ? ui.text(t("environmentNoProvider"), { ...WEAK, color: "status-warning" })
        : ui.select({
            key: "env-provider",
            value: draft.provider,
            label: t("environmentProvider"),
            placeholder: t("environmentChoose"),
            options: names.map((name) => ({ value: name, label: name })),
            w: "full",
            disabled: blocked(),
            onChange: (event: { value?: string }) => change((d) => ({ ...d, provider: event.value ?? "" }), "keep"),
          }),
      varsEditor(draft.vars, (fn) => change((d) => ({ ...d, vars: fn(d.vars) }), "keep"), "environment"),
      notes(current.environments.find((entry) => entry.name === draft.name)?.readOnly),
      problemsNode(EDITOR_PLACE),
      ui.row({ gap: SPACE.gap }, [
        writeButton(t("environmentSave"), () => saveEnvironment(current)),
        button(t("close"), closeEditor),
      ]),
    ]))
  }

  function saveEnvironment(current: SetupModel): void {
    commit()
    const editing = state.editing
    if (!editing || editing.kind !== "environment") return
    if (!editing.isNew && editing.original && sameContent(environmentValue(editing.draft), environmentValue(editing.original))) {
      state.problems = [{ code: "no-changes" }]
      state.problemsAt = EDITOR_PLACE
      return redraw()
    }
    void stage(
      environmentPayload(editing.draft),
      environmentProblems(editing.draft, {
        isNew: editing.isNew,
        providers: current.providers.map((entry) => entry.name),
        environments: current.environments.map((entry) => entry.name),
        recorded: current.recorded,
        ...(editing.previousProvider !== undefined ? { previousProvider: editing.previousProvider } : {}),
      }),
    )
  }

  function credentialsCard(current: SetupModel): UiNode {
    const stored = current.credNames.map((name) =>
      isDoorCredential(name)
        ? ui.col({ gap: 2, w: "full" }, [ui.text(name, { size: 12, mono: true, truncate: true }), ui.text(t("doorCredential"), WEAK)])
        : listRow(ui.text(name, { size: 12, mono: true, grow: 1, shrink: true, minW: 0, truncate: true }), [writeButton(t("credEdit"), () => void askCredential("edit", name))]),
    )
    const machines = current.creds.map((entry) => credRow(entry, current))
    return card(
      t("credentialsTitle"),
      t("credentialsHelp"),
      present([
        listRow(ui.text(t("credStored"), { size: 12, weight: "semibold" }), [writeButton(t("credAdd"), () => void askCredential("add"))]),
        ...(stored.length > 0 ? stored : [ui.text(t("credNone"), WEAK)]),
        hairline(),
        ...(machines.length > 0 ? machines : [ui.text(t("noMachines"), WEAK)]),
      ]),
    )
  }

  function credSelection(entry: CredEntry): CredSelection {
    return state.credDraft.get(entry.machine) ?? entry.sel
  }

  function credRow(entry: CredEntry, current: SetupModel): UiNode {
    const open = state.credOpen.has(entry.machine)
    const sel = credSelection(entry)
    const summary = sel.all ? t("credAll") : sel.vars.length > 0 ? sel.vars.join(", ") : t("credMachineNone")
    const body = open
      ? ui.col({ gap: 4, w: "full" }, present([
          entry.readOnly ? notes(entry.readOnly) : undefined,
          current.credVars.length === 0 ? ui.text(t("credNoVars"), WEAK) : undefined,
          entry.readOnly === undefined
            ? ui.checkbox({
                key: `cred-all-${entry.machine}`,
                text: t("credAll"),
                checked: sel.all,
                disabled: blocked(),
                onChange: (event: { checked?: boolean }) => {
                  if (event.checked === true) state.askAll = entry.machine
                  else state.credDraft.set(entry.machine, selectAll(sel, false))
                  redraw()
                },
              })
            : undefined,
          state.askAll === entry.machine
            ? ui.col({ gap: 4, w: "full" }, [
                ui.text(t("credAllConfirm"), { size: 12, wrap: true, color: "status-warning" }),
                ui.row({ gap: SPACE.gap }, [
                  writeButton(t("credAllYes"), () => {
                    state.askAll = undefined
                    const next = selectAll(sel, true)
                    if (needsWildcardConfirm(next)) void stage(credPayload(entry.machine, next), [], `cred:${entry.machine}`)
                  }),
                  button(t("cancel"), () => {
                    state.askAll = undefined
                    redraw()
                  }),
                ]),
              ])
            : undefined,
          ...current.credVars.map((name) =>
            entry.readOnly === undefined
              ? ui.checkbox({
                  key: `cred-${entry.machine}-${name}`,
                  text: name,
                  checked: sel.all || sel.vars.includes(name),
                  disabled: blocked(),
                  onChange: (event: { checked?: boolean }) => {
                    state.credDraft.set(entry.machine, selectVar(sel, name, event.checked === true))
                    redraw()
                  },
                })
              : ui.text(name, { ...WEAK, mono: true }),
          ),
          entry.readOnly === undefined
            ? ui.row({ gap: SPACE.gap }, [writeButton(t("credSave"), () => void stage(credPayload(entry.machine, sel), credProblems(sel, current.credVars), `cred:${entry.machine}`))])
            : undefined,
          problemsNode(`cred:${entry.machine}`),
        ]))
      : undefined
    return ui.col({ gap: 4, w: "full" }, present([
      listRow(
        titlePress(
          entry.machine,
          () => (open ? state.credOpen.delete(entry.machine) : state.credOpen.add(entry.machine), redraw()),
          `cred-machine-${entry.machine}`,
        ),
        [ui.text(middleCut(summary, 40), { ...WEAK, mono: !sel.all })],
      ),
      body,
    ]))
  }

  function reviewCard(): UiNode | undefined {
    const review = state.review
    if (review && (state.flow.phase === "review" || state.flow.phase === "confirming")) {
      const now = Date.now()
      const live = canConfirm(state.flow, now)
      const warnings = state.warnings.map((warning) => ui.text(t(warningKey(warning.code), warning.subject ? { subject: warning.subject } : {}), { size: 12, wrap: true, color: "status-warning" }))
      const reason = flowKey(state.flow, now)
      return card(
        t("reviewTitle"),
        t("stagedNote"),
        present([
          ...review.lines.map((line) => ui.text(line, { size: 12, mono: true, wrap: true })),
          warnings.length > 0 ? ui.text(t("reviewWarnings"), WEAK) : undefined,
          ...warnings,
          reason ? ui.text(t(reason), { size: 12, wrap: true, color: "status-danger" }) : undefined,
          state.flow.code !== undefined ? ui.text(t("flow.retry"), WEAK) : undefined,
          state.flow.expiresAt !== undefined ? ui.text(t("expiresIn", { seconds: secondsLeft(state.flow.expiresAt, now) }), WEAK) : undefined,
          ui.row({ gap: SPACE.gap }, [
            ui.button({ text: t("confirm"), variant: "primary", size: "small", onPress: () => void confirm(), disabled: !live || state.flow.phase === "confirming" || blocked(), shrink: false }),
            button(t("cancel"), () => void cancel()),
          ]),
        ]),
      )
    }
    const key = flowKey(state.flow, Date.now())
    return key ? ui.text(t(key), { size: 12, wrap: true, color: state.flow.phase === "accepted" ? "accent" : "status-danger" }) : undefined
  }

  function header(): UiNode {
    return ui.row({ gap: SPACE.gap, align: "center", w: "full" }, [
      ui.text(t("title"), { size: 13, weight: "semibold", grow: 1, shrink: true }),
      button(t("back"), () => {
        dropReview()
        deps.back()
      }),
    ])
  }

  /** The notice's words: a stage refusal names its field and reason when the server sent them. */
  function noticeText(notice: ConfigKey): string {
    return state.refusal ? refusalLine(state.refusal, t) : t(notice)
  }

  function body(): UiNode {
    const children: UiNode[] = [header()]
    const current = model()
    if (state.loading && !current) children.push(ui.row({ gap: 8, align: "center" }, [ui.loader({}), ui.text(t("loading"), WEAK)]))
    if (state.failure) {
      children.push(ui.text(t(state.failure), { size: 12, wrap: true, color: "status-danger" }))
      children.push(button(t("retry"), () => void load()))
    }
    if (current) {
      if (current.busy) children.push(ui.text(t("busy"), { size: 12, wrap: true, color: "status-warning" }))
      if (state.notice) children.push(ui.text(noticeText(state.notice), { size: 12, wrap: true, color: "status-danger" }))
      const review = reviewCard()
      if (review) children.push(review)
      if (state.staging) children.push(ui.text(t("saving"), WEAK))
      children.push(providersCard(current), environmentsCard(current), credentialsCard(current))
    } else if (state.notice) children.push(ui.text(noticeText(state.notice), { size: 12, wrap: true, color: "status-danger" }))
    children.push(ui.text(t("settingsWhere"), { ...WEAK, wrap: true }))
    return ui.col({ w: "full", gap: 12 }, present(children))
  }

  // Read on the first draw, when the record is older than READ_AGE_MS, or when an event made it stale. A read sets lastRead,
  // so the redraw it causes does not read again.
  if (!state.loading && (!state.loaded || state.stale || Date.now() - state.lastRead > READ_AGE_MS)) void load()
  return body()
}
