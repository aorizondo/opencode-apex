/**
 * Bundles kdbxweb with the direct @xmldom/xmldom 0.8 (>= 0.8.15) into dist/kdbxweb.cjs.
 *
 * kdbxweb 2.1.1 pins @xmldom/xmldom ^0.7.4 and, without a DOMParser global, loads it with require().
 * That resolves to the nested 0.7.x, which is what npm audit flags. Setting globalThis.DOMParser to
 * the 0.8 package would fix it for kdbxweb, but it changes the runtime of the whole OpenCode server,
 * so this bundle aliases the require instead: no global is written at runtime (core/kdbx.ts loads
 * the bundle and checks the version it carries).
 */
import { build } from "esbuild"
import { mkdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const require = createRequire(join(root, "package.json"))

const xmldomMain = require.resolve("@xmldom/xmldom")
const xmldomVersion = JSON.parse(readFileSync(require.resolve("@xmldom/xmldom/package.json"), "utf8")).version
const [major, minor, patch] = xmldomVersion.split(".").map(Number)
if (major !== 0 || minor !== 8 || patch < 15) {
  throw new Error(`@xmldom/xmldom ${xmldomVersion} is not the patched 0.8 line (need ^0.8.15)`)
}

const entry = [
  'export * from "kdbxweb"',
  `export const XMLDOM_VERSION = ${JSON.stringify(xmldomVersion)}`,
  "",
].join("\n")

mkdirSync(join(root, "dist"), { recursive: true })
await build({
  stdin: { contents: entry, resolveDir: root, loader: "js", sourcefile: "kdbxweb-entry.js" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: join(root, "dist", "kdbxweb.cjs"),
  legalComments: "none",
  logLevel: "warning",
  plugins: [
    {
      name: "xmldom-direct",
      setup(b) {
        // Every require("@xmldom/xmldom") in the bundle, kdbxweb's included, gets the direct 0.8 copy.
        b.onResolve({ filter: /^@xmldom\/xmldom$/ }, () => ({ path: xmldomMain }))
      },
    },
  ],
})

console.log(`[build-kdbx] dist/kdbxweb.cjs bundles kdbxweb with @xmldom/xmldom ${xmldomVersion}`)
