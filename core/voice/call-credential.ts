/**
 * What the Desktop app gets of the voice server's key (2.4.42). The app makes the call on the person's computer, so it needs the address
 * and a credential. By default it gets a **temporary** one: OpenAI Realtime servers (and the compatible ones) mint a short-lived client
 * secret with `POST <base>/realtime/client_secrets`, which is all the socket needs and expires by itself soon after. The real key stays on the
 * server. When the server cannot mint one, the real key goes only if the app runs on the same machine (the key is already in that
 * person's files) or the person allowed it (`voice.call.desktop.credential: "any"`); otherwise the call is refused with a clear code.
 *
 * Pure but for the injected `fetch`. Never logs, never returns a key in an error.
 */

import type { CallTarget } from "./call-config.js"

export type Credential = "temporary" | "full" | "none"

export type CredentialResult =
  | { readonly ok: true; readonly target: CallTarget; readonly kind: Credential }
  | { readonly ok: false; readonly code: string; readonly error: string }

const isLoopback = (host: string): boolean => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"

/** `ws(s)://host/v1/realtime?model=…` → `http(s)://host/v1/realtime/client_secrets`. Undefined for GPT-Live (no such route). */
export function clientSecretsUrl(target: CallTarget): string | undefined {
  if (target.protocol !== "openai-realtime") return undefined
  let url: URL
  try {
    url = new URL(target.url)
  } catch {
    return undefined
  }
  url.protocol = url.protocol === "wss:" ? "https:" : "http:"
  url.search = ""
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/client_secrets`
  return url.toString()
}

export async function mintClientSecret(target: CallTarget, fetcher: typeof fetch = fetch, timeoutMs = 6000): Promise<string | undefined> {
  const url = clientSecretsUrl(target)
  if (!url || !target.authorization) return undefined
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { Authorization: target.authorization, "content-type": "application/json" },
      body: JSON.stringify({ session: { type: "realtime", model: target.model } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return undefined
    const body = (await response.json()) as { value?: unknown; client_secret?: { value?: unknown } }
    const value = typeof body.value === "string" ? body.value : typeof body.client_secret?.value === "string" ? body.client_secret.value : undefined
    return value && value !== "" ? value : undefined
  } catch {
    return undefined
  }
}

export async function credentialFor(target: CallTarget, policy: "temporary" | "any", sameMachine: boolean, fetcher: typeof fetch = fetch): Promise<CredentialResult> {
  let host = ""
  try {
    host = new URL(target.url).hostname
  } catch {
    host = ""
  }
  // A voice server on the server's own loopback cannot be reached from another machine.
  if (!sameMachine && isLoopback(host)) return { ok: false, code: "unreachable", error: "The voice server of this server runs on its own machine (localhost): the app cannot reach it." }
  if (!target.authorization) return { ok: true, target, kind: "none" }
  const minted = await mintClientSecret(target, fetcher)
  if (minted) return { ok: true, target: { ...target, authorization: `Bearer ${minted}` }, kind: "temporary" }
  if (sameMachine || policy === "any") return { ok: true, target, kind: "full" }
  return { ok: false, code: "credential", error: "The voice server gave no temporary key, and voice.call.desktop.credential only allows those." }
}
