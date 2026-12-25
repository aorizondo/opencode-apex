/**
 * Piezas de las demostraciones del tour (docs/design/TOUR.md, «Herramientas»).
 *
 *   - Secreto falso: `create` escribe un token con el formato que redact reconoce
 *     (`sk-proj-…`) en el temporal de OpenCode y devuelve su hash; el modelo solo ve
 *     `[SECRET:…]` al leer el fichero y `hash` recibe el marcador, que redact restaura
 *     para la herramienta: el hash coincide y el modelo nunca vio el valor.
 *   - Probe: `apex_tour_probe` no hace nada; su permiso pasa a `ask` para que el
 *     advisor lo resuelva en la demostración del paso 3.
 *
 * Nada aquí toca datos reales: solo ficheros bajo `<tmpdir>/opencode/apex-tour/`.
 */

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"

export const PROBE_ACTION = "apex_tour_probe"

/** Antigüedad a partir de la cual un secreto falso de una demo anterior se borra. */
export const DEMO_MAX_AGE_MS = 60 * 60 * 1000

export function tourDemoDir(base: string = join(tmpdir(), "opencode", "apex-tour")): string {
  // En algunas máquinas `<tmpdir>/opencode` es de root (visto en el 4096): si no se
  // puede escribir ahí, la demo cae a un directorio hermano que sí sea del proceso.
  try {
    mkdirSync(base, { recursive: true })
    return base
  } catch {
    return join(tmpdir(), "apex-tour")
  }
}

export function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/** Token falso con el formato de `openai-project-key` (core/patterns.ts): redact lo oculta. */
export function fakeToken(): string {
  return `sk-proj-apextour${randomBytes(24).toString("hex")}`
}

/** Borra los ficheros de demos anteriores (más viejos que `maxAgeMs`). Devuelve cuántos. */
export function cleanupDemoDir(dir: string, now: number = Date.now(), maxAgeMs: number = DEMO_MAX_AGE_MS): number {
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    try {
      if (now - statSync(file).mtimeMs > maxAgeMs) {
        rmSync(file, { force: true })
        removed++
      }
    } catch {
      // desapareció entre medias: nada que hacer
    }
  }
  return removed
}

/** Crea el secreto falso y devuelve su ruta y el hash del valor (nunca el valor). */
export function createFakeSecret(
  dir: string,
  now: number = Date.now(),
): { path: string; hash: string } {
  mkdirSync(dir, { recursive: true })
  cleanupDemoDir(dir, now)
  const token = fakeToken()
  const path = join(dir, `secret-${now}-${randomBytes(4).toString("hex")}.env`)
  writeFileSync(
    path,
    `# FAKE secret for the apex demo (/apex-tour, step 2). Removed when done.\n` +
      `APEX_TOUR_FAKE_TOKEN=${token}\n`,
    { mode: 0o600 },
  )
  return { path, hash: hashValue(token) }
}

/** Borra un secreto falso, solo si está dentro del directorio de la demo. */
export function removeFakeSecret(dir: string, path: string): boolean {
  const root = resolve(dir)
  const target = resolve(path)
  if (!target.startsWith(root + sep)) return false
  if (!existsSync(target)) return false
  rmSync(target, { force: true })
  return true
}

// --- Webhook de demostración ------------------------------------------------
// Firma y envía una petición de prueba a un webhook que la persona ya autorizó (la
// creó `apex_webhook` con TTL). Lee el secreto del fichero y NUNCA lo devuelve: la
// respuesta trae solo el estado HTTP. Cuerpo fijo, sin contenido externo.

/**
 * Cuerpo de la demo de webhook. Lleva marca de tiempo y un nonce propios de cada envío (oracle, 10):
 * un cuerpo fijo firmado una vez se podía reenviar tal cual, como si fuera nuevo.
 */
export function webhookDemoBody(now: number = Date.now(), nonce: string = randomUUID()): string {
  return JSON.stringify({
    type: "apex.tour.demo",
    text: "apex tour demo: this message arrived signed by a verified webhook.",
    ts: now,
    nonce,
  })
}

/** Solo secretos de apex: `<home>/secrets/cb_<id>.secret` (apex_callback_create) o el antiguo `hook_<id>.secret`. */
export function isHookSecretFile(path: string): boolean {
  return /[\\/]secrets[\\/](?:cb|hook)_[\w-]+\.secret$/.test(path)
}

/** https, o http solo a loopback (para probar en local). */
export function isDemoUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol === "https:") return true
  return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
}

export function signBody(secret: string, body: string, encoding: "hex" | "base64" = "hex"): string {
  return createHmac("sha256", secret).update(body).digest(encoding)
}

export async function sendWebhookDemo(
  input: { url: string; secretFile: string; header?: string; encoding?: "hex" | "base64" },
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; reason?: string }> {
  if (!isDemoUrl(input.url)) return { ok: false, reason: "url must be https (or loopback http)" }
  if (!isHookSecretFile(input.secretFile)) {
    return { ok: false, reason: "secretFile must be an apex callback secret (…/secrets/cb_<id>.secret)" }
  }
  if (!existsSync(input.secretFile)) return { ok: false, reason: "secretFile not found" }
  const header = (input.header ?? "x-signature").toLowerCase()
  if (!/^[a-z0-9-]{1,64}$/.test(header)) return { ok: false, reason: "header: letters, digits and dashes" }
  const secret = readFileSync(input.secretFile, "utf8")
  const body = webhookDemoBody()
  const signature = signBody(secret, body, input.encoding ?? "hex")
  const response = await fetchImpl(input.url, {
    method: "POST",
    headers: { "content-type": "application/json", [header]: signature },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  })
  return { ok: response.ok, status: response.status }
}

/** `ask` para la demo del advisor: solo si el permiso estaba en `allow` (un `deny` se respeta). */
export function applyProbeAsk(event: { action: string; effect: "allow" | "deny" | "ask" }): boolean {
  if (event.action !== PROBE_ACTION || event.effect !== "allow") return false
  event.effect = "ask"
  return true
}
