/**
 * The fingerprint of a typed text, made the same way by the window (gui/typed.ts) and by the server (core/typed-ledger.ts). It only tells two
 * texts of a few seconds apart; it is no secret and no proof. Spaces and line breaks count as one space: OpenCode trims what it sends.
 *
 * Imports nothing: Desktop loads gui/ raw, and the window has no crypto.
 */

export interface TypedPrint {
  readonly length: number
  readonly hash: string
}

export const flatText = (text: string): string => text.replace(/\s+/g, " ").trim()

/** cyrb53, by bryc (public domain): 53 bits in hexadecimal. */
export function typedPrint(text: string): TypedPrint {
  const flat = flatText(text)
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < flat.length; i++) {
    const code = flat.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return { length: flat.length, hash: (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16) }
}