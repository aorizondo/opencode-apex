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

/** A fresh page on a fake host with these rows. Returns the page's draw and the search editor (the third editor the page creates). */
export async function openPage(rows: Record<string, unknown>[]) {
  const pages: { render: (view: unknown, props: unknown) => Tree }[] = []
  const editors: { Text: () => string; SetText: (text: string) => void; Version: () => number }[] = []
  const reply = (output: unknown) => ({ ok: true, json: { output } })
  const ctx = {
    GetService(name: string) {
      if (name === "App") return { Locale: () => "es", Route: () => ({ directory: "/work/project" }), LocaleChanged: { Connect: () => undefined } }
      if (name === "Server")
        return {
          Connected: { Connect: () => undefined },
          RpcAsync: async (id: string, method: string) => {
            if (id !== RPC_ID) return { ok: false }
            if (method === "settings.get") return reply({ entries: rows, target: { file: "/home/x/.config/opencode/opencode.json", exists: true }, version: "2.5.1", deprecated: {} })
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
      let value = text
      let version = 0
      const editor = { Text: () => value, SetText: (next: string) => ((value = next), (version += 1)), Version: () => version }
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
  return { draw: () => page.render(view, {}), search: editors[2]! }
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
  console.log(`\n${passed} ✓ · ${failed} ✗`)
  if (failed > 0) process.exit(1)
}
