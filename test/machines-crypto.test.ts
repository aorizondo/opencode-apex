// The cipher, the join string and the Noise handshake of the machine worker. Unofficial: not affiliated with or
// supported by OpenCode. Tests only, run with: bun test/machines-crypto.test.ts

import { describe, expect, runAll, test } from "./machines-harness"
import { LinkError, parseJoin } from "../machines/worker/link"
import { generateKeyPair, handshake } from "../machines/worker/noise"

const text = (value: string) => new TextEncoder().encode(value)
const EMPTY = new Uint8Array(0)

describe("noise", () => {
  test("both sides reach the same keys and read each other", () => {
    const prologue = text("test")
    const initiator = handshake({ initiator: true, prologue, static: generateKeyPair() })
    const responderStatic = generateKeyPair()
    const responder = handshake({ initiator: false, prologue, static: responderStatic })
    expect(responder.read(initiator.write(EMPTY))).toEqual(EMPTY)
    expect(initiator.read(responder.write(text("two")))).toEqual(text("two"))
    expect(responder.read(initiator.write(text("three")))).toEqual(text("three"))
    expect(initiator.hash).toEqual(responder.hash)
    expect(initiator.remoteStatic).toEqual(responderStatic.publicKey)
    const [iSend, iReceive] = initiator.split()
    const [rSend, rReceive] = responder.split()
    for (const message of ["a", "b", ""]) {
      expect(rReceive.decrypt(EMPTY, iSend.encrypt(EMPTY, text(message)))).toEqual(text(message))
      expect(iReceive.decrypt(EMPTY, rSend.encrypt(EMPTY, text(message)))).toEqual(text(message))
    }
    iSend.rekey()
    rReceive.rekey()
    expect(rReceive.decrypt(EMPTY, iSend.encrypt(EMPTY, text("after rekey")))).toEqual(text("after rekey"))
  })

  test("a different prologue or a forged message fails", () => {
    const initiator = handshake({ initiator: true, prologue: text("a"), static: generateKeyPair() })
    const responder = handshake({ initiator: false, prologue: text("b"), static: generateKeyPair() })
    responder.read(initiator.write(EMPTY))
    expect(() => initiator.read(responder.write(EMPTY))).toThrow()
  })
})

describe("join string", () => {
  const encode = (value: unknown) => `ocjoin_${Buffer.from(JSON.stringify(value)).toString("base64url")}`
  const key = Buffer.alloc(32, 7).toString("base64url")
  const valid = {
    v: 1,
    home: key,
    secret: key,
    expires: 4_000_000_000_000,
    reach: [{ type: "url", url: "ws://127.0.0.1:1/api/experimental/machine/link" }, { type: "iroh" }],
  }

  test("keeps the WebSocket addresses and drops reach it cannot dial", () => {
    const parsed = parseJoin(encode(valid))
    expect(parsed.urls).toEqual(["ws://127.0.0.1:1/api/experimental/machine/link"])
    expect(parsed.home.length).toBe(32)
    expect(parsed.expires).toBe(4_000_000_000_000)
  })

  test("refuses what is not a join string", () => {
    expect(() => parseJoin("hello")).toThrow(LinkError)
    expect(() => parseJoin(encode({ ...valid, v: 2 }))).toThrow(LinkError)
    expect(() => parseJoin(encode({ ...valid, home: "short" }))).toThrow(LinkError)
    expect(() => parseJoin(encode(valid) + "=")).toThrow(LinkError)
  })
})

await runAll()
