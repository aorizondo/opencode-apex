/**
 * Apex Cred — integración KDBX (KeePass 2.x).
 *
 * Permite usar un fichero .kdbx como almacén de credenciales:
 *  - interoperable con KeePassXC / KeePass / otras apps;
 *  - todos los valores secretos se extraen para la redacción del contexto;
 *  - el agente puede referenciar credenciales por nombre sin ver el secreto.
 *
 * KDBX4 usa Argon2; configuramos kdbxweb con hash-wasm (WASM puro, sin addon nativo).
 *
 * kdbxweb is loaded from `dist/kdbxweb.cjs` (scripts/build-kdbx.mjs). That bundle carries
 * @xmldom/xmldom 0.8 (>= 0.8.15) and writes NO globals (DOMParser/XMLSerializer). The xmldom
 * version it carries is checked on load.
 */

import { argon2d, argon2id } from "hash-wasm"
import type * as kdbxweb from "kdbxweb"
import { createRequire } from "node:module"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** The kdbxweb typings plus the xmldom version the bundle carries. */
type KdbxwebModule = typeof kdbxweb & { readonly XMLDOM_VERSION: string }

/** Minimum accepted @xmldom/xmldom (the patched 0.8 line). */
export const XMLDOM_MIN_VERSION = "0.8.15"

let loaded: KdbxwebModule | null = null

/** Loads kdbxweb from the bundle and checks the xmldom version it carries. Writes no globals. */
export function loadKdbxweb(): KdbxwebModule {
  if (loaded) return loaded
  const requireHere = createRequire(import.meta.url)
  let mod: KdbxwebModule
  try {
    mod = requireHere("../dist/kdbxweb.cjs") as KdbxwebModule
  } catch (error) {
    throw new Error(`apex cred: the KDBX bundle is missing (dist/kdbxweb.cjs, run "npm run build"): ${String((error as Error)?.message ?? error)}`)
  }
  if (!atLeast(mod.XMLDOM_VERSION, XMLDOM_MIN_VERSION)) {
    throw new Error(`apex cred: bundled @xmldom/xmldom ${mod.XMLDOM_VERSION} is older than ${XMLDOM_MIN_VERSION}; rebuild the package`)
  }
  loaded = mod
  return mod
}

/** The xmldom version the loaded module carries (startup and tests). */
export function xmldomVersion(): string {
  return loadKdbxweb().XMLDOM_VERSION
}

function atLeast(version: string, minimum: string): boolean {
  const a = version.split(".").map((part) => Number.parseInt(part, 10) || 0)
  const b = minimum.split(".").map((part) => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return true
}

/** kdbxweb from the bundle, for runtime values (classes and constants). */
const lib = (): KdbxwebModule => loadKdbxweb()

export interface KdbxEntryRecord {
  /** Nombre estable en apex (título de la entrada). */
  name: string
  username: string
  password: string
  url: string
  notes: string
  /** Campos personalizados (valor en claro). */
  fields: Record<string, string>
  /** Nombres de campos personalizados protegidos/secreto. */
  protectedFields: string[]
  /** Tipo lógico opcional: ssh, http-bearer, http-basic, api-key, generic... */
  kind: string
  /** UUID de la entrada KDBX (hex), si viene del fichero. */
  uuid?: string
  /** Grupo dentro del KDBX. */
  group?: string
}

export interface KdbxStore {
  readonly path: string
  readonly entries: () => KdbxEntryRecord[]
  readonly get: (name: string) => KdbxEntryRecord | undefined
  readonly set: (entry: KdbxEntryRecord) => void
  readonly remove: (name: string) => boolean
  readonly save: () => Promise<void>
  readonly reload: () => Promise<void>
  /** Todos los valores secretos (para redacción). */
  readonly secretValues: () => string[]
  readonly close: () => void
}

let argon2Ready = false

function ensureArgon2(): void {
  if (argon2Ready) return
  lib().CryptoEngine.setArgon2Impl(
    async (password, salt, memory, iterations, length, parallelism, type, version) => {
      const hash = await (type === lib().CryptoEngine.Argon2TypeArgon2d ? argon2d : argon2id)({
        password: new Uint8Array(password),
        salt: new Uint8Array(salt),
        parallelism,
        iterations,
        memorySize: memory,
        hashLength: length,
        outputType: "binary",
        version,
      })
      return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength) as ArrayBuffer
    },
  )
  argon2Ready = true
}

