/**
 * Callbacks of the apex daemon: a URL that keeps what arrives (after verification) until
 * the agent reads it, answers a fixed 200, and announces each stored message on the
 * directory stream that the stdio MCP child `apex` consumes (automation triggers). Events
 * carry references only; the body is read through apex_callback_read.
 *
 * Receiver: its own loopback listener (main.ts), serving only /cb/<id>. Answers:
 * 404 unknown id, 405 method not allowed (GET only for token/none), 413 body over 1 MB
 * (decided from Content-Length before reading), 401 failed verification, 503 storage
 * failed (the sender retries), otherwise 200 with an empty body (duplicates and drops too).
 *
 * Disk (0600): `<home>/callbacks/index.json` (records, secrets, per-directory sequence) and
 * `<home>/callbacks/messages/<callback>/<seq>.json` (one message, body included). Secret
 * files for the sender: `<home>/secrets/<id>.secret`, as apex_webhook does.
 */

import { createHmac, timingSafeEqual } from "node:crypto"
import { EventEmitter } from "node:events"
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { dirname, join } from "node:path"
import { randomToken } from "./shared.js"
import { TOLERANCE_SECONDS } from "./webhooks.js"

export const CALLBACK_METHODS = ["GET", "POST"] as const
export const CALLBACK_VERIFY = ["token", "hmac", "github", "stripe", "slack", "none"] as const
export type CallbackVerify = (typeof CALLBACK_VERIFY)[number]
export type CallbackTokenIn = "header" | "query"
export type CallbackMethod = (typeof CALLBACK_METHODS)[number]

export const CALLBACK_MAX_BODY = 1024 * 1024
export const CALLBACK_MAX_PENDING = 1000
export const CALLBACK_TTL_DAYS = 7
const DAY_MS = 86_400_000
const DELIVERY_MEMORY = 1000
const STREAM_PING_MS = 20_000
const KEPT_HEADER = /^(content-type|user-agent|x-github-event|x-[a-z0-9-]+-delivery)$/
const EMPTY = Buffer.alloc(0)

export class CallbackError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** A callback as the store keeps it (secret included: the index file is 0600). */
export interface CallbackRecord {
  readonly id: string
  readonly name: string
  readonly directory: string
  readonly verify: CallbackVerify
  readonly secret: string
  readonly secretFile: string | null
  readonly header?: string
  readonly encoding?: "hex" | "base64"
  readonly tokenIn: CallbackTokenIn
  readonly public: boolean
  /** Tunnel route, only when public. */
  readonly route: string | null
  /** Days an unread message is kept. */
  readonly ttlDays: number
  readonly createdAt: number
  dropped: number
  deliveries: { id: string; at: number }[]
}

/** What the stream and the indexes keep about a message (no body). */
export interface CallbackMessageMeta {
  readonly seq: number
  readonly messageID: string
  readonly callback: string
  /** Callback name. Absent in messages stored before names were kept. */
  readonly name?: string
  readonly directory: string
  readonly method: CallbackMethod
  readonly query: Record<string, string>
  readonly headers: Record<string, string>
  readonly size: number
  readonly receivedAt: number
  readonly deliveryID?: string
}

/** What the read API returns: the message with its body. */
export interface CallbackMessage extends CallbackMessageMeta {
  readonly body: string
  readonly bodyEncoding: "utf8" | "base64"
}

/** A request as the verifier sees it. Header names are lower case. */
export interface CallbackRequest {
  readonly method: string
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly query: URLSearchParams
  readonly body: Buffer
}

export interface Verdict {
  readonly ok: boolean
  /** Internal reason; never sent to the sender. */
  readonly reason?: string
}

const PASS: Verdict = { ok: true }
const refuse = (reason: string): Verdict => ({ ok: false, reason })

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function hmacOf(secret: string, data: Buffer | string, encoding: "hex" | "base64" = "hex"): string {
  return createHmac("sha256", secret).update(data).digest(encoding)
}

function fresh(timestamp: string | undefined, nowSeconds: number): boolean {
  const t = Number(timestamp)
  return Number.isFinite(t) && Math.abs(nowSeconds - t) <= TOLERANCE_SECONDS
}

