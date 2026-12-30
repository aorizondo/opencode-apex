/**
 * A view.Memo that draws a text field (ui.field) must have the editor's version in its key: an editor's Version() changes
 * with its text, caret and focus, and a memo rebuilds only when its key changes. Without it the fields of the machines
 * panel and the workbench took no focus and showed no typed text in 2.5.1.
 * Behaviour: the machines panel and the workbench are attached to a fake window, every editor is changed, and the memo key
 * must change. Static: every gui/ file that draws a field or makes an editor and calls view.Memo must put an editor version
 * in each of its keys; the covered files are listed. Run: bun test/gui-memo-editors.test.ts
 */
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { plugin as bunPlugin } from "bun"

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
  name: "fake-opencode-memo-editors",
  setup(build) {
    build.module("@opencode/ui", () => ({ exports: { default: ui }, loader: "object" }))
    build.module("@opencode/plugin", () => ({ exports: { default: { defineWindow: (f: unknown) => f } }, loader: "object" }))
  },
})
// The host's task scheduler: the panels only use it for retries and polls, which a test does not wait for.
;(globalThis as { task?: unknown }).task ??= { delay: () => undefined }
// Variable specifiers: the root typecheck must not follow these into gui/, which needs the gui tsconfig (@opencode/ui).
const machinesPanelModule = "../gui/machines-panel"
const workbenchPanelModule = "../gui/wb-panel"
const { attachMachinesPanel } = (await import(machinesPanelModule)) as { attachMachinesPanel: (ctx: any) => void }
const { attachWorkbenchPanel } = (await import(workbenchPanelModule)) as { attachWorkbenchPanel: (ctx: any) => void }

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}
const settle = () => new Promise((done) => setTimeout(done, 20))

interface FakeEditor { Text(): string; SetText(text: string): void; Version(): number }

/** A window on a fake host: records its editors and its panels. Route is a session, so the panels read and register. */
function fakeWindow(rpc: (method: string) => unknown) {
  const editors: FakeEditor[] = []
  const panels: { render: (view: unknown, props: unknown) => Tree }[] = []
  const reply = (output: unknown) => ({ ok: true, json: { output } })
  const signal = () => {
    let version = 0
    return { Fire: () => void (version += 1), Version: () => version, Connect: () => undefined }
  }
  const ctx = {
    GetService(name: string) {
      if (name === "App") return { Locale: () => "en", Route: () => ({ kind: "session", server: "srv", directory: "/work" }), LocaleChanged: { Connect: () => undefined }, RouteChanged: { Connect: () => undefined } }
      if (name === "Layout") return { OpenPanel: () => undefined }
      if (name === "Server") return { Connected: { Connect: () => undefined }, OnEvent: () => ({ Connect: () => undefined }), RpcAsync: async (_id: string, method: string) => reply(rpc(method)) }
      if (name === "Store") return { Value: (_key: string, fallback: unknown) => { let value = fallback; return { Get: () => value, Set: (next: unknown) => (value = next), Version: () => 0 } } }
      throw new Error(`no service ${name}`)
    },
    CreateSignal: signal,
    CreateEditor(text = "") {
      let value = text
      let version = 0
      const editor: FakeEditor = { Text: () => value, SetText: (next: string) => ((value = next), (version += 1)), Version: () => version }
      editors.push(editor)
      return editor
    },
    AddPanel(options: { render: (view: unknown, props: unknown) => Tree }) {
      panels.push(options)
      return { Withdraw: () => undefined }
    },
    AddCommand: () => ({ Withdraw: () => undefined }),
  }
  /** The memo key of one draw: the key the panel passes to view.Memo. */
  const draw = (): string => {
    let key = ""
    const view = { Memo: (_name: string, memoKey: string, build: () => Tree) => ((key = memoKey), build()) }
    panels.at(-1)!.render(view, { active: false, width: 480, height: 600, sessionId: "ses_1" })
    return key
  }
  return { ctx, editors, panels, draw }
}

/** Every editor changed in turn: the memo key must change each time. */
function checkEditors(label: string, win: ReturnType<typeof fakeWindow>, count: number) {
  const before = win.draw()
  check(`${label}: ${count} editors made before the first draw`, win.editors.length >= count, win.editors.length)
  let key = before
  for (const [index, editor] of win.editors.slice(0, count).entries()) {
    editor.SetText(`typed ${index}`)
    const next = win.draw()
    check(`${label}: editor ${index} changes the memo key`, next !== key, { before: key, after: next })
    key = next
  }
}

console.log("machines panel")
{
  const win = fakeWindow((method) => {
    if (method === "machines.list") return { enabled: true, providers: [], machines: [] }
    if (method === "machines.door") return { enabled: false }
    return {}
  })
  attachMachinesPanel(win.ctx)
  await settle()
  check("the panel registers once the module is on", win.panels.length === 1, win.panels.length)
  // rowVersion and allVersion are the first two editors the panel makes (the detail's version and update all's version).
  checkEditors("machines: row and update-all version fields", win, 2)
}

console.log("workbench panel")
{
  const win = fakeWindow((method) => (method === "workbench.status" ? { enabled: true } : {}))
  attachWorkbenchPanel(win.ctx)
  await settle()
  // The memory tab makes its text editor when the switch is on and the tabs are mounted.
  checkEditors("workbench: tab text editors", win, 1)
}

console.log("static: gui/ memos that draw a field")
{
  const guiDir = fileURLToPath(new URL("../gui/", import.meta.url))
  const covered: string[] = []
  for (const name of readdirSync(guiDir).filter((item) => item.endsWith(".ts")).sort()) {
    const text = readFileSync(guiDir + name, "utf8")
    const makesEditors = /CreateEditor\(|ui\.field\(|host\.editor|editor:\s*\(/.test(text)
    const memoCalls = text.match(/view\.Memo\(/g)?.length ?? 0
    if (!makesEditors || memoCalls === 0) continue
    covered.push(name)
    const keys = [...text.matchAll(/view\.Memo\(\s*"[^"]*",\s*`([^`]*)`/g)].map((match) => match[1] ?? "")
    check(`${name}: every view.Memo key is a template literal (${memoCalls} calls)`, keys.length === memoCalls, { keys: keys.length, memoCalls })
    const declared = [...text.matchAll(/(?:const|let)\s+(\w+)\s*=\s*ctx\.CreateEditor\(/g)].map((match) => match[1] ?? "")
    for (const key of keys) {
      const ok = /[Ee]ditor/.test(key) || (declared.length > 0 && declared.every((editor) => key.includes(`${editor}.Version()`)))
      check(`${name}: a memo key carries an editor version: ${key.slice(0, 90)}`, ok, key)
    }
  }
  console.log(`  covered: ${covered.join(", ")}`)
  for (const expected of ["machines-panel.ts", "wb-panel.ts", "settings.ts", "cred.ts"]) check(`${expected} is covered by the scan`, covered.includes(expected), covered)
}

console.log("static: gui/ makes editors through freshEditor (the host hands old fields back by creation order)")
{
  const guiDir = fileURLToPath(new URL("../gui/", import.meta.url))
  const allowed = new Set(["fresh-editor.ts", "cred.ts"])
  const bare = readdirSync(guiDir)
    .filter((name) => name.endsWith(".ts") && !allowed.has(name))
    .filter((name) => /\.CreateEditor\(/.test(readFileSync(guiDir + name, "utf8")))
  check("no bare .CreateEditor( under gui/ outside fresh-editor.ts and cred.ts", bare.length === 0, bare)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
