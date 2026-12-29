// Noise_XX_25519_AESGCM_SHA256 (Noise Protocol Framework, revision 34), as the OpenCode machine link uses it.
// Only node:crypto, so the worker ships as one file with no dependencies.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  randomBytes,
} from "node:crypto"

const PROTOCOL_NAME = "Noise_XX_25519_AESGCM_SHA256"
const DHLEN = 32
const HASHLEN = 32
const TAGLEN = 16
const MAX_MESSAGE = 65_535
const MAX_NONCE = 2n ** 64n - 1n
const EMPTY = new Uint8Array(0)
const PATTERN = [["e"], ["e", "ee", "s", "es"], ["s", "se"]] as const

const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex")
const X25519_SPKI = Buffer.from("302a300506032b656e032100", "hex")

export class NoiseError extends Error {}

export interface KeyPair {
  readonly publicKey: Uint8Array
  readonly privateKey: Uint8Array
}

const x25519Private = (key: Uint8Array) =>
  createPrivateKey({ key: Buffer.concat([X25519_PKCS8, key]), format: "der", type: "pkcs8" })

export const generateKeyPair = (): KeyPair => {
  const privateKey = new Uint8Array(randomBytes(DHLEN))
  const publicKey = new Uint8Array(
    createPublicKey(x25519Private(privateKey)).export({ format: "der", type: "spki" }).subarray(X25519_SPKI.length),
  )
  return { publicKey, privateKey }
}

const dh = (pair: KeyPair, publicKey: Uint8Array) => {
  let shared: Uint8Array
  try {
    shared = new Uint8Array(
      diffieHellman({
        privateKey: x25519Private(pair.privateKey),
        publicKey: createPublicKey({ key: Buffer.concat([X25519_SPKI, publicKey]), format: "der", type: "spki" }),
      }),
    )
  } catch {
    throw new NoiseError("bad public key")
  }
  if (shared.reduce((bits, byte) => bits | byte, 0) === 0) throw new NoiseError("low-order public key")
  return shared
}

const nonceBytes = (n: bigint) => {
  const bytes = Buffer.alloc(12)
  bytes.writeBigUInt64BE(n, 4)
  return bytes
}

const encrypt = (k: Uint8Array, n: bigint, ad: Uint8Array, plaintext: Uint8Array) => {
  const cipher = createCipheriv("aes-256-gcm", k, nonceBytes(n), { authTagLength: TAGLEN })
  if (ad.length > 0) cipher.setAAD(ad)
  const body = plaintext.length > 0 ? cipher.update(plaintext) : EMPTY
  const final = cipher.final()
  return new Uint8Array(Buffer.concat([body, final, cipher.getAuthTag()]))
}

const decrypt = (k: Uint8Array, n: bigint, ad: Uint8Array, ciphertext: Uint8Array) => {
  if (ciphertext.length < TAGLEN) throw new NoiseError("short message")
  const decipher = createDecipheriv("aes-256-gcm", k, nonceBytes(n), { authTagLength: TAGLEN })
  if (ad.length > 0) decipher.setAAD(ad)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAGLEN))
  const body = ciphertext.length > TAGLEN ? decipher.update(ciphertext.subarray(0, ciphertext.length - TAGLEN)) : EMPTY
  try {
    return new Uint8Array(Buffer.concat([body, decipher.final()]))
  } catch {
    throw new NoiseError("authentication failed")
  }
}

const hmac = (key: Uint8Array, data: Uint8Array) => new Uint8Array(createHmac("sha256", key).update(data).digest())

const hkdf = (chainingKey: Uint8Array, input: Uint8Array) => {
  const temp = hmac(chainingKey, input)
  const first = hmac(temp, Uint8Array.of(1))
  return [first, hmac(temp, Buffer.concat([first, Uint8Array.of(2)]))] as const
}

/** One direction of the transport. Any failure ends it: the link is ordered, so nothing is skipped. */
export class CipherState {
  private n = 0n
  private failed = false
  constructor(private k: Uint8Array | undefined) {}

  hasKey() {
    return this.k !== undefined
  }

  encrypt(ad: Uint8Array, plaintext: Uint8Array) {
    if (this.k === undefined) return new Uint8Array(plaintext)
    if (this.failed || this.n >= MAX_NONCE) throw new NoiseError("cipher is spent")
    if (plaintext.length + TAGLEN > MAX_MESSAGE) {
      this.failed = true
      throw new NoiseError("message too long")
    }
    return encrypt(this.k, this.n++, ad, plaintext)
  }

