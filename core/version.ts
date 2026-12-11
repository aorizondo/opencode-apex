/**
 * The plugin's version: the `version` of package.json, the single source. Read at load like core/compat.ts
 * reads package manifests, so there is no second copy to keep in step.
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

function readVersion(): string {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version?: unknown }
  return typeof manifest.version === "string" ? manifest.version : "0.0.0"
}

export const APEX_VERSION: string = readVersion()
