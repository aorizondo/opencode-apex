// Bundles the machine worker (machines/worker/main.ts) into dist/apex-machine-worker.mjs: one file for Node 22 or later, or Bun,
// with no dependencies, run with `apex-machine-worker`. Unofficial: not affiliated with or supported by OpenCode.
import { chmodSync } from "node:fs"
import { build } from "esbuild"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const outfile = join(root, "dist", "apex-machine-worker.mjs")

await build({
  entryPoints: [join(root, "machines", "worker", "main.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  banner: { js: "#!/usr/bin/env node" },
  // A build that must report another version (the update tests build a newer worker): APEX_MACHINE_BUILD_VERSION=x.y.z.
  define: process.env.APEX_MACHINE_BUILD_VERSION === undefined ? {} : { APEX_MACHINE_BUILD_VERSION: JSON.stringify(process.env.APEX_MACHINE_BUILD_VERSION) },
})
chmodSync(outfile, 0o755)
console.log(`machine worker: ${outfile}`)