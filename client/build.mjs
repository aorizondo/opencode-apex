// Compila la parte TUI: client/tui.tsx → dist/tui.js, client/tui-plan.tsx → dist/tui-plan.js, client/tui-machines.tsx → dist/tui-machines.js, client/tui-settings.tsx →
// dist/tui-settings.js, gui/settings-model.ts → dist/settings-model.js y rpc-ui.ts → dist/rpc-ui.js.
// Solo transforma (sin bundlear): los imports de @opentui/*, solid-js y @opencode/plugin/tui se quedan tal cual.
// Los módulos de fuera de dist/ (rpc-ui.ts, gui/settings-model.ts) se importan con "../…" desde client/; en dist/ están
// al lado, así que cada import se reescribe a "./…". La comprobación es por fichero: si un fichero importa un "../"
// que no está en la tabla, el build falla.
// Uso: `npm run build` (o `node client/build.mjs`). Requiere las devDependencies de Babel.
import { transformFileAsync } from "@babel/core"
import babelPresetSolid from "babel-preset-solid"
import presetTypeScript from "@babel/preset-typescript"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const out = join(root, "dist")

/** Imports que salen de dist/ en el fuente y dónde quedan en el build (ambos ficheros están en dist/). */
const SIBLINGS = {
  "../rpc-ui.js": "./rpc-ui.js",
  "../gui/settings-model.js": "./settings-model.js",
  "./settings-layout": "./settings-layout.js",
  "./settings-text": "./settings-text.js",
  "../gui/live-output-model.js": "./live-output-model.js",
  "../gui/plan-bar-model.js": "./plan-bar-model.js",
  "../gui/live-output-text.js": "./live-output-text.js",
  "./live-output-text": "./live-output-text.js",
  "../gui/plan-text.js": "./plan-text.js",
  "./plan-text": "./plan-text.js",
  "../gui/i18n.js": "./i18n.js",
  "./i18n": "./i18n.js",
  "../gui/machines-model.js": "./machines-model.js",
  "../gui/machines-text.js": "./machines-text.js",
  "./machines-text": "./machines-text.js",
}

const jobs = [
  { input: join(here, "tui.tsx"), output: "tui.js", solid: true },
  { input: join(here, "tui-plan.tsx"), output: "tui-plan.js", solid: true },
  { input: join(here, "tui-settings.tsx"), output: "tui-settings.js", solid: true },
  { input: join(here, "tui-machines.tsx"), output: "tui-machines.js", solid: true },
  { input: join(here, "tui-live-output.tsx"), output: "tui-live-output.js", solid: true },
  { input: join(here, "tui-workbench.tsx"), output: "tui-workbench.js", solid: true },
  { input: join(here, "tui-wb-models.tsx"), output: "tui-wb-models.js", solid: true },
  { input: join(here, "tui-wb-tools.tsx"), output: "tui-wb-tools.js", solid: true },
  { input: join(here, "tui-wb-failures.tsx"), output: "tui-wb-failures.js", solid: true },
  { input: join(here, "tui-wb-stuck.tsx"), output: "tui-wb-stuck.js", solid: true },
  { input: join(here, "tui-text.ts"), output: "tui-text.js", solid: false },
  { input: join(here, "tui-wb-text.ts"), output: "tui-wb-text.js", solid: false },
  { input: join(here, "tui-wb-format.ts"), output: "tui-wb-format.js", solid: false },
  { input: join(here, "tui-wb-memory-format.ts"), output: "tui-wb-memory-format.js", solid: false },
  { input: join(here, "tui-wb-memory.tsx"), output: "tui-wb-memory.js", solid: true },
  { input: join(here, "tui-wb-proposals.tsx"), output: "tui-wb-proposals.js", solid: true },
  { input: join(root, "gui", "settings-model.ts"), output: "settings-model.js", solid: false },
  { input: join(root, "gui", "settings-layout.ts"), output: "settings-layout.js", solid: false },
  { input: join(root, "gui", "settings-text.ts"), output: "settings-text.js", solid: false },
  { input: join(root, "gui", "live-output-model.ts"), output: "live-output-model.js", solid: false },
  { input: join(root, "gui", "plan-bar-model.ts"), output: "plan-bar-model.js", solid: false },
  { input: join(root, "gui", "live-output-text.ts"), output: "live-output-text.js", solid: false },
  { input: join(root, "gui", "plan-text.ts"), output: "plan-text.js", solid: false },
  { input: join(root, "gui", "i18n.ts"), output: "i18n.js", solid: false },
  { input: join(root, "gui", "machines-model.ts"), output: "machines-model.js", solid: false },
  { input: join(root, "gui", "machines-text.ts"), output: "machines-text.js", solid: false },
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

  // Por fichero: cada import de la tabla que el fuente usa se reescribe, y ningún "../" queda sin reescribir.
  const source = await readFile(job.input, "utf8")
  let code = result.code
  for (const [from, to] of Object.entries(SIBLINGS)) {
    if (!source.includes(`"${from}"`) && !source.includes(`'${from}'`)) continue
    code = code.split(`"${from}"`).join(`"${to}"`).split(`'${from}'`).join(`'${to}'`)
  }
  const climbing = [...code.matchAll(/from\s+["']\.\.\/[^"']*["']/g)].map((match) => match[0])
  if (climbing.length > 0) throw new Error(`${job.output}: import sin reescribir fuera de dist/: ${climbing.join(", ")}`)

  const file = join(out, job.output)
  await writeFile(file, code + "\n", "utf8")
  console.log(`ok: ${file} (${Buffer.byteLength(code, "utf8")} bytes)`)
}