/**
 * Verifies a request against a callback. token: header X-Apex-Token or Authorization Bearer,
 * or the `token` query parameter only when tokenIn is query. Signed modes are POST only.
 */
export function verifyCallback(
  callback: Pick<CallbackRecord, "verify" | "secret" | "header" | "encoding" | "tokenIn">,
  request: CallbackRequest,
  nowSeconds = Math.floor(Date.now() / 1000),
): Verdict {
  const { headers, body } = request
  if (callback.verify === "none") return PASS
  if (callback.verify === "token") {
    const candidate: string | null | undefined =
      callback.tokenIn === "query"
        ? request.query.get("token")
        : (headers["x-apex-token"] ?? headers.authorization?.replace(/^Bearer\s+/i, ""))
    if (!candidate) return refuse("missing token")
    return safeEqual(candidate, callback.secret) ? PASS : refuse("bad token")
  }
  if (request.method !== "POST") return refuse("signed callbacks accept POST only")
  switch (callback.verify) {
    case "github": {
      const signature = headers["x-hub-signature-256"]
      if (!signature) return refuse("missing x-hub-signature-256")
      return safeEqual(signature, `sha256=${hmacOf(callback.secret, body)}`) ? PASS : refuse("bad signature")
    }
    case "stripe": {
      const header = headers["stripe-signature"]
      if (!header) return refuse("missing stripe-signature")
      const parts = header.split(",").map((part) => part.trim().split("=") as [string, string | undefined])
      const t = parts.find(([key]) => key === "t")?.[1]
      if (!fresh(t, nowSeconds)) return refuse("stale or missing timestamp")
      const expected = hmacOf(callback.secret, `${t}.${body.toString("utf8")}`)
      return parts.some(([key, value]) => key === "v1" && value !== undefined && safeEqual(value, expected))
        ? PASS
        : refuse("bad signature")
    }
    case "slack": {
      const timestamp = headers["x-slack-request-timestamp"]
      const signature = headers["x-slack-signature"]
      if (!signature) return refuse("missing x-slack-signature")
      if (!fresh(timestamp, nowSeconds)) return refuse("stale or missing timestamp")
      const expected = `v0=${hmacOf(callback.secret, `v0:${timestamp}:${body.toString("utf8")}`)}`
      return safeEqual(signature, expected) ? PASS : refuse("bad signature")
    }
    case "hmac": {
      const name = (callback.header ?? "x-signature").toLowerCase()
      const raw = headers[name]
      if (!raw) return refuse(`missing ${name}`)
      // Some senders prefix the algorithm (`sha256=...`).
      const signature = raw.replace(/^sha256=/i, "")
      return safeEqual(signature, hmacOf(callback.secret, body, callback.encoding ?? "hex")) ? PASS : refuse("bad signature")
    }
    default:
      return refuse("unknown verify mode")
  }
}

/** Headers kept for the agent: an allowlist. Auth, cookies and signatures never pass. */
export function keptHeaders(headers: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) if (value !== undefined && KEPT_HEADER.test(key)) out[key] = value
  return out
}

/** Delivery id for dedupe: X-GitHub-Delivery, any x-*-delivery, or the Stripe event id. */
function deliveryIDOf(callback: Pick<CallbackRecord, "verify">, request: CallbackRequest): string | undefined {
  if (callback.verify === "stripe") {
    try {
      const id = (JSON.parse(request.body.toString("utf8")) as { id?: unknown }).id
      return typeof id === "string" && id.startsWith("evt_") ? id : undefined
    } catch {
      return undefined
    }
  }
  for (const [key, value] of Object.entries(request.headers))
    if (value !== undefined && /^x-[a-z0-9-]+-delivery$/.test(key)) return value
  return undefined
}