function toArrayBuffer(buf: Buffer | Uint8Array): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
}

function readField(entry: kdbxweb.KdbxEntry, key: string): string {
  const v = entry.fields.get(key)
  if (v == null) return ""
  if (v instanceof lib().ProtectedValue) return v.getText()
  return String(v)
}

function isProtected(entry: kdbxweb.KdbxEntry, key: string): boolean {
  const v = entry.fields.get(key)
  return v instanceof lib().ProtectedValue
}

const STANDARD_FIELDS = new Set(["Title", "UserName", "Password", "URL", "Notes", "otp", "TOTP Seed", "TOTP Settings"])

function entryToRecord(entry: kdbxweb.KdbxEntry, group?: string): KdbxEntryRecord {
  const fields: Record<string, string> = {}
  const protectedFields: string[] = []
  for (const [k, v] of entry.fields.entries()) {
    if (STANDARD_FIELDS.has(k)) continue
    if (v instanceof lib().ProtectedValue) {
      fields[k] = v.getText()
      protectedFields.push(k)
    } else {
      fields[k] = String(v)
    }
  }
  const kind = fields["apex:kind"] ?? ""
  // No exponer apex:kind como campo custom normal si lo tratamos como metadata interna
  const cleanFields: Record<string, string> = {}
  const cleanProtected: string[] = []
  for (const [k, v] of Object.entries(fields)) {
    if (k === "apex:kind") continue
    cleanFields[k] = v
    if (protectedFields.includes(k)) cleanProtected.push(k)
  }

  return {
    name: readField(entry, "Title"),
    username: readField(entry, "UserName"),
    password: readField(entry, "Password"),
    url: readField(entry, "URL"),
    notes: readField(entry, "Notes"),
    fields: cleanFields,
    protectedFields: cleanProtected,
    kind,
    uuid: entry.uuid?.toString(),
    group,
  }
}

function applyRecordToEntry(entry: kdbxweb.KdbxEntry, record: KdbxEntryRecord): void {
  entry.fields.set("Title", record.name)
  entry.fields.set("UserName", record.username ?? "")
  entry.fields.set("Password", lib().ProtectedValue.fromString(record.password ?? ""))
  entry.fields.set("URL", record.url ?? "")
  entry.fields.set("Notes", record.notes ?? "")

  // Eliminar campos custom antiguos no estándar que ya no están
  for (const k of [...entry.fields.keys()]) {
    if (STANDARD_FIELDS.has(k)) continue
    if (k === "apex:kind") continue
    if (!(k in (record.fields ?? {}))) entry.fields.delete(k)
  }

  for (const [k, v] of Object.entries(record.fields ?? {})) {
    if (STANDARD_FIELDS.has(k) || k === "apex:kind") continue
    const protect = (record.protectedFields ?? []).includes(k)
    entry.fields.set(k, protect ? lib().ProtectedValue.fromString(v) : v)
  }

  if (record.kind) {
    entry.fields.set("apex:kind", record.kind)
  } else {
    entry.fields.delete("apex:kind")
  }

  entry.times.update()
}

function collectEntries(group: kdbxweb.KdbxGroup, path: string[] = []): KdbxEntryRecord[] {
  const currentPath = group.name ? [...path, group.name] : path
  const out: KdbxEntryRecord[] = []
  for (const entry of group.entries) {
    out.push(entryToRecord(entry, currentPath.join("/")))
  }
  for (const sub of group.groups) {
    out.push(...collectEntries(sub, currentPath))
  }
  return out
}

