/**
 * What each plugin instance loaded (2.4.15): the fingerprint of the files it read and a signature of every setting that
 * came from a file. The settings backend compares it with the files now: apex reads its configuration once per load, so an
 * edit of the personal file (or of the repository's) shows as "changed since load" until the plugin loads again.
 * Process-wide, keyed by directory; a signature is a short hash, never a value.
 */

import { createHash } from "node:crypto"
import { canonicalJson } from "./project-config.js"

export interface LoadedConfig {
  readonly fingerprint: string
  /** path → short hash of the value the plugin loaded with (sensitive values included). Never shown: it only tells that a value changed. */
  readonly signatures: Readonly<Record<string, string>>
  readonly at: number
}

const KEY = Symbol.for("apex.loaded.config.v1")

function holder(): Map<string, LoadedConfig> {
  const g = globalThis as Record<symbol, Map<string, LoadedConfig> | undefined>
  return (g[KEY] ??= new Map())
}

/** A short signature of a value: enough to tell that it changed, not to read it. */
export function signatureOf(value: unknown): string {
  return createHash("sha256").update(`apex-sig\u0000${canonicalJson(value)}`).digest("hex").slice(0, 10)
}

export function rememberLoaded(directory: string, loaded: LoadedConfig): void {
  holder().set(directory, loaded)
}

export function loadedFor(directory: string): LoadedConfig | undefined {
  return holder().get(directory)
}
