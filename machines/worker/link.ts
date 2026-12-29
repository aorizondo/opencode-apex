// The worker's side of the OpenCode machine link: the join string, the Noise XX handshake that proves both identities,
// and the frames that carry JSON messages afterwards. Mirrors `packages/core/src/machine/{join,link,frames}.ts` of
// OpenCode v2 (wire protocol 3).
//
//   1  worker -> home   e                                                                        32 bytes
//   2  home -> worker   e, s, { home key || sign(home key, HOME || home static || h1) }         192 bytes
//   3  worker -> home   s, { worker key || sign(worker key, MACHINE || worker static || h2)
//                              || has secret || secret }                                         193 bytes
//   then the home's first transport message: the machine's name in UTF-8.

import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify, randomBytes } from "node:crypto"
import { CipherState, generateKeyPair, handshake } from "./noise"

const text = (value: string) => new TextEncoder().encode(value)
const utf8 = new TextDecoder("utf-8", { fatal: true })

const PROLOGUE = text("opencode-link-v1")
const HOME = text("opencode-link-v1/home:")
const MACHINE = text("opencode-link-v1/machine:")
const KEY = 32
const SIGNATURE = 64
const TAG = 16
const SECOND = KEY + KEY + TAG + (KEY + SIGNATURE) + TAG
const NO_SECRET = new Uint8Array(KEY)
const REKEY_INTERVAL = 2 ** 20
const MAX_FRAME = 65_535
const PIECE = MAX_FRAME - TAG - 1
const FINAL = 0
const MORE = 1
/** The largest JSON message either side sends or accepts. */
export const MAX_MESSAGE = 160 * 1024 * 1024
const JOIN_PREFIX = "ocjoin_"
const JOIN_MAX_LENGTH = 4_096
const MACHINE_NAME = /^[a-z][a-z0-9-]{1,62}$/

const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex")
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex")

export class LinkError extends Error {}

// ---------------------------------------------------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------------------------------------------------

export interface Identity {
  readonly publicKey: Uint8Array
  readonly sign: (bytes: Uint8Array) => Uint8Array
}

export const generateSeed = () => new Uint8Array(randomBytes(KEY))

export const identityFromSeed = (seed: Uint8Array): Identity => {
  if (seed.length !== KEY) throw new LinkError(`an Ed25519 seed is ${KEY} bytes, not ${seed.length}`)
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, seed]), format: "der", type: "pkcs8" })
  return {
    publicKey: new Uint8Array(
      createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(ED25519_SPKI.length),
    ),
    sign: (bytes) => new Uint8Array(cryptoSign(null, bytes, privateKey)),
  }
}

const verify = (publicKey: Uint8Array, bytes: Uint8Array, signature: Uint8Array) => {
  if (publicKey.length !== KEY || signature.length !== SIGNATURE) return false
  try {
    return cryptoVerify(
      null,
      bytes,
      createPublicKey({ key: Buffer.concat([ED25519_SPKI, publicKey]), format: "der", type: "spki" }),
      signature,
    )
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Join string
// ---------------------------------------------------------------------------------------------------------------------

export interface JoinString {
  readonly home: Uint8Array
  readonly secret: Uint8Array
  readonly expires: number
  /** WebSocket URLs this worker can dial. `iroh` reach entries are dropped: this worker speaks WebSocket only. */
  readonly urls: ReadonlyArray<string>
}

const strictBase64Url = (value: unknown, length: number) => {
  if (typeof value !== "string") return undefined
  const bytes = Buffer.from(value, "base64url")
  return bytes.length === length && bytes.toString("base64url") === value ? new Uint8Array(bytes) : undefined
}

export const parseJoin = (input: string): JoinString => {
  const value = input.trim()
  if (value.length > JOIN_MAX_LENGTH || !value.startsWith(JOIN_PREFIX)) throw new LinkError("not a join string")
  const encoded = value.slice(JOIN_PREFIX.length)
  const bytes = Buffer.from(encoded, "base64url")
  if (bytes.toString("base64url") !== encoded) throw new LinkError("join string is not canonical base64url")
  let wire: unknown
  try {
    wire = JSON.parse(bytes.toString("utf8"))
  } catch {
    throw new LinkError("join string is not JSON")
  }
  if (typeof wire !== "object" || wire === null) throw new LinkError("join string is not an object")
  const record = wire as Record<string, unknown>
  if (record.v !== 1) throw new LinkError(`join string version ${String(record.v)} is not supported`)
  const home = strictBase64Url(record.home, KEY)
  const secret = strictBase64Url(record.secret, KEY)
  if (!home || !secret) throw new LinkError("join string keys are malformed")
  if (typeof record.expires !== "number" || !Number.isSafeInteger(record.expires))
    throw new LinkError("join string has no expiry")
  const reach = Array.isArray(record.reach) ? record.reach : []
  const urls = reach.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return []
    const item = entry as Record<string, unknown>
    if (item.type !== "url" || typeof item.url !== "string") return []
    return /^wss?:\/\//.test(item.url) ? [item.url] : []
  })
  return { home, secret, expires: record.expires, urls }
}