function findEntry(db: kdbxweb.Kdbx, name: string): { entry: kdbxweb.KdbxEntry; group: kdbxweb.KdbxGroup } | null {
  const walk = (group: kdbxweb.KdbxGroup): { entry: kdbxweb.KdbxEntry; group: kdbxweb.KdbxGroup } | null => {
    for (const entry of group.entries) {
      if (readField(entry, "Title") === name) return { entry, group }
    }
    for (const sub of group.groups) {
      const found = walk(sub)
      if (found) return found
    }
    return null
  }
  for (const g of db.groups) {
    const found = walk(g)
    if (found) return found
  }
  return null
}

export interface OpenKdbxOptions {
  path: string
  password?: string
  keyFile?: string | Uint8Array | ArrayBuffer
  createIfMissing?: boolean
  /** Nombre de DB al crear. */
  dbName?: string
  /** Grupo donde se crean entradas nuevas. */
  group?: string
}

function makeCredentials(password?: string, keyFile?: string | Uint8Array | ArrayBuffer): kdbxweb.Credentials {
  let keyFileBuf: ArrayBuffer | null = null
  if (keyFile) {
    if (typeof keyFile === "string") {
      const raw = readFileSync(keyFile)
      keyFileBuf = toArrayBuffer(raw)
    } else if (keyFile instanceof ArrayBuffer) {
      keyFileBuf = keyFile
    } else {
      keyFileBuf = toArrayBuffer(keyFile)
    }
  }
  const pw = password ? lib().ProtectedValue.fromString(password) : null
  return new (lib().Credentials)(pw, keyFileBuf)
}

export async function openKdbxStore(options: OpenKdbxOptions): Promise<KdbxStore> {
  ensureArgon2()
  const { path } = options
  const credentials = makeCredentials(options.password, options.keyFile)

  let db: kdbxweb.Kdbx
  if (existsSync(path)) {
    const raw = readFileSync(path)
    db = await lib().Kdbx.load(toArrayBuffer(raw), credentials)
  } else {
    if (!options.createIfMissing) throw new Error(`KDBX no existe: ${path}`)
    mkdirSync(dirname(path), { recursive: true })
    db = lib().Kdbx.create(credentials, options.dbName ?? "apex-creds")
    db.meta.recycleBinEnabled = false
    const data = await db.save()
    writeAtomic(path, Buffer.from(data))
  }
  // Almacén gestionado por apex: sin papelera, los borrados son reales.
  db.meta.recycleBinEnabled = false

  const save = async (): Promise<void> => {
    const data = await db.save()
    writeAtomic(path, Buffer.from(data))
  }

  const reload = async (): Promise<void> => {
    const raw = readFileSync(path)
    db = await lib().Kdbx.load(toArrayBuffer(raw), credentials)
    db.meta.recycleBinEnabled = false
  }

  const entries = (): KdbxEntryRecord[] => {
    const recycle = db.meta.recycleBinUuid
    return db.groups
      .filter((g) => !(recycle && g.uuid.equals(recycle)))
      .flatMap((g) => collectEntries(g))
  }

  const get = (name: string): KdbxEntryRecord | undefined => entries().find((e) => e.name === name)

  const resolveGroup = (): kdbxweb.KdbxGroup => {
    const wanted = options.group?.trim()
    if (!wanted) return db.getDefaultGroup()
    const walk = (g: kdbxweb.KdbxGroup): kdbxweb.KdbxGroup | null => {
      if (g.name === wanted) return g
      for (const sub of g.groups) { const f = walk(sub); if (f) return f }
      return null
    }
    for (const g of db.groups) { const f = walk(g); if (f) return f }
    return db.createGroup(db.getDefaultGroup(), wanted)
  }

  const set = (record: KdbxEntryRecord): void => {
    const found = findEntry(db, record.name)
    if (found) {
      applyRecordToEntry(found.entry, record)
      return
    }
    const group = resolveGroup()
    const entry = db.createEntry(group)
    applyRecordToEntry(entry, record)
  }

  const remove = (name: string): boolean => {
    const found = findEntry(db, name)
    if (!found) return false
    db.remove(found.entry)
    return true
  }

  const secretValues = (): string[] => {
    const vals: string[] = []
    const walk = (group: kdbxweb.KdbxGroup): void => {
      for (const entry of group.entries) {
        for (const [k, v] of entry.fields.entries()) {
          if (!(v instanceof lib().ProtectedValue)) continue
          // Username/URL/Notes no son secretos aunque estén protegidos en algún caso raro
          if (k === "Title") continue
          const text = v.getText()
          if (text) vals.push(text)
        }
      }
      for (const sub of group.groups) walk(sub)
    }
    for (const g of db.groups) walk(g)
    return vals
  }

  const close = (): void => {
    // kdbxweb no tiene close explícito; soltar referencia
    // @ts-expect-error - permitir GC
    db = undefined
  }

  return { path, entries, get, set, remove, save, reload, secretValues, close }
}

