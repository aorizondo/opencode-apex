/** Embeddings model consent (2.4.16) and the hs-embed-1 pins. */
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const C = await import(`${APEX}/core/embed-consent.ts`)
const R = await import(`${APEX}/daemon/model-runtime.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name} ${JSON.stringify(detail)}`)
  }
}
const dir = mkdtempSync(join(tmpdir(), "apex-consent-"))
const MB = 1024 * 1024
const reply = (installed: boolean, complete: boolean, bytes: number) => ({ runtime: { installed, models: [{ id: "hs-embed-1", complete, bytes, totalBytes: 186 * MB }] } })
try {
  console.log("\n## hs-embed-1 spec")
  const s = R.MODELS["hs-embed-1"]
  check("pinned: repo, 384 dim, no prefixes, fp32", s.repo === "hindsight-ai/hs-embed-1" && s.dim === 384 && s.prefix.query === "" && s.prefix.passage === "" && s.dtype === "fp32")
  check("every file has a 64-hex sha256 and a size", s.files.every((f: string) => /^[0-9a-f]{64}$/.test(s.sums[f].sha256) && s.sums[f].size > 0))
  check("LFS sums are the ones the Hugging Face API reports", s.sums["onnx/model.onnx"].sha256 === "ad880bb19889113774d139ca02c20d4eeda936ebefb3e0d647492b20968ce432" && s.sums["tokenizer.json"].size === 34363286)
  check("default model unchanged", R.MODELS["multilingual-e5-small"].dim === 384 && R.MODELS["multilingual-e5-small"].prefix.query === "query: ")
  const st = R.runtimeStatus(dir)
  check("status reports the pinned total", st.models.find((m: { id: string }) => m.id === "hs-embed-1").totalBytes === 34363286 + 152245964 + 1636 + 613)

  console.log("\n## Text")
  check("progress text", C.progressText(62 * MB, 186 * MB) === "62 / 186 MB (33%)" && C.progressText(5 * MB, 0) === "5 MB")
  check("mb rounds", C.mb(186 * MB) === "186 MB" && C.mb(10) === "1 MB")
  const need = C.needOf(reply(false, false, 0), "hs-embed-1", 60 * MB)
  check("need = model + runtime estimate when not installed", need.needBytes === 246 * MB && !need.installed, need)
  check("runtime present: only the missing model bytes", C.needOf(reply(true, false, 100 * MB), "hs-embed-1", 60 * MB).needBytes === 86 * MB)
  check("installed: nothing to download", C.needOf(reply(true, true, 186 * MB), "hs-embed-1", 60 * MB).installed)
  check("unknown model / bad reply", C.needOf({}, "hs-embed-1", 1) === undefined)

  console.log("\n## Consent")
  const asked: any[] = []
  const deps = (r: any, answer: "yes" | "no", sessionID = "s1") => ({ dir, model: "hs-embed-1", sessionID, directory: "/p", status: async () => r, runtimeEstimate: 60 * MB, ask: async (i: any) => (asked.push(i), answer) })
  check("installed model: granted, never asked", (await C.ensureConsent(deps(reply(true, true, 186 * MB), "no"))) === "granted" && asked.length === 0)
  check("no UI session yet: later, not asked", (await C.ensureConsent(deps(reply(false, false, 0), "yes", ""))) === "later" && asked.length === 0)
  check("no answer from the UI (headless) is denied", (await C.ensureConsent({ ...deps(reply(false, false, 0), "no"), ask: (i: any) => C.askDownload(i, undefined) })) === "denied")
  check("denied: nothing remembered", (await C.ensureConsent(deps(reply(false, false, 0), "no"))) === "denied" && Object.keys(C.readGrants(dir)).length === 0 && asked.length === 1 && asked[0].need.needBytes === 246 * MB, asked.length)
  check("yes: granted and remembered", (await C.ensureConsent(deps(reply(false, false, 0), "yes"))) === "granted" && C.readGrants(dir)["hs-embed-1"] !== undefined)
  const before = asked.length
  check("asked once: the grant is remembered", (await C.ensureConsent(deps(reply(false, false, 0), "no"))) === "granted" && asked.length === before)
  check("daemon unreachable: later", (await C.ensureConsent({ ...deps({}, "yes"), status: async () => { throw new Error("down") } })) === "later")
  const ui = { askApproval: async (i: any) => ({ status: "answered", option: "yes", seen: i }) }
  check("askDownload: yes only for the yes option, text carries the size", (await C.askDownload({ sessionID: "s", directory: "/p", need }, ui as never)) === "yes")
  let text = ""
  await C.askDownload({ sessionID: "s", directory: "/p", need }, { askApproval: async (i: any) => ((text = i.description), { status: "timeout" }) } as never)
  check("timeout is no; description names the MB", text.includes("246 MB"), text)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
