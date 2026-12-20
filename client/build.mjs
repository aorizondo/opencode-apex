// Compila la parte TUI: client/tui.tsx → dist/tui.js, client/tui-plan.tsx → dist/tui-plan.js y rpc-ui.ts → dist/rpc-ui.js.
// Solo transforma (sin bundlear): los imports de @opentui/*, solid-js y @opencode/plugin/tui se quedan tal cual.
// Los tui*.tsx importan "../rpc-ui.js" desde client/; en dist/ ese módulo está al lado, así que el import se reescribe.
// Uso: `npm run build` (o `node client/build.mjs`). Requiere las devDependencies de Babel.
import { transformFileAsync } from "@babel/core"
import babelPresetSolid from "babel-preset-solid"
import presetTypeScript from "@babel/preset-typescript"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const out = join(root, "dist")

const jobs = [
  { input: join(here, "tui.tsx"), output: "tui.js", solid: true },
  { input: join(here, "tui-plan.tsx"), output: "tui-plan.js", solid: true },
  { input: join(root, "rpc-ui.ts"), output: "rpc-ui.js", solid: false },
]

await mkdir(out, { recursive: true })

for (const job of jobs) {
  const presets = [
    // Se aplican de abajo arriba: primero quita los tipos de TypeScript y luego transforma el JSX de Solid.
    ...(job.solid ? [[babelPresetSolid, { generate: "universal", moduleName: "@opentui/solid" }]] : []),
    [presetTypeScript, { isTSX: job.solid, allExtensions: true }],
  ]
  const result = await transformFileAsync(job.input, { babelrc: false, configFile: false, presets, sourceMaps: false })
  if (!result?.code) throw new Error(`babel no devolvió código para ${job.input}`)

  let code = result.code
  if (job.solid) {
    const before = code
    code = code.replace(/from "\.\.\/rpc-ui\.js"/g, 'from "./rpc-ui.js"')
    if (code === before) throw new Error("no se encontró el import de rpc-ui en tui.tsx")
  }

  const file = join(out, job.output)
  await writeFile(file, code + "\n", "utf8")
  console.log(`ok: ${file} (${Buffer.byteLength(code, "utf8")} bytes)`)
}
