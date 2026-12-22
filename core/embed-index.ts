/**
 * Embedding index of the daemon (WORKBENCH D9, W14): one vector per recall entry, keyed by entry id.
 *
 * Each record keeps the content hash, the model and the dim. An entry is stale when its hash changed or the index was
 * built with another model or dim; stale vectors are never ranked. Vectors are stored as base64 float32 (no JSON number
 * arrays). Pure apart from `saveEmbedIndex` / `loadEmbedIndex`, which take the file path.
 */

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export interface EmbedRecord {
  readonly id: string
  /** sha256 of the embedded text, 16 hex. */
  readonly hash: string
  /** Base64 of the Float32Array, `dim` values, L2-normalised. */
  readonly vector: string
}

export interface EmbedIndexFile {
  readonly v: 1
  readonly model: string
  readonly dim: number
  readonly records: Record<string, EmbedRecord>
}

export interface EmbedStatus {
  readonly model: string
  readonly dim: number
  readonly indexed: number
  readonly stale: number
}

export const textHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16)

export function encodeVector(vector: Float32Array): string {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString("base64")
}

export function decodeVector(base64: string, dim: number): Float32Array {
  const bytes = Buffer.from(base64, "base64")
  if (bytes.byteLength !== dim * 4) throw new Error("embedding vector has the wrong length")
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Float32Array(copy.buffer)
}

export function emptyIndex(model: string, dim: number): EmbedIndexFile {
  return { v: 1, model, dim, records: {} }
}

/** Entries whose text is new or changed, and ids that are no longer in the corpus. */
export function planUpdate(
  index: EmbedIndexFile,
  entries: readonly { id: string; text: string }[],
): { missing: { id: string; text: string; hash: string }[]; removed: string[] } {
  const wanted = new Set<string>()
  const missing: { id: string; text: string; hash: string }[] = []
  for (const entry of entries) {
    wanted.add(entry.id)
    const hash = textHash(entry.text)
    if (index.records[entry.id]?.hash !== hash) missing.push({ id: entry.id, text: entry.text, hash })
  }
  const removed = Object.keys(index.records).filter((id) => !wanted.has(id))
  return { missing, removed }
}

/** Returns a new index with the given vectors stored; vectors must already be `dim` long. */
export function withVectors(
  index: EmbedIndexFile,
  items: readonly { id: string; hash: string; vector: Float32Array }[],
  removed: readonly string[] = [],
): EmbedIndexFile {
  const records: Record<string, EmbedRecord> = { ...index.records }
  for (const id of removed) delete records[id]
  for (const item of items) {
    if (item.vector.length !== index.dim) throw new Error(`embedding dim ${item.vector.length} != index dim ${index.dim}`)
    records[item.id] = { id: item.id, hash: item.hash, vector: encodeVector(item.vector) }
  }
  return { ...index, records }
}

/** Ids ranked by cosine similarity (vectors are normalised, so a dot product). Stale records are skipped. */
export function searchIndex(index: EmbedIndexFile, query: Float32Array, limit = 10, current?: ReadonlyMap<string, string>): string[] {
  if (query.length !== index.dim) throw new Error(`query dim ${query.length} != index dim ${index.dim}`)
  const scored: { id: string; score: number }[] = []
  for (const record of Object.values(index.records)) {
    if (current && current.get(record.id) !== record.hash) continue
    const vector = decodeVector(record.vector, index.dim)
    let score = 0
    for (let i = 0; i < index.dim; i++) score += vector[i]! * query[i]!
    scored.push({ id: record.id, score })
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
  return scored.slice(0, limit).map((item) => item.id)
}

export function indexStatus(index: EmbedIndexFile, current: ReadonlyMap<string, string>): EmbedStatus {
  let stale = 0
  for (const id of current.keys()) if (index.records[id]?.hash !== current.get(id)) stale++
  return { model: index.model, dim: index.dim, indexed: Object.keys(index.records).length, stale }
}

/** Reads the index file; a missing, broken or other-model file gives an empty index for `model` and `dim`. */
export function loadEmbedIndex(path: string, model: string, dim: number): EmbedIndexFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as EmbedIndexFile
    if (parsed.v === 1 && parsed.model === model && parsed.dim === dim && parsed.records) return parsed
  } catch {
    // missing or broken: start empty
  }
  return emptyIndex(model, dim)
}

/** Writes through a temp file and a rename, so a crash never leaves a half-written index. */
export function saveEmbedIndex(path: string, index: EmbedIndexFile): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(index), "utf8")
  renameSync(tmp, path)
}