function writeAtomic(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`
  // 0600: el fichero está cifrado, pero no hay motivo para que otros usuarios lo lean.
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, path)
}

/** Heurística simple para detectar tipo de credencial. */
export function inferKind(record: Partial<KdbxEntryRecord>): string {
  if (record.kind) return record.kind
  const url = (record.url ?? "").toLowerCase()
  if (url.startsWith("ssh://")) return "ssh"
  if (url.startsWith("postgres://") || url.startsWith("postgresql://") || url.startsWith("mysql://") || url.startsWith("mongodb://") || url.startsWith("redis://")) return "database"
  if (url.startsWith("http://") || url.startsWith("https://")) {
    if (record.fields?.["Authorization"] || record.protectedFields?.includes("token") || record.fields?.["token"]) return "http-bearer"
    return "http"
  }
  if (record.fields?.["apiKey"] || record.fields?.["apikey"] || record.protectedFields?.includes("apiKey")) return "api-key"
  return "generic"
}

/** Extrae info no secreta para mostrar al agente. */
export function publicMeta(record: KdbxEntryRecord): Record<string, unknown> {
  const kind = inferKind(record)
  const meta: Record<string, unknown> = {
    name: record.name,
    kind,
    hasPassword: !!record.password,
    hasUsername: !!record.username,
  }
  if (record.url) {
    try {
      const u = new URL(record.url)
      meta.url = `${u.protocol}//${u.host}${u.pathname}`
      if (u.username) meta.urlUsername = u.username
      if (u.port) meta.port = u.port
      meta.host = u.hostname
      meta.protocol = u.protocol.replace(/:$/, "")
    } catch {
      // URL no parseable (puede ser ssh://user@host:port sin formato estándar)
      meta.url = record.url.replace(/:\/\/([^:@/]+):([^@/]+)@/, "://$1:***@")
    }
  }
  if (record.username) meta.username = record.username
  const publicFields = Object.keys(record.fields ?? {}).filter((k) => !(record.protectedFields ?? []).includes(k))
  if (publicFields.length > 0) meta.publicFields = publicFields
  const secretFields = (record.protectedFields ?? []).filter((k) => record.fields?.[k])
  if (secretFields.length > 0) meta.secretFields = secretFields
  if (record.group) meta.group = record.group
  return meta
}

/** Parsea una URI tipo ssh://user:pass@host:port/path en record parcial. */
export function parseCredentialUri(uri: string): Partial<KdbxEntryRecord> {
  // ssh://user:pass@host:22
  const m = uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^/:?#]+)(?::(\d+))?(.*)$/)
  if (!m) return { url: uri }
  const [, scheme, user, pass, host, port, rest] = m
  const rec: Partial<KdbxEntryRecord> = {
    kind: scheme === "ssh" ? "ssh" : scheme === "https" || scheme === "http" ? "http" : scheme,
    username: user ? decodeURIComponent(user) : "",
    password: pass ? decodeURIComponent(pass) : "",
    url: port ? `${scheme}://${host}:${port}${rest ?? ""}` : `${scheme}://${host}${rest ?? ""}`,
  }
  return rec
}