function writePrivate(file: string, data: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    // Windows: POSIX modes do not apply
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return null
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function metaOf(message: CallbackMessage): CallbackMessageMeta {
  const { body: _body, bodyEncoding: _encoding, ...meta } = message
  return meta
}

/** Fields of a create request. Validated by the store: anything else is a 400. */
export interface CallbackInput {
  readonly directory: string
  readonly name?: unknown
  readonly verify?: unknown
  readonly secret?: unknown
  readonly header?: unknown
  readonly encoding?: unknown
  readonly tokenIn?: unknown
  readonly public?: unknown
  readonly ttlDays?: unknown
}

/** Persistent callbacks and their messages, per daemon home. */
export class CallbackStore {
  private readonly root: string
  private readonly secrets: string
  private readonly records = new Map<string, CallbackRecord>()
  private readonly pendingByCallback = new Map<string, CallbackMessageMeta[]>()
  private readonly byMessageID = new Map<string, CallbackMessageMeta>()
  private seqs: Record<string, number> = {}
  private readonly events = new EventEmitter()
  private streamCount = 0

  constructor(
    home: string,
    private readonly now: () => number = () => Date.now(),
    private readonly log: (message: string) => void = () => {},
  ) {
    this.root = join(home, "callbacks")
    this.secrets = join(home, "secrets")
    this.events.setMaxListeners(0)
  }

  /** Reads the disk state. Call once at daemon start. */
  load(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    const index = readJson<{ seqs?: Record<string, number>; callbacks?: CallbackRecord[] }>(join(this.root, "index.json")) ?? {}
    this.seqs = index.seqs ?? {}
    for (const record of index.callbacks ?? []) {
      this.records.set(record.id, { ...record, deliveries: record.deliveries ?? [] })
      const list: CallbackMessageMeta[] = []
      for (const file of listDir(join(this.root, "messages", record.id))) {
        if (!file.endsWith(".json")) continue
        const message = readJson<CallbackMessage>(join(this.root, "messages", record.id, file))
        if (message) list.push(metaOf(message))
      }
      list.sort((a, b) => a.seq - b.seq)
      this.pendingByCallback.set(record.id, list)
      for (const meta of list) this.byMessageID.set(meta.messageID, meta)
    }
    this.sweep(this.now())
  }

  private save(): void {
    writePrivate(join(this.root, "index.json"), JSON.stringify({ version: 1, seqs: this.seqs, callbacks: [...this.records.values()] }, null, 2))
  }

  all(): CallbackRecord[] {
    return [...this.records.values()]
  }

  count(): number {
    return this.records.size
  }

  get(id: string): CallbackRecord | undefined {
    return this.records.get(id)
  }

  /** By id or name, inside one directory (scoping). */
  find(directory: string, idOrName: string): CallbackRecord | undefined {
    for (const record of this.records.values())
      if (record.directory === directory && (record.id === idOrName || record.name === idOrName)) return record
    return undefined
  }

  list(directory: string): CallbackRecord[] {
    return this.all().filter((record) => record.directory === directory)
  }

  pendingCount(id: string): number {
    return this.pendingByCallback.get(id)?.length ?? 0
  }

  /** Creates a callback. `allocRoute` runs only for public callbacks, after validation. */
  create(input: CallbackInput, allocRoute: () => string): CallbackRecord {
    const name = input.name
    if (typeof name !== "string" || !/^[\w.-]{1,64}$/.test(name))
      throw new CallbackError(400, "name: 1-64 letters, digits, dot, dash, underscore")
    const verify = input.verify ?? "token"
    if (typeof verify !== "string" || !(CALLBACK_VERIFY as readonly string[]).includes(verify))
      throw new CallbackError(400, `verify must be one of ${CALLBACK_VERIFY.join(", ")}`)
    const tokenIn = input.tokenIn ?? "header"
    if (tokenIn !== "header" && tokenIn !== "query") throw new CallbackError(400, "tokenIn: header or query")
    if (tokenIn === "query" && verify !== "token") throw new CallbackError(400, "tokenIn query applies to verify token only")
    const isPublic = input.public === true
    if (input.public !== undefined && typeof input.public !== "boolean") throw new CallbackError(400, "public: boolean")
    if (isPublic && verify === "none") throw new CallbackError(400, "verify none refuses public:true")
    if (input.encoding !== undefined && input.encoding !== "hex" && input.encoding !== "base64")
      throw new CallbackError(400, "encoding: hex or base64")
    if (input.header !== undefined && (typeof input.header !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(input.header)))
      throw new CallbackError(400, "header: a header name, 1-64 letters, digits or dash")
    const ttlDays = input.ttlDays === undefined ? CALLBACK_TTL_DAYS : Number(input.ttlDays)
    if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 30) throw new CallbackError(400, "ttlDays: 1-30 (default 7)")
    if (input.secret !== undefined && (typeof input.secret !== "string" || input.secret.length === 0 || input.secret.length > 512))
      throw new CallbackError(400, "secret: 1-512 characters")
    if (!input.secret && (verify === "stripe" || verify === "slack"))
      throw new CallbackError(400, `${verify} signs with a secret it gives you: pass it as secret`)
    if ([...this.records.values()].some((record) => record.directory === input.directory && record.name === name))
      throw new CallbackError(409, `callback "${name}" already exists`)

    const id = `cb_${randomToken(8)}`
    const secret = verify === "none" ? "" : typeof input.secret === "string" ? input.secret : randomToken(32)
    const secretFile = verify === "none" ? null : join(this.secrets, `${id}.secret`)
    if (secretFile) writePrivate(secretFile, secret)
    const route = isPublic ? allocRoute() : null
    const record: CallbackRecord = {
      id,
      name,
      directory: input.directory,
      verify: verify as CallbackVerify,
      secret,
      secretFile,
      ...(verify === "hmac" ? { header: typeof input.header === "string" ? input.header.toLowerCase() : "x-signature" } : {}),
      ...(verify === "hmac" ? { encoding: (input.encoding ?? "hex") as "hex" | "base64" } : {}),
      tokenIn,
      public: isPublic,
      route,
      ttlDays,
      createdAt: this.now(),
      dropped: 0,
      deliveries: [],
    }
    this.records.set(id, record)
    this.pendingByCallback.set(id, [])
    this.save()
    return record
  }

  /** Removes a callback with its messages and secret file. */
  remove(record: CallbackRecord): void {
    this.records.delete(record.id)
    for (const meta of this.pendingByCallback.get(record.id) ?? []) this.byMessageID.delete(meta.messageID)
    this.pendingByCallback.delete(record.id)
    rmSync(join(this.root, "messages", record.id), { recursive: true, force: true })
    if (record.secretFile) {
      try {
        unlinkSync(record.secretFile)
      } catch {
        // already gone
      }
    }
    this.save()
  }

  /**
   * Stores one verified request: dedupe by delivery id, then the per-callback cap (over the
   * cap: count `dropped`, store nothing). Synchronous, so the sequence has no gaps from races.
   */
  accept(callback: CallbackRecord, request: CallbackRequest): "stored" | "duplicate" | "dropped" {
    const deliveryID = deliveryIDOf(callback, request)
    if (deliveryID && callback.deliveries.some((delivery) => delivery.id === deliveryID)) return "duplicate"
    const list = this.pendingByCallback.get(callback.id) ?? []
    if (list.length >= CALLBACK_MAX_PENDING) {
      callback.dropped++
      this.save()
      return "dropped"
    }
    const seq = (this.seqs[callback.directory] ?? 0) + 1
    const now = this.now()
    const text = request.body.toString("utf8")
    const utf8 = Buffer.from(text, "utf8").equals(request.body)
    // The token leaves the stored query: it was the credential, not data.
    const query = new URLSearchParams(request.query)
    if (callback.verify === "token" && callback.tokenIn === "query") query.delete("token")
    const message: CallbackMessage = {
      seq,
      messageID: `msg_${randomToken(8)}`,
      callback: callback.id,
      name: callback.name,
      directory: callback.directory,
      method: request.method as CallbackMethod,
      query: Object.fromEntries(query),
      headers: keptHeaders(request.headers),
      size: request.body.length,
      receivedAt: now,
      ...(deliveryID ? { deliveryID } : {}),
      body: utf8 ? text : request.body.toString("base64"),
      bodyEncoding: utf8 ? "utf8" : "base64",
    }
    writePrivate(join(this.root, "messages", callback.id, `${seq}.json`), JSON.stringify(message))
    this.seqs[callback.directory] = seq
    const meta = metaOf(message)
    list.push(meta)
    this.pendingByCallback.set(callback.id, list)
    this.byMessageID.set(meta.messageID, meta)
    if (deliveryID) {
      callback.deliveries.push({ id: deliveryID, at: now })
      callback.deliveries.splice(0, Math.max(0, callback.deliveries.length - DELIVERY_MEMORY))
    }
    this.save()
    this.events.emit(`dir:${callback.directory}`, meta)
    return "stored"
  }

  /** Unread messages of a directory, oldest first. Optional filter by callback (id or name). */
  messages(directory: string, options: { callback?: string; messageID?: string; limit: number }): CallbackMessage[] {
    let only: string | null = null
    if (options.callback) {
      const record = this.find(directory, options.callback)
      if (!record) throw new CallbackError(404, "callback not found in this directory")
      only = record.id
    }
    const found: CallbackMessageMeta[] = []
    for (const record of this.records.values()) {
      if (record.directory !== directory || (only !== null && record.id !== only)) continue
      for (const meta of this.pendingByCallback.get(record.id) ?? [])
        if (!options.messageID || meta.messageID === options.messageID) found.push(meta)
    }
    found.sort((a, b) => a.seq - b.seq)
    return found.slice(0, options.limit).flatMap((meta) => {
      const message = readJson<CallbackMessage>(join(this.root, "messages", meta.callback, `${meta.seq}.json`))
      return message ? [message] : []
    })
  }

  /** Acks by message id, inside one directory. Returns how many were removed. */
  ack(directory: string, messageIDs: readonly string[]): number {
    let acked = 0
    for (const messageID of messageIDs) {
      const meta = this.byMessageID.get(messageID)
      if (!meta || meta.directory !== directory) continue
      this.drop(meta)
      acked++
    }
    return acked
  }

  private drop(meta: CallbackMessageMeta): void {
    this.byMessageID.delete(meta.messageID)
    const list = this.pendingByCallback.get(meta.callback)
    if (list) this.pendingByCallback.set(meta.callback, list.filter((entry) => entry.messageID !== meta.messageID))
    try {
      unlinkSync(join(this.root, "messages", meta.callback, `${meta.seq}.json`))
    } catch {
      // already gone
    }
  }

  /** Stored messages of a directory with seq > after, oldest first (stream replay). */
  since(directory: string, after: number): CallbackMessageMeta[] {
    const found: CallbackMessageMeta[] = []
    for (const record of this.records.values())
      if (record.directory === directory) for (const meta of this.pendingByCallback.get(record.id) ?? []) if (meta.seq > after) found.push(meta)
    return found.sort((a, b) => a.seq - b.seq)
  }

  /** Durable per-directory sequence: the stream cursor. */
  seq(directory: string): number {
    return this.seqs[directory] ?? 0
  }

  subscribe(directory: string, listener: (meta: CallbackMessageMeta) => void): () => void {
    const event = `dir:${directory}`
    this.events.on(event, listener)
    this.streamCount++
    let open = true
    return () => {
      if (!open) return
      open = false
      this.events.off(event, listener)
      this.streamCount--
    }
  }

  streams(): number {
    return this.streamCount
  }

  /** Expires unread messages past their TTL and prunes old delivery ids. Returns messages removed. */
  sweep(now: number): number {
    let removed = 0
    for (const [id, list] of this.pendingByCallback) {
      const ttl = (this.records.get(id)?.ttlDays ?? CALLBACK_TTL_DAYS) * DAY_MS
      for (const meta of list) {
        if (meta.receivedAt + ttl <= now) {
          this.drop(meta)
          removed++
        }
      }
    }
    let pruned = false
    for (const record of this.records.values()) {
      const keep = record.deliveries.filter((delivery) => delivery.at + record.ttlDays * DAY_MS > now)
      if (keep.length !== record.deliveries.length) {
        record.deliveries = keep
        pruned = true
      }
    }
    if (pruned) this.save()
    if (removed > 0) this.log(`callbacks: ${removed} unread message(s) expired`)
    return removed
  }
}

