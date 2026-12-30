/**
 * Setup view of the machines panel (gui/machines-config.ts): where the problems of a refused press are drawn. A Remove in
 * the providers or machines list draws its problems under that row, with or without an editor open; an editor's own
 * controls draw theirs inside the editor; a credentials row draws its own; and no place draws another place's problems.
 * Behaviour: the view is drawn on a fake window and a fake ui (a tree of plain nodes), and its buttons are pressed.
 * Run: bun test/machines-config-view.test.ts
 */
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
  name: "fake-opencode-machines-config-view",
  setup(build) {
    build.module("@opencode/ui", () => ({ exports: { default: ui }, loader: "object" }))
    build.module("@opencode/plugin", () => ({ exports: { default: { defineWindow: (f: unknown) => f } }, loader: "object" }))
  },
})
;(globalThis as { task?: unknown }).task ??= { delay: () => undefined }
// A variable specifier: the root typecheck must not follow it into gui/, which needs the gui tsconfig (@opencode/ui).
const setupModule = "../gui/machines-config"
const { machinesSetup } = (await import(setupModule)) as { machinesSetup: (ctx: any, deps: any) => Tree }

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

/** Provider mock is named by demo1 (recorded: in use), demo2 and demo3; mock-b by nothing. demo2 asks for a variable no longer stored. */
const GET = {
  providers: { mock: { create: { exec: ["make"] } }, "mock-b": { create: { exec: ["make"] } } },
  environments: { demo1: { provider: "mock" }, demo2: { provider: "mock" }, demo3: { provider: "mock" } },
  credMachines: { demo2: ["GONE"] },
  credVars: ["TOKEN"],
  credNames: [],
  recorded: ["demo1"],
  busy: false,
  personal: [],
}

/** The setup view on a fake window, read once. draw() returns the tree of one draw; staged lists the stage calls. */
async function openView() {
  const staged: unknown[] = []
  const ctx = {
    GetService(name: string) {
      if (name === "App") return { Locale: () => "en", Route: () => ({ kind: "session", sessionId: "ses_1", directory: "/work" }) }
      if (name === "Server") return { OnEvent: () => ({ Connect: () => undefined }) }
      throw new Error(`no service ${name}`)
    },
    CreateEditor(text = "") {
      let value = text
      return { Text: () => value, SetText: (next: string) => void (value = next), Version: () => 0 }
    },
  }
  const deps = {
    call: async (method: string, input?: Record<string, unknown>) => {
      if (method === "machines.config.get") return GET
      if (method === "machines.config.stage") staged.push(input)
      return {}
    },
    locale: () => "en",
    back: () => undefined,
  }
  const draw = (): Tree => machinesSetup(ctx, deps)
  draw()
  await settle()
  return { draw, staged }
}

function find(tree: Tree, test: (item: Tree) => boolean): Tree | undefined {
  if (test(tree)) return tree
  for (const child of tree.children) {
    const got = find(child, test)
    if (got) return got
  }
  return undefined
}
const all = (tree: Tree, test: (item: Tree) => boolean): Tree[] => [...(test(tree) ? [tree] : []), ...tree.children.flatMap((child) => all(child, test))]
const danger = (tree: Tree | undefined): string[] => (tree ? all(tree, (item) => item.kind === "text" && item.props.color === "status-danger").map((item) => String(item.props.text)) : [])
/** The block of one list row: the col whose first child is the row holding the title press with this key. */
const rowBlock = (tree: Tree, titleKey: string): Tree | undefined =>
  find(tree, (item) => item.kind === "col" && item.children[0]?.kind === "row" && item.children[0].children.some((child) => child.props.key === titleKey))
/** The open editor: the col that has its title text as a direct child. */
const editorBlock = (tree: Tree, title: string): Tree | undefined => find(tree, (item) => item.kind === "col" && item.children.some((child) => child.kind === "text" && child.props.text === title))
const buttonIn = (tree: Tree | undefined, text: string): Tree | undefined => (tree ? find(tree, (item) => item.kind === "button" && item.props.text === text) : undefined)
/** Presses a button or a title (its onPress), then lets the view settle. */
async function press(target: Tree | undefined): Promise<void> {
  ;(target?.props.onPress as (() => void) | undefined)?.()
  await settle()
}
const IN_USE = "The machine demo1 exists and runs on this provider."
const named = (machine: string) => `The machine ${machine} is set up with this provider.`
const providerLines = (lines: string[]) => lines.length === 3 && lines[0]!.startsWith(IN_USE) && lines[1]!.startsWith(named("demo2")) && lines[2]!.startsWith(named("demo3"))

