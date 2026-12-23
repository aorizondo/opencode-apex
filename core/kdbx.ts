/**
 * Apex Cred — integración KDBX (KeePass 2.x) del lado del servidor.
 *
 * - Una operación abre el fichero, trabaja sobre el árbol en memoria y devuelve los bytes; quien
 *   escribe es core/cred-store.ts (cerrojo, hash, fsync y renombrado). Aquí no hay E/S de escritura.
 * - kdbxweb se carga desde `dist/kdbxweb.cjs` (scripts/build-kdbx.mjs): ese bundle lleva
 *   @xmldom/xmldom 0.8 (>= 0.8.15) y NO escribe globales (DOMParser/XMLSerializer). Al cargar se
 *   comprueba la versión de xmldom que trae el bundle.
 * - Formato compatible con credential-use: título = nombre, campo `apex:kind`, campos
 *   personalizados protegidos, grupo `cred.group` (por defecto `credential-use`).
 *
 * KDBX4 usa Argon2; kdbxweb usa hash-wasm (WASM puro, sin addon nativo).
 */

import { argon2d, argon2id } from "hash-wasm"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"

/** La forma de kdbxweb con el número de versión de xmldom que trae el bundle. */
type KdbxwebModule = typeof import("kdbxweb") & { readonly XMLDOM_VERSION: string }

/** Mínimo de @xmldom/xmldom que se acepta (la línea parcheada 0.8). */
export const XMLDOM_MIN_VERSION = "0.8.15"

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
  /** Tipo lógico: ssh, http-bearer, http-basic, api-key, generic... */
  kind: string
  /** UUID de la entrada KDBX (hex). Identidad estable: sobrevive a los renombrados. */
  uuid?: string
  /** Grupo dentro del KDBX. */
  group?: string
  /** Last modification of the entry, ms since the epoch (2.4.14: the env mirror compares it with OpenCode's `time_updated`). */
  modified?: number
}

export interface KdbxStore {
  readonly path: string
  /** sha256 (hex) de los bytes del fichero al abrirlo; "" si el fichero se crea en esta operación. */
  readonly hash: string
  readonly entries: () => KdbxEntryRecord[]
  readonly get: (name: string) => KdbxEntryRecord | undefined
  readonly find: (uuid: string) => KdbxEntryRecord | undefined
  /** Crea o actualiza: por uuid si el registro lo trae, si no por nombre. */
  readonly set: (entry: KdbxEntryRecord) => void
  readonly remove: (name: string) => boolean
  /** Bytes del fichero tal como quedaría tras las modificaciones (no escribe nada). */
  readonly bytes: () => Promise<Buffer>
  /** Todos los valores secretos (para redacción). */
  readonly secretValues: () => string[]
}

let loaded: KdbxwebModule | null = null
let argon2Ready = false

