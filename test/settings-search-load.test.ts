/**
 * The settings page drawn against a fake host, to count what one draw builds: nodes, setting rows, and the time under Bun
 * (a relative measure only: the Desktop sandbox runs a draw far slower). The host stops a plugin that runs more than 250 ms
 * without awaiting, so the counts are what the test asserts. Run: bun test/settings-search-load.test.ts
 */
import { plugin as bunPlugin } from "bun"
import { settingsSchemaEntries } from "../core/settings-schema.js"
import { RPC_ID } from "../gui/cred-types.js"

type Tree = { kind: string; props: Record<string, unknown>; children: Tree[] }

/** `ui.text("words", opts)`, `ui.frame(opts, children)`, `ui.col(children)`: the first argument may be words, options or children. */
function node(kind: string) {
  return (first?: unknown, second?: unknown): Tree => {
    if (typeof first === "string") return { kind, props: { text: first, ...((second as object | undefined) ?? {}) }, children: [] }
    if (Array.isArray(first)) return { kind, props: {}, children: flat(first) }
    return { kind, props: (first as Record<string, unknown>) ?? {}, children: flat(second) }
  }
}
function flat(value: unknown): Tree[] {
  if (value === null || value === undefined || value === false) return []
  if (Array.isArray(value)) return value.flatMap(flat)
  return [value as Tree]
}
const ui = new Proxy({}, { get: (_target, kind: string) => node(kind) })
bunPlugin({
  name: "fake-opencode-settings",
  setup(build) {
    build.module("@opencode/ui", () => ({ exports: { default: ui }, loader: "object" }))
    build.module("@opencode/plugin", () => ({ exports: { default: { defineWindow: (f: unknown) => f } }, loader: "object" }))
  },
})
const settingsModule = "../gui/settings"
const { attachSettings } = (await import(settingsModule)) as { attachSettings: (ctx: unknown) => void }

/** Every node of a tree, once each. */
export function walk(root: Tree): Tree[] {
  return [root, ...root.children.flatMap(walk)]
}

/** The preview's config shape: two providers with four steps each, three environments (scripts/web-serve-machines.ts). */
export function previewRows(): Record<string, unknown>[] {
  const providers = Object.fromEntries(["alpha", "beta"].map((name) => [name, { create: `make ${name}`, connect: `join ${name}`, suspend: `stop ${name}`, destroy: `drop ${name}` }]))
  const environments = Object.fromEntries(["one", "two", "three"].map((name) => [name, { provider: "alpha", vars: { REGION: name, SIZE: "small" } }]))
  return settingsSchemaEntries().map((row) => {
    if (row.path === "machines.providers") return { ...row, value: providers, origin: "opencode.json (global)" }
    if (row.path === "machines.environments") return { ...row, value: environments, origin: "opencode.json (global)" }
    return { ...row, value: row.default, origin: "default" }
  }) as unknown as Record<string, unknown>[]
}

/** A field the fake host keeps for a plugin, by creation order, across "reloads" (as OpenCode Desktop does). */
export type HostField = { text: string; version: number }
type FakeEditor = { Text: () => string; SetText: (text: string) => void; Version: () => number }

export interface PageOptions {
  /** The host's fields of the plugin: an editor made n-th gets field n back with its text and ignores its initial text. */
  fields?: HostField[]
  /** settings.get's rows for this call (the n-th call, from 0); the page's `rows` by default. */
  get?: (call: number) => Promise<Record<string, unknown>[]> | Record<string, unknown>[]
  /** The reply's output of any other method (settings.set, settings.confirm…); undefined falls back to the defaults. */
  rpc?: (method: string, input: unknown) => unknown
}