console.log("## a list Remove draws its problems under its row")
{
  const view = await openView()
  await press(buttonIn(rowBlock(view.draw(), "provider-mock"), "Remove provider"))
  const tree = view.draw()
  check("(a) provider in use, no editor: the three lines under the mock row", providerLines(danger(rowBlock(tree, "provider-mock"))), danger(rowBlock(tree, "provider-mock")))
  check("(a) and nowhere else", danger(tree).length === 3, danger(tree))
  check("(a) nothing is staged", view.staged.length === 0, view.staged)
  await press(buttonIn(rowBlock(tree, "provider-mock-b"), "Remove provider"))
  const after = view.draw()
  // The fake server's empty stage reply draws the "unreadable" notice at the top: only the rows are checked here.
  check("a provider nothing names is staged, and the lines under the mock row go", view.staged.length === 1 && danger(rowBlock(after, "provider-mock")).length === 0 && danger(rowBlock(after, "provider-mock-b")).length === 0, { staged: view.staged, lines: danger(after) })
}
{
  const view = await openView()
  await press(find(view.draw(), (item) => item.props.key === "env-demo2"))
  check("the machine editor of demo2 is open", editorBlock(view.draw(), "Machine demo2") !== undefined)
  await press(buttonIn(rowBlock(view.draw(), "provider-mock"), "Remove provider"))
  const tree = view.draw()
  check("(b) machine editor open: the three lines under the mock row", providerLines(danger(rowBlock(tree, "provider-mock"))), danger(rowBlock(tree, "provider-mock")))
  check("(b) and none inside the machine editor", danger(editorBlock(tree, "Machine demo2")).length === 0, danger(editorBlock(tree, "Machine demo2")))
  check("(b) and nowhere else", danger(tree).length === 3, danger(tree))
}
{
  const view = await openView()
  await press(find(view.draw(), (item) => item.props.key === "provider-mock"))
  const editor = editorBlock(view.draw(), "Provider mock")
  check("the provider editor of mock is open", editor !== undefined)
  await press(buttonIn(editor, "Remove provider"))
  const tree = view.draw()
  check("(c) the editor's Remove: the three lines inside the editor", providerLines(danger(editorBlock(tree, "Provider mock"))), danger(editorBlock(tree, "Provider mock")))
  check("(c) and none under the mock row", danger(rowBlock(tree, "provider-mock")).length === 0, danger(rowBlock(tree, "provider-mock")))
  check("(c) and nowhere else", danger(tree).length === 3, danger(tree))
  await press(buttonIn(rowBlock(tree, "provider-mock"), "Remove provider"))
  const listed = view.draw()
  check("the list Remove with that editor open: under the row, not in the editor", providerLines(danger(rowBlock(listed, "provider-mock"))) && danger(editorBlock(listed, "Provider mock")).length === 0, danger(listed))
  await press(buttonIn(editorBlock(listed, "Provider mock"), "Close"))
  check("closing the editor clears them", danger(view.draw()).length === 0, danger(view.draw()))
}
{
  const view = await openView()
  await press(find(view.draw(), (item) => item.props.key === "provider-mock-b"))
  await press(buttonIn(rowBlock(view.draw(), "env-demo1"), "Remove machine"))
  const tree = view.draw()
  const lines = danger(rowBlock(tree, "env-demo1"))
  check("(d) a recorded machine: its line under the demo1 row", lines.length === 1 && lines[0]!.startsWith("The machine demo1 exists."), lines)
  check("(d) and not in the open provider editor, nor anywhere else", danger(editorBlock(tree, "Provider mock-b")).length === 0 && danger(tree).length === 1, danger(tree))
}

console.log("## a credentials row draws its own problems, and only its own")
{
  const view = await openView()
  await press(find(view.draw(), (item) => item.props.key === "cred-machine-demo2"))
  await press(buttonIn(rowBlock(view.draw(), "cred-machine-demo2"), "Save"))
  const tree = view.draw()
  const lines = danger(rowBlock(tree, "cred-machine-demo2"))
  check("a Save with an unknown variable and no draft: its line in the demo2 credentials row", lines.length === 1 && lines[0]!.startsWith("The variable GONE"), lines)
  check("and nowhere else", danger(tree).length === 1, danger(tree))
  await press(buttonIn(rowBlock(tree, "provider-mock"), "Remove provider"))
  const next = view.draw()
  check("a list Remove then replaces them: under its row, not in the credentials row", providerLines(danger(rowBlock(next, "provider-mock"))) && danger(rowBlock(next, "cred-machine-demo2")).length === 0, danger(next))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)