/** Carga kdbxweb desde el bundle y comprueba la versión de xmldom que lleva. Sin globales. */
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
  if (!argon2Ready) {
    mod.CryptoEngine.setArgon2Impl(
      async (password, salt, memory, iterations, length, parallelism, type, version) => {
        const hash = await (type === mod.CryptoEngine.Argon2TypeArgon2d ? argon2d : argon2id)({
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
  loaded = mod
  return mod
}

/** Versión de xmldom que carga el módulo (para el arranque y los tests). */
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

function toArrayBuffer(buf: Buffer | Uint8Array): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
}

export function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

function readField(kdbxweb: KdbxwebModule, entry: { fields: Map<string, unknown> }, key: string): string {
  const v = entry.fields.get(key)
  if (v == null) return ""
  if (v instanceof kdbxweb.ProtectedValue) return v.getText()
  return String(v)
}

const STANDARD_FIELDS = new Set(["Title", "UserName", "Password", "URL", "Notes", "otp", "TOTP Seed", "TOTP Settings"])

type KdbxEntry = InstanceType<KdbxwebModule["KdbxEntry"]>
type KdbxGroup = InstanceType<KdbxwebModule["KdbxGroup"]>
type Kdbx = InstanceType<KdbxwebModule["Kdbx"]>

function entryToRecord(kdbxweb: KdbxwebModule, entry: KdbxEntry, group?: string): KdbxEntryRecord {
  const fields: Record<string, string> = {}
  const protectedFields: string[] = []
  for (const [k, v] of entry.fields.entries()) {
    if (STANDARD_FIELDS.has(k)) continue
    if (v instanceof kdbxweb.ProtectedValue) {
      fields[k] = v.getText()
      protectedFields.push(k)
    } else {
      fields[k] = String(v)
    }
  }
  const kind = fields["apex:kind"] ?? ""
  // apex:kind es metadata interna: no se expone como campo normal.
  const cleanFields: Record<string, string> = {}
  const cleanProtected: string[] = []
  for (const [k, v] of Object.entries(fields)) {
    if (k === "apex:kind") continue
    cleanFields[k] = v
    if (protectedFields.includes(k)) cleanProtected.push(k)
  }
  return {
    name: readField(kdbxweb, entry, "Title"),
    username: readField(kdbxweb, entry, "UserName"),
    password: readField(kdbxweb, entry, "Password"),
    url: readField(kdbxweb, entry, "URL"),
    notes: readField(kdbxweb, entry, "Notes"),
    fields: cleanFields,
    protectedFields: cleanProtected,
    kind,
    uuid: entry.uuid?.toString(),
    group,
    ...(entry.times?.lastModTime instanceof Date ? { modified: entry.times.lastModTime.getTime() } : {}),
  }
}

function applyRecordToEntry(kdbxweb: KdbxwebModule, entry: KdbxEntry, record: KdbxEntryRecord): void {
  entry.fields.set("Title", record.name)
  entry.fields.set("UserName", record.username ?? "")
  entry.fields.set("Password", kdbxweb.ProtectedValue.fromString(record.password ?? ""))
  entry.fields.set("URL", record.url ?? "")
  entry.fields.set("Notes", record.notes ?? "")

  // Quita los campos personalizados que ya no están (apex:kind se gestiona aparte).
  for (const k of [...entry.fields.keys()]) {
    if (STANDARD_FIELDS.has(k) || k === "apex:kind") continue
    if (!(k in (record.fields ?? {}))) entry.fields.delete(k)
  }
  for (const [k, v] of Object.entries(record.fields ?? {})) {
    if (STANDARD_FIELDS.has(k) || k === "apex:kind") continue
    const protect = (record.protectedFields ?? []).includes(k)
    entry.fields.set(k, protect ? kdbxweb.ProtectedValue.fromString(v) : v)
  }
  if (record.kind) entry.fields.set("apex:kind", record.kind)
  else entry.fields.delete("apex:kind")
  entry.times.update()
}

/** Un grupo de la papelera de reciclaje (en cualquier nivel): sus entradas no existen para apex (un borrado no devuelve nada). */
type InBin = (group: KdbxGroup) => boolean

function collectEntries(kdbxweb: KdbxwebModule, group: KdbxGroup, path: string[] = [], inBin: InBin = () => false): KdbxEntryRecord[] {
  if (inBin(group)) return []
  const currentPath = group.name ? [...path, group.name] : path
  const out: KdbxEntryRecord[] = []
  for (const entry of group.entries) out.push(entryToRecord(kdbxweb, entry, currentPath.join("/")))
  for (const sub of group.groups) out.push(...collectEntries(kdbxweb, sub, currentPath, inBin))
  return out
}

function findEntry(
  kdbxweb: KdbxwebModule,
  db: Kdbx,
  match: (entry: KdbxEntry) => boolean,
  inBin: InBin = () => false,
): { entry: KdbxEntry; group: KdbxGroup } | null {
  const walk = (group: KdbxGroup): { entry: KdbxEntry; group: KdbxGroup } | null => {
    if (inBin(group)) return null
    for (const entry of group.entries) if (match(entry)) return { entry, group }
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
  keyFile?: string
  /** Sin fichero: crea una base vacía en memoria (la escribe quien llama). */
  createIfMissing?: boolean
  dbName?: string
  /** Grupo donde se crean entradas nuevas (se crea si no existe). */
  group?: string
}

function makeCredentials(kdbxweb: KdbxwebModule, password?: string, keyFile?: string): InstanceType<KdbxwebModule["Credentials"]> {
  let keyFileBuf: ArrayBuffer | null = null
  if (keyFile) keyFileBuf = toArrayBuffer(readFileSync(keyFile))
  const pw = password ? kdbxweb.ProtectedValue.fromString(password) : null
  return new kdbxweb.Credentials(pw, keyFileBuf)
}

/** Abre (o crea en memoria) el KDBX. Cada operación lo abre de nuevo: otra app puede haberlo escrito. */
export async function openKdbxStore(options: OpenKdbxOptions): Promise<KdbxStore> {
  const kdbxweb = loadKdbxweb()
  const { path } = options
  const credentials = makeCredentials(kdbxweb, options.password, options.keyFile)

  let db: Kdbx
  let hash = ""
  if (existsSync(path)) {
    const raw = readFileSync(path)
    hash = sha256Hex(raw)
    db = await kdbxweb.Kdbx.load(toArrayBuffer(raw), credentials)
  } else {
    if (!options.createIfMissing) throw new Error(`KDBX no existe: ${path}`)
    db = kdbxweb.Kdbx.create(credentials, options.dbName ?? "credentials")
  }
  // La papelera es la del usuario: apex no cambia su ajuste. Si está activa, un borrado va a la papelera
  // (db.remove de kdbxweb) y la entrada deja de existir para apex.
  const inBin: InBin = (group) => {
    const recycle = db.meta.recycleBinUuid
    return !!recycle && group.uuid.equals(recycle)
  }

  const entries = (): KdbxEntryRecord[] => db.groups.flatMap((g) => collectEntries(kdbxweb, g, [], inBin))

  const get = (name: string): KdbxEntryRecord | undefined => entries().find((e) => e.name === name)

  const find = (uuid: string): KdbxEntryRecord | undefined => entries().find((e) => e.uuid === uuid)

  const resolveGroup = (): KdbxGroup => {
    const wanted = options.group?.trim()
    if (!wanted) return db.getDefaultGroup()
    const walk = (g: KdbxGroup): KdbxGroup | null => {
      if (g.name === wanted) return g
      for (const sub of g.groups) {
        const f = walk(sub)
        if (f) return f
      }
      return null
    }
    for (const g of db.groups) {
      const f = walk(g)
      if (f) return f
    }
    return db.createGroup(db.getDefaultGroup(), wanted)
  }

  const set = (record: KdbxEntryRecord): void => {
    const found = record.uuid
      ? findEntry(kdbxweb, db, (entry) => entry.uuid.toString() === record.uuid, inBin)
      : findEntry(kdbxweb, db, (entry) => readField(kdbxweb, entry, "Title") === record.name, inBin)
    if (found) {
      // Como KeePassXC: la versión anterior queda en el historial de la entrada.
      found.entry.pushHistory()
      applyRecordToEntry(kdbxweb, found.entry, record)
      return
    }
    const entry = db.createEntry(resolveGroup())
    applyRecordToEntry(kdbxweb, entry, record)
  }

  const remove = (name: string): boolean => {
    const found = findEntry(kdbxweb, db, (entry) => readField(kdbxweb, entry, "Title") === name, inBin)
    if (!found) return false
    // Con la papelera activa, kdbxweb la mueve allí; sin ella, la borra.
    db.remove(found.entry)
    return true
  }

  const secretValues = (): string[] => {
    const vals: string[] = []
    const walk = (group: KdbxGroup): void => {
      for (const entry of group.entries) {
        for (const [k, v] of entry.fields.entries()) {
          if (!(v instanceof kdbxweb.ProtectedValue)) continue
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

  const bytes = async (): Promise<Buffer> => Buffer.from(await db.save())

  return { path, hash, entries, get, find, set, remove, bytes, secretValues }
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

/** Metadatos no secretos: lo único que el modelo puede ver de una entrada. */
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
      // Sin query ni credenciales: ahí suelen viajar tokens.
      meta.url = `${u.protocol}//${u.host}${u.pathname}`
      meta.host = u.hostname
      meta.protocol = u.protocol.replace(/:$/, "")
      if (u.port) meta.port = u.port
    } catch {
      meta.url = record.url.replace(/:\/\/[^@/\s]*@/, "://***@").replace(/[?#].*$/, "")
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