/** Resumes a stream from a cursor. Absent: replay everything unread. Unknown or ahead of the store: from now, truncated. */
export function resumeFrom(store: CallbackStore, directory: string, after: string | null): { after: number; truncated: boolean } {
  if (after === null || after === "") return { after: 0, truncated: false }
  const current = store.seq(directory)
  if (!/^\d+$/.test(after) || Number(after) > current) return { after: current, truncated: true }
  return { after: Number(after), truncated: false }
}

/** What a stream event carries: references only (the body is read with the read API). */
export function announce(meta: CallbackMessageMeta) {
  return { seq: meta.seq, callback: meta.callback, name: meta.name, messageID: meta.messageID, method: meta.method, size: meta.size, receivedAt: meta.receivedAt }
}

/** Directory stream (SSE) for the stdio child. Replays after the cursor, then pushes live. */
export function openStream(
  request: IncomingMessage,
  response: ServerResponse,
  store: CallbackStore,
  directory: string,
  after: string | null,
): void {
  const cursor = resumeFrom(store, directory, after)
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" })
  const write = (event: string, data: unknown, id?: number) => {
    if (response.writableEnded) return
    response.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  write("ready", { seq: store.seq(directory), after: cursor.after, truncated: cursor.truncated })
  for (const meta of store.since(directory, cursor.after)) write("callback", announce(meta), meta.seq)
  const off = store.subscribe(directory, (meta) => write("callback", announce(meta), meta.seq))
  const ping = setInterval(() => {
    if (!response.writableEnded) response.write(": ping\n\n")
  }, STREAM_PING_MS)
  const close = () => {
    clearInterval(ping)
    off()
  }
  request.on("close", close)
  response.on("close", close)
}

function lowerHeaders(headers: IncomingMessage["headers"]): Record<string, string | undefined> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key] = value
    else if (Array.isArray(value)) out[key] = value.join(", ")
  }
  return out
}