/** A fresh page on a fake host with these rows. Returns the page's draw and the search editor (the third editor the page creates). */
export async function openPage(rows: Record<string, unknown>[], options: PageOptions = {}) {
  const pages: { render: (view: unknown, props: unknown) => Tree }[] = []
  const editors: FakeEditor[] = []
  const connected: ((up: boolean) => void)[] = []
  let gets = 0
  const reply = (output: unknown) => ({ ok: true, json: { output } })
  const ctx = {
    GetService(name: string) {
      if (name === "App") return { Locale: () => "es", Route: () => ({ directory: "/work/project" }), LocaleChanged: { Connect: () => undefined } }
      if (name === "Server")
        return {
          Connected: { Connect: (handler: (up: boolean) => void) => void connected.push(handler) },
          RpcAsync: async (id: string, method: string, input: unknown) => {
            if (id !== RPC_ID) return { ok: false }
            const own = options.rpc?.(method, input)
            if (own !== undefined) return reply(own)
            if (method === "settings.get") return reply({ entries: options.get ? await options.get(gets++) : rows, target: { file: "/home/x/.config/opencode/opencode.json", exists: true }, version: "2.5.1", deprecated: {} })
            if (method === "settings.schema") return reply({ entries: settingsSchemaEntries() })
            if (method === "voice.models") return reply({ models: [] })
            return reply({})
          },
        }
      if (name === "Store") return { Value: (_key: string, fallback: unknown) => { let value = fallback; return { Get: () => value, Set: (next: unknown) => (value = next) } } }
      if (name === "Toast") return { Success: () => undefined, Error: () => undefined }
      if (name === "Models") return { List: () => [] }
      throw new Error(`no service ${name}`)
    },
    CreateSignal: () => ({ Fire: () => undefined }),
    CreateEditor(text = "") {
      const fields = options.fields ?? []
      const field = (fields[editors.length] ??= { text, version: 0 })
      const editor = { Text: () => field.text, SetText: (next: string) => ((field.text = next), (field.version += 1)), Version: () => field.version }
      editors.push(editor)
      return editor
    },
    AddSettingsPage(options: { render: (view: unknown, props: unknown) => Tree }) {
      pages.push(options)
      return { Withdraw: () => undefined }
    },
  }
  attachSettings(ctx)
  await new Promise((done) => setTimeout(done, 20))
  const page = pages.at(-1)!
  const view = { Memo: (_key: string, _deps: string, build: () => Tree) => build() }
  return { draw: () => page.render(view, {}), search: editors[2]!, editors, reconnect: () => connected.forEach((handler) => handler(true)) }
}