// ---------------------------------------------------------------------------------------------------------------------
// Carrier: one binary message at a time, in order
// ---------------------------------------------------------------------------------------------------------------------

export interface Carrier {
  send(message: Uint8Array): void
  /** The next message; rejects once the carrier has ended. */
  receive(): Promise<Uint8Array>
  /** Bytes handed to `send` and not yet on the wire. */
  buffered(): number
  close(): void
  /** Resolves when the carrier ends, for whatever reason. */
  readonly closed: Promise<void>
}

export const webSocketCarrier = (url: string, timeoutMs = 15_000): Promise<Carrier> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.binaryType = "arraybuffer"
    const inbox: Uint8Array[] = []
    const waiters: Array<{ resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void }> = []
    let ended = false
    let opened = false
    let endLink!: () => void
    const closed = new Promise<void>((done) => (endLink = done))
    const timer = setTimeout(() => {
      if (opened) return
      end()
      reject(new LinkError(`timed out connecting to ${url}`))
    }, timeoutMs)
    const end = () => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {}
      for (const waiter of waiters.splice(0)) waiter.reject(new LinkError("link closed"))
      endLink()
    }
    socket.addEventListener("open", () => {
      opened = true
      clearTimeout(timer)
      resolve({
        send: (message) => {
          if (ended) return
          try {
            socket.send(message)
          } catch {
            end()
          }
        },
        receive: () => {
          const next = inbox.shift()
          if (next) return Promise.resolve(next)
          if (ended) return Promise.reject(new LinkError("link closed"))
          return new Promise((res, rej) => waiters.push({ resolve: res, reject: rej }))
        },
        buffered: () => socket.bufferedAmount,
        close: end,
        closed,
      })
    })
    socket.addEventListener("message", (event) => {
      const data: unknown = event.data
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : undefined
      // Text frames are never part of the link.
      if (!bytes) return end()
      const waiter = waiters.shift()
      if (waiter) waiter.resolve(bytes)
      else inbox.push(bytes)
    })
    socket.addEventListener("close", end)
    socket.addEventListener("error", () => {
      end()
      if (!opened) reject(new LinkError(`could not connect to ${url}`))
    })
  })

// ---------------------------------------------------------------------------------------------------------------------
// Message session: what the dispatcher talks to, whatever carries it
// ---------------------------------------------------------------------------------------------------------------------

export interface Session {
  /** Queues one JSON message. Dropped once the session has ended. */
  send(message: unknown): void
  /** Resolves once little is waiting to be written, so a producer can pace itself. */
  drained(): Promise<void>
  /** The next message, or `undefined` once the session has ended. */
  next(): Promise<unknown | undefined>
  close(): void
  readonly closed: Promise<void>
}

const HIGH_WATER = 4 * 1024 * 1024

const rekeying = (cipher: CipherState, interval: number) => {
  let count = 0
  const tick = () => {
    if (++count % interval === 0) cipher.rekey()
  }
  return {
    encrypt: (plaintext: Uint8Array) => {
      const out = cipher.encrypt(new Uint8Array(0), plaintext)
      tick()
      return out
    },
    decrypt: (ciphertext: Uint8Array) => {
      const out = cipher.decrypt(new Uint8Array(0), ciphertext)
      tick()
      return out
    },
  }
}

export interface DialOptions {
  readonly home: Uint8Array
  readonly identity: Identity
  /** The join secret, on first contact only. */
  readonly secret?: Uint8Array
  readonly rekeyInterval?: number
}

const concat = (...parts: ReadonlyArray<Uint8Array>) => new Uint8Array(Buffer.concat(parts))

/**
 * Runs the handshake over `carrier` and returns the name the home welcomed this worker as, with a `Session` for the
 * messages that follow. Throws `LinkError` when the home is not the one the join string named, or refuses this worker.
 */