/** Reads the body up to the cap; past it, CallbackError 413 (the caller stops reading). */
function readCapped(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        request.removeAllListeners("data")
        reject(new CallbackError(413, "body too large"))
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks)))
    request.on("error", reject)
  })
}

/** Fixed answers carry no body. 413 closes the connection and drops the rest of the upload. */
function reply(response: ServerResponse, status: number, request?: IncomingMessage): void {
  if (response.headersSent) return
  const close = status === 413
  response.writeHead(status, { "cache-control": "no-store", ...(close ? { connection: "close" } : {}) })
  if (close && request) response.once("finish", () => request.destroy())
  response.end()
}

/** The receiver: serves /cb/<id> only, on the callbacks listener. */
export async function receiveCallback(store: CallbackStore, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const match = /^\/cb\/(cb_[0-9a-f]{16})$/.exec(url.pathname)
  const callback = match ? store.get(match[1]!) : undefined
  if (!callback) return reply(response, 404)
  const method = request.method ?? ""
  if (!(CALLBACK_METHODS as readonly string[]).includes(method)) return reply(response, 405)
  if (method === "GET" && callback.verify !== "token" && callback.verify !== "none") return reply(response, 405)
  // Decided from the declared size, before any body byte is read.
  if (Number(request.headers["content-length"] ?? 0) > CALLBACK_MAX_BODY) return reply(response, 413, request)

  const headers = lowerHeaders(request.headers)
  const query = url.searchParams
  // Token and none do not need the body: refuse before reading it.
  const early = callback.verify === "token" || callback.verify === "none"
  if (early && !verifyCallback(callback, { method, headers, query, body: EMPTY }).ok) return reply(response, 401)

  let body: Buffer
  try {
    body = await readCapped(request, CALLBACK_MAX_BODY)
  } catch (error) {
    return reply(response, error instanceof CallbackError ? 413 : 400, request)
  }
  if (!early && !verifyCallback(callback, { method, headers, query, body }).ok) return reply(response, 401)
  try {
    store.accept(callback, { method, headers, query, body })
  } catch {
    // Disk failed: 503 makes the sender retry; the message is not lost silently.
    return reply(response, 503)
  }
  reply(response, 200)
}