/** One draw for a search text: nodes built, setting rows drawn, and the time it took under Bun. */
export async function measure(rows: Record<string, unknown>[], query: string) {
  const page = await openPage(rows)
  page.search.SetText(query)
  const started = performance.now()
  const tree = page.draw()
  const ms = performance.now() - started
  const nodes = walk(tree)
  return { nodes: nodes.length, rows: nodes.filter((item) => String(item.props.key ?? "").startsWith("row-")).length, ms: Math.round(ms) }
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz".split("")
const QUERIES = ["", "p", "e", "pu", "puerta", ...LETTERS]
// The page's own budget: the row cap, and a node ceiling far below what one draw built before the fix (3876 nodes).
const NODE_CEILING = 1200

if (import.meta.main) {
  const { SEARCH_ROW_CAP } = await import("../gui/settings-view.js")
  const configs = [["schema default", settingsSchemaEntries().map((row) => ({ ...row, value: row.default, origin: "default" }))], ["preview", previewRows()]] as const
  let passed = 0
  let failed = 0
  const check = (label: string, ok: boolean, detail?: unknown) => {
    if (ok) passed += 1
    else failed += 1
    console.log(`${ok ? "✓" : "✗"} ${label}${ok || detail === undefined ? "" : " " + JSON.stringify(detail)}`)
  }
  for (const [label, rows] of configs) {
    console.log(label)
    for (const query of QUERIES) {
      let result: { nodes: number; rows: number; ms: number } | undefined
      try {
        result = await measure(rows as Record<string, unknown>[], query)
      } catch (error) {
        check(`${label} "${query}" draws without a throw`, false, String(error))
        continue
      }
      console.log(`  ${JSON.stringify(query)} nodes=${result.nodes} rows=${result.rows} bun_ms=${result.ms}`)
      check(`${label} "${query}": rows at most ${SEARCH_ROW_CAP}`, result.rows <= SEARCH_ROW_CAP, result)
      check(`${label} "${query}": nodes at most ${NODE_CEILING}`, result.nodes <= NODE_CEILING, result)
    }
  }

  console.log("search index: built by load() with the rows, never kept from rows a pending load replaces")
  {
    let sectionReads = 0
    const counted = previewRows().map((row) => {
      const section = row.section
      const copy = { ...row }
      Object.defineProperty(copy, "section", { enumerable: true, get: () => ((sectionReads += 1), section) })
      return copy
    })
    await openPage(counted)
    check("after load(), before any draw, every row's search text was built", sectionReads >= counted.length, { sectionReads, rows: counted.length })

    const all = previewRows()
    const without = all.filter((row) => row.path !== "voice.tts.speed")
    let release = (): void => undefined
    const held = new Promise<void>((done) => (release = done))
    const page = await openPage(all, { get: async (call) => (call === 0 ? without : (await held, all)) })
    page.search.SetText("voice.tts.speed")
    const isRow = (item: Tree) => item.props.key === "row-voice.tts.speed"
    check("the first rows lack the key: the search finds nothing", !walk(page.draw()).some(isRow))
    page.reconnect()
    await new Promise((done) => setTimeout(done, 10))
    page.draw()
    release()
    await new Promise((done) => setTimeout(done, 20))
    check("a draw during the pending load does not leave an index of the old rows: the new key is found", walk(page.draw()).some(isRow))
  }

  console.log("rows replaced while a field is on screen (after Apply, after Confirm, on reconnect): an untouched field takes the new value")
  {
    const KEY = "advisor.timeoutMs"
    const OTHER = "advisor.ask.timeoutMs"
    const isField = (key: string) => (item: Tree) => item.props.key === `field-${key}`
    const editorOf = (tree: Tree, key: string) => walk(tree).find(isField(key))?.props.editor as { Text(): string; SetText(text: string): void } | undefined
    const staged = (tree: Tree) => walk(tree).some((item) => item.props.key === "apply-bar")
    const press = async (tree: Tree, test: (item: Tree) => boolean) => {
      const target = walk(tree).find(test)
      ;(target?.props.onPress as (() => void) | undefined)?.()
      await new Promise((done) => setTimeout(done, 10))
      return target !== undefined
    }
    const withValue = (value: unknown) => previewRows().map((row) => (row.path === KEY ? { ...row, value, origin: "opencode.json (global)" } : row))
    /** settings.get answers with `current` once the gate (if any) opens. */
    const harness = async (rpc?: PageOptions["rpc"]) => {
      const state = { current: previewRows(), gate: undefined as Promise<void> | undefined, open: (): void => undefined }
      const page = await openPage(state.current, { rpc, get: async () => (state.gate && (await state.gate), state.current) })
      const hold = () => (state.gate = new Promise<void>((done) => (state.open = done)))
      const release = async (rows: Record<string, unknown>[]) => {
        state.current = rows
        state.gate = undefined
        state.open()
        await new Promise((done) => setTimeout(done, 20))
      }
      page.search.SetText("timeoutms")
      return { page, hold, release, drawTwice: () => (page.draw(), page.draw() as Tree) }
    }

    {
      const { page, hold, release, drawTwice } = await harness((method) => (method === "settings.set" ? { status: "accepted", applies: "now" } : undefined))
      let tree = drawTwice()
      editorOf(tree, KEY)?.SetText("77")
      tree = page.draw()
      hold()
      check("plain Apply: the typed value is staged and the Apply button is there", staged(tree) && (await press(tree, (item) => item.props.key === "apply")))
      page.draw()
      await release(withValue(77))
      tree = drawTwice()
      check("plain Apply, rows held then replaced: nothing staged", !staged(tree))
      check("plain Apply: the field shows the applied value", editorOf(tree, KEY)?.Text() === "77", editorOf(tree, KEY)?.Text())
    }

    {
      const pending = { status: "pending", pending: { pendingID: "p1", nonce: "n1", expiresAt: Date.now() + 60_000, changes: [{ path: KEY, from: 10000, to: 77 }] } }
      const { page, hold, release, drawTwice } = await harness((method) => (method === "settings.set" ? pending : method === "settings.confirm" ? { status: "accepted", applies: "now" } : undefined))
      let tree = drawTwice()
      editorOf(tree, KEY)?.SetText("77")
      tree = page.draw()
      hold()
      await press(tree, (item) => item.props.key === "apply")
      page.draw()
      await release(previewRows())
      tree = drawTwice()
      hold()
      check("review: Apply opens the card with Confirm", await press(tree, (item) => item.kind === "button" && item.props.text === "Confirmar"))
      page.draw()
      await release(withValue(77))
      tree = drawTwice()
      check("review, rows held after Confirm then replaced: nothing staged", !staged(tree))
      check("review: the field shows the confirmed value", editorOf(tree, KEY)?.Text() === "77", editorOf(tree, KEY)?.Text())
    }

    {
      const { page, hold, release, drawTwice } = await harness()
      let tree = drawTwice()
      editorOf(tree, OTHER)?.SetText("4321")
      hold()
      page.reconnect()
      page.draw()
      await release(withValue(77))
      tree = drawTwice()
      check("reconnect: the untouched field takes the new value", editorOf(tree, KEY)?.Text() === "77", editorOf(tree, KEY)?.Text())
      check("reconnect: the field being typed in keeps its text and stays staged", editorOf(tree, OTHER)?.Text() === "4321" && staged(tree))
      check("reconnect: only the typed field is staged", walk(tree).some((item) => typeof item.props.text === "string" && /^1 cambio/.test(item.props.text as string)))
    }

    {
      let failing = false
      const { page, release, drawTwice } = await harness((method) => (method === "settings.get" && failing ? { error: "away", code: "rpc" } : undefined))
      drawTwice()
      failing = true
      page.reconnect()
      await new Promise((done) => setTimeout(done, 20))
      let tree = drawTwice()
      failing = false
      await release(withValue(77))
      check("a failed read: Retry is drawn", await press(tree, (item) => item.kind === "button" && item.props.text === "Reintentar"))
      tree = drawTwice()
      check("Retry after a failed read: the untouched field takes the new value, nothing staged", editorOf(tree, KEY)?.Text() === "77" && !staged(tree), editorOf(tree, KEY)?.Text())
    }
  }

  console.log("a throw in the body's draw: drawn in place, not thrown, warned once from the watch loop")
  {
    const warnings: string[] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
    try {
      const page = await openPage(previewRows())
      const text = page.search.Text
      page.search.Text = () => {
        throw new Error("boom in draw")
      }
      let tree: Tree | undefined
      let thrown: unknown
      try {
        tree = page.draw()
        tree = page.draw()
      } catch (error) {
        thrown = error
      }
      page.search.Text = text
      check("the throw does not leave the page's draw", thrown === undefined && tree !== undefined, String(thrown))
      const nodes = tree ? walk(tree) : []
      check("a danger callout holds the message, selectable", nodes.some((item) => item.props.key === "draw-failed" && item.props.fill === "status-danger-bg") && nodes.some((item) => item.props.text === "boom in draw" && item.props.selectable === true))
      const retry = nodes.find((item) => item.props.key === "draw-retry")
      check("the callout has Retry", typeof retry?.props.onPress === "function")
      check("nothing is logged while drawing", warnings.length === 0, warnings)
      await new Promise((done) => setTimeout(done, 4400))
      check("the watch loop warned once, with the message", warnings.filter((line) => line.includes("failed to draw") && line.includes("boom in draw")).length === 1, warnings)
      ;(retry?.props.onPress as (() => void) | undefined)?.()
      const healed = walk(page.draw())
      page.search.Text = () => {
        throw new Error("x".repeat(9000))
      }
      const long = walk(page.draw())
      page.search.Text = text
      const drawn = long.filter((item) => item.props.selectable === true).reduce((total, item) => total + String(item.props.text ?? "").length, 0)
      check("a long throw: the callout draws at most 4000 characters of message and stack", long.some((item) => item.props.key === "draw-failed") && drawn > 0 && drawn <= 4000, drawn)
      ;(long.find((item) => item.props.key === "draw-retry")?.props.onPress as (() => void) | undefined)?.()
      check("Retry draws the page again", !healed.some((item) => item.props.key === "draw-failed") && healed.some((item) => item.props.key === "settings-search"))
    } finally {
      console.warn = original
    }
  }

  console.log(`\n${passed} ✓ · ${failed} ✗`)
  if (failed > 0) process.exit(1)
}