  decrypt(ad: Uint8Array, ciphertext: Uint8Array) {
    if (this.k === undefined) return new Uint8Array(ciphertext)
    if (this.failed || this.n >= MAX_NONCE) throw new NoiseError("cipher is spent")
    try {
      if (ciphertext.length > MAX_MESSAGE) throw new NoiseError("message too long")
      return decrypt(this.k, this.n++, ad, ciphertext)
    } catch (error) {
      this.failed = true
      throw error
    }
  }

  /** Section 4.2's default REKEY: the nonce is kept. */
  rekey() {
    if (this.k !== undefined) this.k = encrypt(this.k, MAX_NONCE, EMPTY, new Uint8Array(32)).slice(0, 32)
  }
}

export interface Handshake {
  write(payload: Uint8Array): Uint8Array
  read(message: Uint8Array): Uint8Array
  readonly hash: Uint8Array
  readonly remoteStatic: Uint8Array | undefined
  /** `[send, receive]` for this side, once all three messages have crossed. */
  split(): readonly [CipherState, CipherState]
}

export const handshake = (options: {
  readonly initiator: boolean
  readonly prologue: Uint8Array
  readonly static: KeyPair
  readonly ephemeral?: KeyPair
}): Handshake => {
  const initiator = options.initiator
  const s = options.static
  const e = options.ephemeral ?? generateKeyPair()
  let h: Uint8Array = new Uint8Array(HASHLEN)
  h.set(Buffer.from(PROTOCOL_NAME))
  let ck = h
  let cipher = new CipherState(undefined)
  let re: Uint8Array | undefined
  let rs: Uint8Array | undefined
  let step = 0

  const mixHash = (data: Uint8Array) => {
    h = new Uint8Array(createHash("sha256").update(h).update(data).digest())
  }
  const mixKey = (input: Uint8Array) => {
    const [chainingKey, tempK] = hkdf(ck, input)
    ck = chainingKey
    cipher = new CipherState(tempK)
  }
  const encryptAndHash = (plaintext: Uint8Array) => {
    const ciphertext = cipher.encrypt(h, plaintext)
    mixHash(ciphertext)
    return ciphertext
  }
  const decryptAndHash = (ciphertext: Uint8Array) => {
    const plaintext = cipher.decrypt(h, ciphertext)
    mixHash(ciphertext)
    return plaintext
  }
  const mixDh = (token: "ee" | "es" | "se") => {
    const local = initiator ? token[0] : token[1]
    const remote = initiator ? token[1] : token[0]
    const remoteKey = remote === "e" ? re : rs
    if (remoteKey === undefined) throw new NoiseError("missing remote key")
    mixKey(dh(local === "e" ? e : s, remoteKey))
  }
  const turn = (writing: boolean) => step < PATTERN.length && (step % 2 === 0) === (initiator === writing)

  mixHash(options.prologue)

  return {
    write(payload) {
      if (!turn(true)) throw new NoiseError("wrong step")
      const parts: Uint8Array[] = []
      for (const token of PATTERN[step]!) {
        if (token === "e") {
          parts.push(e.publicKey)
          mixHash(e.publicKey)
        } else if (token === "s") parts.push(encryptAndHash(s.publicKey))
        else mixDh(token)
      }
      parts.push(encryptAndHash(payload))
      const message = new Uint8Array(Buffer.concat(parts))
      if (message.length > MAX_MESSAGE) throw new NoiseError("message too long")
      step++
      return message
    },
    read(message) {
      if (!turn(false)) throw new NoiseError("wrong step")
      if (message.length > MAX_MESSAGE) throw new NoiseError("message too long")
      let offset = 0
      for (const token of PATTERN[step]!) {
        if (token === "e") {
          if (message.length - offset < DHLEN) throw new NoiseError("short message")
          re = new Uint8Array(message.subarray(offset, offset + DHLEN))
          offset += DHLEN
          mixHash(re)
        } else if (token === "s") {
          const length = DHLEN + (cipher.hasKey() ? TAGLEN : 0)
          if (message.length - offset < length) throw new NoiseError("short message")
          rs = decryptAndHash(message.subarray(offset, offset + length))
          offset += length
        } else mixDh(token)
      }
      const payload = decryptAndHash(message.subarray(offset))
      step++
      return payload
    },
    get hash() {
      return new Uint8Array(h)
    },
    get remoteStatic() {
      return rs === undefined ? undefined : new Uint8Array(rs)
    },
    split() {
      if (step < PATTERN.length) throw new NoiseError("handshake is not complete")
      const [initiatorToResponder, responderToInitiator] = hkdf(ck, EMPTY)
      return initiator
        ? [new CipherState(initiatorToResponder), new CipherState(responderToInitiator)]
        : [new CipherState(responderToInitiator), new CipherState(initiatorToResponder)]
    },
  }
}
