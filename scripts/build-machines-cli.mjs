// Bundles the machines command line (machines/cli/main.ts) into dist/apex-machines.mjs: one file for Node 22 or later, run
// as `npx -p opencode-apex apex-machines`. Unofficial: not affiliated with or supported by OpenCode.
import { chmodSync } from "node:fs"
import { build } from "esbuild"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const outfile = join(root, "dist", "apex-machines.mjs")

await build({
  entryPoints: [join(root, "machines", "cli", "main.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  banner: { js: "#!/usr/bin/env node" },
  // jsonc-parser's UMD build asks for a dynamic require, which an ES module bundle cannot answer: its ESM build is used.
  alias: { "jsonc-parser": join(root, "node_modules", "jsonc-parser", "lib", "esm", "main.js") },
})
chmodSync(outfile, 0o755)
console.log(`machines command line: ${outfile}`)