export const dial = async (carrier: Carrier, options: DialOptions): Promise<{ machine: string; session: Session }> => {
  const secret = options.secret ?? NO_SECRET
  if (secret.length !== KEY) throw new LinkError("the join secret is malformed")
  const local = generateKeyPair()
  const noise = handshake({ initiator: true, prologue: PROLOGUE, static: local })
  carrier.send(noise.write(new Uint8Array(0)))
  const h1 = noise.hash
  const second = await carrier.receive()
  if (second.length !== SECOND) throw new LinkError("the home sent a malformed handshake")
  const payload = noise.read(second)
  const remoteStatic = noise.remoteStatic
  if (!remoteStatic) throw new LinkError("the home sent no static key")
  // The home proves its key before this worker says anything about itself, so the secret reaches no other home.
  if (Buffer.compare(payload.subarray(0, KEY), options.home) !== 0)
    throw new LinkError("the server is not the home this worker was invited by")
  if (!verify(options.home, concat(HOME, remoteStatic, h1), payload.subarray(KEY)))
    throw new LinkError("the home's signature does not verify")
  const signature = options.identity.sign(concat(MACHINE, local.publicKey, noise.hash))
  const flag = Uint8Array.of(options.secret === undefined ? 0 : 1)
  carrier.send(noise.write(concat(options.identity.publicKey, signature, flag, secret)))
  const [sendState, receiveState] = noise.split()
  const interval = options.rekeyInterval ?? REKEY_INTERVAL
  const send = rekeying(sendState, interval)
  const receive = rekeying(receiveState, interval)
  let welcome: string
  try {
    welcome = utf8.decode(receive.decrypt(await carrier.receive()))
  } catch (error) {
    // A home that refuses closes the carrier without a word: a spent invite and an unknown key look the same.
    throw new LinkError(`the home refused this worker (${error instanceof Error ? error.message : String(error)})`)
  }
  if (!MACHINE_NAME.test(welcome) || welcome === "local") throw new LinkError("the home sent an invalid machine name")

  let ended = false
  const fail = () => {
    ended = true
    carrier.close()
  }
  const session: Session = {
    send: (message) => {
      if (ended) return
      const bytes = text(JSON.stringify(message))
      if (bytes.length > MAX_MESSAGE) throw new LinkError("message exceeds the link's maximum size")
      // Encrypted and handed over in one synchronous step: pieces of two messages never interleave, and nonces stay
      // in the order the carrier delivers them.
      try {
        for (let offset = 0; offset === 0 || offset < bytes.length; offset += PIECE) {
          const slice = bytes.subarray(offset, offset + PIECE)
          const frame = new Uint8Array(1 + slice.length)
          frame[0] = offset + PIECE >= bytes.length ? FINAL : MORE
          frame.set(slice, 1)
          carrier.send(send.encrypt(frame))
        }
      } catch {
        fail()
      }
    },
    drained: async () => {
      while (!ended && carrier.buffered() > HIGH_WATER) await new Promise((resolve) => setTimeout(resolve, 10))
    },
    next: async () => {
      if (ended) return undefined
      try {
        const pieces: Uint8Array[] = []
        let size = 0
        while (true) {
          const frame = receive.decrypt(await carrier.receive())
          const tag = frame[0]
          if (tag !== FINAL && (tag !== MORE || frame.length !== PIECE + 1)) throw new LinkError("bad frame")
          size += frame.length - 1
          if (size > MAX_MESSAGE) throw new LinkError("message too long")
          pieces.push(frame.subarray(1))
          if (tag === FINAL) break
        }
        return JSON.parse(utf8.decode(pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces)))
      } catch {
        fail()
        return undefined
      }
    },
    close: fail,
    closed: carrier.closed,
  }
  return { machine: welcome, session }
}

// ---------------------------------------------------------------------------------------------------------------------
// Pipe mode: 4-byte big-endian length-prefixed JSON over an already-authenticated byte stream (ssh, container exec)
// ---------------------------------------------------------------------------------------------------------------------

export const stdioSession = (
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream & { writableLength?: number },
): Session => {
  const inbox: unknown[] = []
  const waiters: Array<(message: unknown | undefined) => void> = []
  let ended = false
  let endSession!: () => void
  const closed = new Promise<void>((done) => (endSession = done))
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  const end = () => {
    if (ended) return
    ended = true
    for (const waiter of waiters.splice(0)) waiter(undefined)
    endSession()
  }
  input.on("data", (chunk: Buffer) => {
    if (ended) return
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0)
      if (length === 0 || length > MAX_MESSAGE) return end()
      if (pending.length < 4 + length) break
      let message: unknown
      try {
        message = JSON.parse(utf8.decode(pending.subarray(4, 4 + length)))
      } catch {
        return end()
      }
      pending = pending.subarray(4 + length)
      const waiter = waiters.shift()
      if (waiter) waiter(message)
      else inbox.push(message)
    }
  })
  input.on("end", end)
  input.on("error", end)
  output.on("error", end)
  return {
    send: (message) => {
      if (ended) return
      const bytes = Buffer.from(JSON.stringify(message), "utf8")
      const header = Buffer.alloc(4)
      header.writeUInt32BE(bytes.length, 0)
      output.write(Buffer.concat([header, bytes]))
    },
    drained: async () => {
      while (!ended && (output.writableLength ?? 0) > HIGH_WATER) await new Promise((resolve) => setTimeout(resolve, 10))
    },
    next: () => {
      if (inbox.length > 0) return Promise.resolve(inbox.shift())
      if (ended) return Promise.resolve(undefined)
      return new Promise((resolve) => waiters.push(resolve))
    },
    close: end,
    closed,
  }
}
