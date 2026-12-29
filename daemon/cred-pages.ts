/**
 * Páginas de un solo uso para credenciales desde el móvil (core/cred-ui.ts, canal móvil).
 *
 * El código de dos dígitos lo genera el daemon al crear la página y sale solo en la respuesta de creación (al
 * plugin, que lo pone en el push). La persona lo escribe en la página, antes de guardar (entry) o de mostrar
 * (show). Según el tipo:
 *   - entry: campos enmascarados. «Guardar» (con el código) deja los valores en la memoria del daemon; el plugin
 *     los toma con `take` al ver `submitted`.
 *   - show: con el código correcto la página pasa a `verified`; el plugin entrega los valores con `deliver`; la
 *     página los pide una vez (`/data`) y los borra al cabo de `showSeconds` o al ocultarse.
 *
 * Reglas (docs/CRED.md, «OpenCode mobile app»):
 *   - Ruta `/c/<id>.<secreto>`: el secreto son 32 bytes aleatorios; comparación en tiempo constante. Solo en
 *     memoria: nada se guarda en disco ni en el registro. Caduca con el plazo de la página.
 *   - La primera GET liga la página a ese navegador (cookie `__Host-`, Secure, HttpOnly, SameSite=Strict). Una
 *     sola ligadura: cualquier otro navegador (GET o POST sin esa cookie) → 410 y la página pasa a `contested`.
 *     Sin reaperturas, el código no cambia nunca.
 *   - Cada POST lleva la cookie, el token CSRF y un `Origin` igual al del host.
 *   - Un código mal escrito (403, con los intentos que quedan) cuenta para la página entera; el último
 *     (PAGE_MAX_CODE_TRIES) la mata (410, `killed`). El plugin ve `killed` y cancela la petición.
 *   - Límites: las peticiones con la cookie vigente tienen cupo propio (20 por página, sin contar `status`; `status`
 *     aparte, PAGE_STATUS_PER_MINUTE por minuto y página). Las demás (sin la cookie vigente) cuentan en el listener
 *     (PAGE_LISTENER_PER_MINUTE por minuto, todas). Así un atacante con el enlace no empuja a 429 a la página viva.
 *
 * Sin dependencias del daemon: el listener y las rutas de control (daemon/main.ts) usan esta clase.
 */

import { randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { makeSay, type Locale, type Vars } from "../gui/i18n.js"
import { EN, ES } from "../core/text/cred-text.js"

const say = makeSay<keyof typeof EN>(EN, ES)
const SCRIPT_WORDS = ["pageClosed", "pageWrong", "pageNotSent", "pageWait", "pageResend", "pageSentAgain", "pageSaved", "pageShown", "pageAccepted"] as const

export const PAGE_COOKIE = "__Host-apex_cred"
export const PAGE_MAX_REQUESTS = 20
export const PAGE_LISTENER_PER_MINUTE = 30
/** Consultas `status` por minuto y página con la cookie vigente (la página sondea cada 3 s: 20 por minuto). */
export const PAGE_STATUS_PER_MINUTE = 30
/** Peticiones por minuto que no encajan con ninguna página viva (404): aparte, para que un escáner no bloquee una página. */
export const PAGE_MISSES_PER_MINUTE = 60
/** Códigos mal escritos que una página admite; el último mata la página. El plugin cuenta lo mismo (core/cred-ui.ts). */
export const PAGE_MAX_CODE_TRIES = 3
/** Reenvíos del código al móvil que una página admite, y el hueco mínimo entre dos (429 si no). */
export const PAGE_MAX_RESENDS = 3
export const PAGE_RESEND_GAP_MS = 15_000
export const PAGE_BODY_LIMIT = 16_384
const MINUTE_MS = 60_000

export type PageState = "open" | "bound" | "verified" | "submitted" | "delivered" | "done" | "contested" | "killed" | "closed"

/** Estados de los que ya no sale nada: cualquier petición recibe 410. */
const TERMINAL: readonly PageState[] = ["contested", "killed", "closed", "done"]

export interface PageField {
  key: string
  title: string
  secret: boolean
  required: boolean
  value?: string
  /** Largo mínimo de un valor no vacío (el plugin pasa la regla de cred.minLength). Se valida al guardar. */
  minLength?: number
  /** Valores permitidos (p. ej. los tipos de credencial). Un valor no vacío fuera de la lista se rechaza al guardar. */
  oneOf?: string[]
}

export interface PageSpec {
  kind: "entry" | "show"
  /** Language of the page: that of the session that asked (core/language.ts). */
  locale?: Locale
  title: string
  labels: string[]
  fields: PageField[]
  showSeconds: number
  ttlMs: number
  /** Host de la ruta del túnel que sirve esta página (`<route>.<host del túnel>`). */
  route: string
}

export interface PageItem {
  name: string
  field: string
  value: string
}

interface Page {
  readonly id: string
  readonly route: string
  readonly secret: Buffer
  /** Cookie y CSRF de la única ligadura de la página (la primera GET). */
  cookie: string
  csrf: string
  readonly kind: "entry" | "show"
  readonly locale: Locale
  readonly title: string
  /** Código de dos dígitos ("00"–"99"), fijo para la vida de la página. Solo lo reciben el plugin (en el push) y el check de la página. */
  readonly code: string
  /** Consultas `status` recientes con la cookie vigente (ventana de un minuto). */
  readonly polls: number[]
  /** Códigos mal escritos hasta ahora. Cuenta para toda la página, no por ligadura. */
  wrong: number
  /** Reenvíos del código pedidos desde la página, y cuándo fue el último (el plugin reenvía el push al verlos). */
  resends: number
  lastResendAt: number
  readonly labels: readonly string[]
  readonly fields: readonly PageField[]
  readonly showSeconds: number
  readonly expiresAt: number
  state: PageState
  requests: number
  values: Record<string, string> | null
  items: PageItem[] | null
}

/**
 * Borra lo que la página guardaba en memoria: los valores escritos, los que se iban a mostrar y el secreto de la
 * ruta. La cookie y el CSRF son texto y siguen hasta que se quita la página; no sirven de nada: una página terminal
 * se rechaza antes de comparar el secreto.
 */
function wipe(page: Page): void {
  page.values = null
  page.items = null
  page.secret.fill(0)
}

function secretEquals(expected: Buffer, given: string): boolean {
  if (given.length !== 43) return false
  const raw = Buffer.from(given, "base64url")
  return raw.length === expected.length && timingSafeEqual(raw, expected)
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8")
  const y = Buffer.from(b, "utf8")
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Código de dos dígitos ("00"–"99") del CSPRNG; nunca uno de `exclude` (los que la página ya mostró). */
function newCode(exclude: readonly string[] = []): string {
  for (;;) {
    const code = String(randomInt(100)).padStart(2, "0")
    if (!exclude.includes(code)) return code
  }
}

/** Cupo de un minuto (ventana deslizante): true si cabe la petición, y la anota. */
function takeSlot(hits: number[], limit: number, now: number): boolean {
  while (hits.length > 0 && now - (hits[0] as number) >= MINUTE_MS) hits.shift()
  if (hits.length >= limit) return false
  hits.push(now)
  return true
}

/** Ruta `/c/<id>.<secreto>` con sufijo opcional (`/status`, `/data`, `/save`). */
const PAGE_PATH = /^\/c\/([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})(?:\/(status|data|save|resend))?$/

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char)
}

/** Cabeceras de seguridad de toda respuesta de la página (la CSP la fija el nonce del script). */
export function pageHeaders(nonce?: string): Record<string, string> {
  const script = nonce ? `script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` : ""
  return {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "strict-transport-security": "max-age=31536000",
    "cross-origin-opener-policy": "same-origin",
    "content-security-policy": `default-src 'none'; ${script}connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  }
}

/** HTML de la página: el código en grande, los campos (entry) o el hueco de los valores (show), y el script. */
export function renderPage(page: Pick<Page, "kind" | "title" | "labels" | "fields" | "csrf" | "showSeconds"> & { locale?: Locale; resends?: number }, nonce: string): string {
  const e = escapeHtml
  const locale = page.locale ?? "en"
  // Our own words, without markup: not escaped.
  const t = (key: keyof typeof EN, vars?: Vars): string => say(locale, key, vars)
  const inputs = page.fields
    .map((field) => {
      const attrs = `name="${e(field.key)}" data-field="${e(field.key)}" autocomplete="off" autocapitalize="off" spellcheck="false"${field.required ? " required" : ""}`
      if (field.oneOf) {
        // Valores permitidos: un desplegable con todos; el valor por defecto va seleccionado. El servidor vuelve a validar.
        const current = field.value ?? ""
        const empty = field.required ? "" : `<option value=""${current === "" ? " selected" : ""}></option>`
        const options = field.oneOf.map((option) => `<option value="${e(option)}"${option === current ? " selected" : ""}>${e(option)}</option>`).join("")
        return `<label>${e(field.title)}<select ${attrs}>${empty}${options}</select></label>`
      }
      return field.secret
        ? `<label>${e(field.title)}<input type="password" ${attrs}></label>`
        : `<label>${e(field.title)}<input type="text" ${attrs} value="${e(field.value ?? "")}"></label>`
    })
    .join("\n")
  const codeBox = `<label>${t("pageCode")}<input type="text" id="code" inputmode="numeric" maxlength="2" autocomplete="off" required></label>`
  const left = PAGE_MAX_RESENDS - (page.resends ?? 0)
  const note = `<p>${t("pageNote")}</p>
<button type="button" id="resend"${left > 0 ? "" : " disabled"}>${t("pageResend", { left })}</button>`
  const body =
    page.kind === "entry"
      ? `<p>${t("pageEntry")}</p>
${note}
<div class="fields">${inputs}</div>
${codeBox}
<button type="button" id="save">${t("pageSave")}</button>`
      : `<p>${t("pageShow")}</p>
${note}
${codeBox}
<button type="button" id="show">${t("show")}</button>
<dl id="values"></dl>
<p class="labels">${page.labels.map((label) => e(label)).join("<br>")}</p>`
  // Inside a script: `<` as an escape, so no text can close it.
  const words = JSON.stringify(Object.fromEntries(SCRIPT_WORDS.map((key) => [key, say(locale, key)]))).replace(/</g, "\\u003c")
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="apex-csrf" content="${e(page.csrf)}">
<title>apex · ${e(page.title)}</title>
<style nonce="${nonce}">
body{font:16px/1.4 system-ui,sans-serif;margin:0;padding:1.25rem;background:#fff;color:#111}
h1{font-size:1.1rem;margin:0 0 .75rem}
label{display:block;margin:.6rem 0;font-size:.9rem}
input{display:block;width:100%;box-sizing:border-box;font:inherit;padding:.5rem;margin-top:.25rem}
button{font:inherit;padding:.6rem 1rem}
dt{font-weight:600;margin-top:.5rem}
dd code{font-size:1.1rem;word-break:break-all}
#status{color:#555;min-height:1.2em}
</style>
</head>
<body data-kind="${page.kind}" data-show-seconds="${page.showSeconds}">
<h1>${e(page.title)}</h1>
${body}
<p id="status" role="status"></p>
<script nonce="${nonce}">
(function () {
  var kind = document.body.getAttribute("data-kind");
  var seconds = Number(document.body.getAttribute("data-show-seconds")) || 60;
  var csrf = document.querySelector('meta[name="apex-csrf"]').getAttribute("content");
  var base = location.pathname;
  var status = document.getElementById("status");
  var hideTimer = null;
  var poller = null;
  // The words of this page, with {left} and {seconds} filled in here.
  var words = ${words};
  function say(text) { status.textContent = text; }
  function wipe() {
    document.querySelectorAll("input[type=password]").forEach(function (el) { el.value = ""; });
    var values = document.getElementById("values");
    if (values) values.textContent = "";
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  }
  function stopPolling() { if (poller) { clearInterval(poller); poller = null; } }
  function gone() {
    stopPolling();
    wipe();
    say(words.pageClosed);
  }
  // POST con el código (y los campos, en entry). 403: código mal escrito; 410: la página ya no vale.
  function send(payload, onOk) {
    fetch(base + "/save", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-apex-csrf": csrf },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (res.status === 403) return res.json().then(function (body) { say(words.pageWrong.replace("{left}", body.remaining)); });
      if (res.status === 422) return res.json().then(function (body) { say(body.message); });
      if (res.status === 410) return gone();
      if (res.ok) return onOk();
      say(words.pageNotSent);
    }).catch(function () { say(words.pageNotSent); });
  }
  var codeInput = document.getElementById("code");
  // Reenvío del código al móvil: POST con la cookie, el CSRF y el Origin de siempre. La respuesta no trae el código.
  var resend = document.getElementById("resend");
  resend.addEventListener("click", function () {
    fetch(base + "/resend", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "x-apex-csrf": csrf } }).then(function (res) {
      if (res.status === 429) return say(words.pageWait);
      if (res.status === 410) return gone();
      if (!res.ok) return say(words.pageNotSent);
      return res.json().then(function (body) {
        resend.textContent = words.pageResend.replace("{left}", body.left);
        resend.disabled = body.left === 0;
        say(words.pageSentAgain);
      });
    }).catch(function () { say(words.pageNotSent); });
  });
  if (kind === "entry") {
    var save = document.getElementById("save");
    save.addEventListener("click", function () {
      var fields = {};
      document.querySelectorAll("[data-field]").forEach(function (el) { fields[el.getAttribute("data-field")] = el.value; });
      send({ code: codeInput.value, fields: fields }, function () {
        // Saved: the plugin takes the values now. Stop polling so the page never reads its own success as "closed".
        stopPolling();
        wipe();
        say(words.pageSaved);
      });
    });
  } else {
    var show = document.getElementById("show");
    var fetchData = function () {
      fetch(base + "/data", { credentials: "same-origin", cache: "no-store" }).then(function (res) {
        if (!res.ok) { gone(); return; }
        return res.json().then(function (body) {
          var list = document.getElementById("values");
          list.textContent = "";
          body.items.forEach(function (item) {
            var dt = document.createElement("dt");
            dt.textContent = item.name + " · " + item.field;
            var dd = document.createElement("dd");
            var code = document.createElement("code");
            code.textContent = item.value;
            dd.appendChild(code);
            list.appendChild(dt);
            list.appendChild(dd);
          });
          say(words.pageShown.replace("{seconds}", seconds));
          hideTimer = setTimeout(wipe, seconds * 1000);
        });
      }).catch(function () { gone(); });
    };
    show.addEventListener("click", function () {
      send({ code: codeInput.value }, function () { say(words.pageAccepted); });
    });
    document.addEventListener("visibilitychange", function () { if (document.hidden) wipe(); });
  }
  // Ambas páginas sondean: una página cerrada se entera. Un 429 del sondeo se ignora: no cierra la página.
  poller = setInterval(function () {
    fetch(base + "/status", { credentials: "same-origin", cache: "no-store" }).then(function (res) {
      if (res.status === 429) return;
      if (!res.ok) { gone(); return; }
      return res.json().then(function (body) {
        if (kind === "show" && body.state === "delivered") { stopPolling(); fetchData(); }
        else if (body.state === "done" || body.state === "closed") gone();
      });
    }).catch(function () {});
  }, 3000);
})();
</script>
</body>
</html>
`
}

function send(response: ServerResponse, status: number, headers: Record<string, string>, body?: string): void {
  response.writeHead(status, headers)
  response.end(body)
}

function json(response: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  send(response, status, { ...pageHeaders(), "content-type": "application/json", ...extra }, JSON.stringify(body))
}

/** Lee el cuerpo hasta `limit` bytes. Más grande: sigue leyendo sin guardar y da null (para responder 413). */
function readBody(request: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size <= limit) chunks.push(chunk)
    })
    request.on("end", () => resolve(size > limit ? null : Buffer.concat(chunks).toString("utf8")))
    request.on("error", () => resolve(null))
  })
}

function cookieOf(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie ?? ""
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=")
    if (name === PAGE_COOKIE) return rest.join("=")
  }
  return undefined
}

export class CredPages {
  readonly #pages = new Map<string, Page>()
  readonly #hits: number[] = []
  readonly #misses: number[] = []
  readonly #now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now
  }

  count(): number {
    return this.#pages.size
  }

  /** Rutas (host) que el túnel debe publicar mientras haya páginas vivas. */
  routes(): string[] {
    return [...this.#pages.values()].map((page) => page.route)
  }

  /**
   * Crea una página. El código correcto se genera aquí: el plugin no lo recibe.
   * Devuelve el ID y la ruta (`/c/<id>.<secreto>`); el host lo pone el daemon con la ruta del túnel.
   */
  create(spec: PageSpec): { id: string; path: string; code: string } {
    const id = randomBytes(12).toString("base64url")
    const secret = randomBytes(32)
    const code = newCode()
    const page: Page = {
      id,
      route: spec.route,
      secret,
      cookie: randomBytes(32).toString("base64url"),
      csrf: randomBytes(32).toString("base64url"),
      kind: spec.kind,
      locale: spec.locale ?? "en",
      title: spec.title,
      code,
      polls: [],
      wrong: 0,
      resends: 0,
      lastResendAt: Number.NEGATIVE_INFINITY,
      labels: [...spec.labels],
      fields: spec.fields.map((field) => ({ ...field })),
      showSeconds: spec.showSeconds,
      expiresAt: this.#now() + spec.ttlMs,
      state: "open",
      requests: 0,
      values: null,
      items: null,
    }
    this.#pages.set(id, page)
    return { id, path: `/c/${id}.${secret.toString("base64url")}`, code }
  }

  /** Estado de una página, o null si no existe (cerrada, caducada o nunca creada). */
  status(id: string): PageState | null {
    const page = this.#live(id)
    return page ? page.state : null
  }

  /** Estado, si la página ya la abrió un navegador (sale de `open`) y reenvíos pedidos. Null si no existe. */
  info(id: string): { state: PageState; opened: boolean; resends: number } | null {
    const page = this.#live(id)
    return page ? { state: page.state, opened: page.state !== "open", resends: page.resends } : null
  }

  /** Entry: los valores guardados por la página (con el código correcto). Una sola vez; la página queda `done` y se borran. */
  take(id: string): Record<string, string> | null {
    const page = this.#live(id)
    if (!page || page.kind !== "entry" || page.state !== "submitted" || !page.values) return null
    const values = page.values
    wipe(page)
    page.state = "done"
    return values
  }

  /** Show: entrega los valores a la página tras un código correcto. Ella los pide una vez. */
  deliver(id: string, items: PageItem[]): boolean {
    const page = this.#live(id)
    if (!page || page.kind !== "show" || page.state !== "verified") return false
    page.items = items.map((item) => ({ ...item }))
    page.state = "delivered"
    return true
  }

  /** Cierra la página y borra lo que tenía. Devuelve true si existía. */
  close(id: string): boolean {
    const page = this.#pages.get(id)
    if (!page) return false
    this.#pages.delete(id)
    wipe(page)
    page.state = "closed"
    return true
  }

  /** Quita las caducadas (páginas y lápidas). Devuelve cuántas páginas quitó (el daemon actualiza las rutas si hubo alguna). */
  sweep(): number {
    const now = this.#now()
    let removed = 0
    for (const page of [...this.#pages.values()]) {
      if (page.expiresAt > now) continue
      this.close(page.id)
      removed++
    }
    return removed
  }

  closeAll(): void {
    for (const id of [...this.#pages.keys()]) this.close(id)
  }

  #live(id: string): Page | undefined {
    const page = this.#pages.get(id)
    if (!page) return undefined
    if (page.expiresAt <= this.#now()) {
      this.close(id)
      return undefined
    }
    return page
  }

  #kill(page: Page, state: "killed" | "contested"): void {
    wipe(page)
    page.state = state
  }

  /** Listener de páginas: HTTP sin dependencias. Toda respuesta trae las cabeceras de seguridad. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const now = this.#now()
    // Cupos: las peticiones sin la cookie vigente a una página viva (listener, 30); las que no encajan (60, todas 404).
    const miss = (): void => (takeSlot(this.#misses, PAGE_MISSES_PER_MINUTE, now) ? json(response, 404, { error: "not found" }) : json(response, 429, { error: "too many requests" }))

    const url = new URL(request.url ?? "/", "https://page.invalid")
    const method = request.method ?? "GET"
    const match = PAGE_PATH.exec(url.pathname)
    if (!match) return miss()
    const [, id = "", given = "", sub = ""] = match
    const page = this.#live(id)
    const host = (request.headers.host ?? "").split(":")[0] ?? ""
    // Mismo 404 para todo lo que no encaja: ni ID, ni secreto, ni ruta de host. Una página terminal se rechaza
    // antes de comparar el secreto (su copia ya está en ceros).
    if (!page || TERMINAL.includes(page.state) || host.split(".")[0] !== page.route || !secretEquals(page.secret, given)) return miss()

    // Una precarga del navegador no liga la página: solo la persona que la abre de verdad.
    const purpose = `${request.headers["sec-purpose"] ?? ""} ${request.headers.purpose ?? ""}`.toLowerCase()
    if (purpose.includes("prefetch") || purpose.includes("prerender")) return json(response, 404, { error: "not found" })

    // Con la cookie vigente, la petición es de la propia página: su cupo (status aparte) y no el del listener.
    // Sin ella (nuevas aperturas, cookies ajenas, enlace reenviado): cuenta en el listener, y no gasta el cupo de la página.
    const cookie = cookieOf(request)
    const bound = cookie !== undefined && sameText(cookie, page.cookie)
    if (bound && sub === "status") {
      if (!takeSlot(page.polls, PAGE_STATUS_PER_MINUTE, now)) return json(response, 429, { error: "too many requests" })
    } else if (bound) {
      page.requests++
      if (page.requests > PAGE_MAX_REQUESTS) return json(response, 429, { error: "too many requests" })
    } else if (!takeSlot(this.#hits, PAGE_LISTENER_PER_MINUTE, now)) {
      return json(response, 429, { error: "too many requests" })
    }

    // Una sola ligadura: la primera GET. Cualquier otro navegador (sin la cookie) corta la página.
    if (sub === "" && method === "GET") {
      if (page.state === "open") {
        page.state = "bound"
        return this.#serve(page, response, true)
      }
      if (bound) return this.#serve(page, response, false)
      return this.#contest(page, response)
    }

    // Todo lo demás exige la cookie de la única ligadura. Antes de la primera GET, nada sale.
    if (page.state === "open") return json(response, 404, { error: "not found" })
    if (!bound) return this.#contest(page, response)

    if (sub === "status" && method === "GET") return json(response, 200, { state: page.state })

    if (sub === "data" && method === "GET") {
      if (page.kind !== "show" || page.state !== "delivered" || !page.items) return json(response, 410, { error: "gone" })
      const items = page.items
      page.items = null
      page.state = "done"
      return json(response, 200, { items }, { "clear-site-data": '"cache", "storage"' })
    }

    if (sub === "save" && method === "POST") {
      const origin = request.headers.origin
      if (origin !== `https://${request.headers.host ?? ""}`) return json(response, 403, { error: "origin" })
      if (!sameText(String(request.headers["x-apex-csrf"] ?? ""), page.csrf)) return json(response, 403, { error: "csrf" })
      if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) return json(response, 415, { error: "json only" })
      // Solo se acepta mientras la página espera el código: antes de guardar, o de entregar un show.
      if (page.state !== "bound") return json(response, 410, { error: "gone" })
      const raw = await readBody(request, PAGE_BODY_LIMIT)
      if (raw === null) return json(response, 413, { error: "too large" })
      // Durante la lectura del cuerpo la página pudo cerrarse o contestarse. Se comprueba otra vez, sin await hasta guardar.
      if (page.state !== "bound") return json(response, 410, { error: "gone" })
      if (cookie === undefined || !sameText(cookie, page.cookie)) return this.#contest(page, response)
      const parsed = parseSave(raw, page.kind === "entry" ? page.fields : [])
      if (!parsed) return json(response, 400, { error: "invalid" })
      // El código va primero. Un fallo cuenta para la página entera; el último (PAGE_MAX_CODE_TRIES) la mata.
      if (!sameText(parsed.code, page.code)) {
        page.wrong++
        if (page.wrong >= PAGE_MAX_CODE_TRIES) {
          this.#kill(page, "killed")
          return json(response, 410, { error: "gone" })
        }
        return json(response, 403, { error: "code", remaining: PAGE_MAX_CODE_TRIES - page.wrong })
      }
      if (page.kind === "show") {
        page.state = "verified"
        return json(response, 200, { ok: true })
      }
      // Regla de campo: se responde sin guardar ni cambiar el estado; la página sigue ligada y la persona corrige.
      const rule = checkFields(parsed.fields, page.fields, page.locale)
      if (rule) return json(response, 422, { error: "invalid", ...rule })
      page.values = parsed.fields
      page.state = "submitted"
      return json(response, 200, { ok: true })
    }

    // Reenvío del código al móvil (la página sigue esperando el código). Sin el código en la respuesta.
    if (sub === "resend" && method === "POST") {
      const origin = request.headers.origin
      if (origin !== `https://${request.headers.host ?? ""}`) return json(response, 403, { error: "origin" })
      if (!sameText(String(request.headers["x-apex-csrf"] ?? ""), page.csrf)) return json(response, 403, { error: "csrf" })
      if (page.state !== "bound") return json(response, 410, { error: "gone" })
      if (page.resends >= PAGE_MAX_RESENDS || now - page.lastResendAt < PAGE_RESEND_GAP_MS) return json(response, 429, { error: "resend limit" })
      page.resends++
      page.lastResendAt = now
      return json(response, 200, { ok: true, left: PAGE_MAX_RESENDS - page.resends })
    }

    return json(response, 405, { error: "method not allowed" })
  }

  /** La página HTML; con `withCookie`, también la cookie de la ligadura vigente. */
  #serve(page: Page, response: ServerResponse, withCookie: boolean): void {
    const nonce = randomBytes(16).toString("base64")
    const cookie: Record<string, string> = withCookie ? { "set-cookie": `${PAGE_COOKIE}=${page.cookie}; Path=/; Secure; HttpOnly; SameSite=Strict` } : {}
    send(response, 200, { ...pageHeaders(nonce), "content-type": "text/html; charset=utf-8", ...cookie }, renderPage(page, nonce))
  }

  /** Otro navegador (o ninguno con cookie) tras guardar, o sin más aperturas: la página se corta. La petición se cancela en el plugin. */
  #contest(page: Page, response: ServerResponse): void {
    this.#kill(page, "contested")
    json(response, 410, { error: "gone" })
  }
}

/** Valida el cuerpo de `POST /v1/credpages` (sin ruta: la pone el daemon). Null si no encaja. */
export function parsePageSpec(body: Record<string, unknown>): Omit<PageSpec, "route"> | null {
  const text = (value: unknown, max: number): string | null => (typeof value === "string" && value.length > 0 && value.length <= max ? value : null)
  const kind = body.kind === "entry" || body.kind === "show" ? body.kind : null
  const title = text(body.title, 200)
  const labels = Array.isArray(body.labels) ? body.labels.map((label) => text(label, 200)) : []
  const fields = Array.isArray(body.fields) ? body.fields : []
  const showSeconds = Number(body.showSeconds ?? 60)
  const ttlMs = Number(body.ttlMs)
  if (!kind || !title) return null
  if (labels.some((label) => label === null) || labels.length > 20 || fields.length > 16) return null
  if (!Number.isInteger(showSeconds) || showSeconds < 5 || showSeconds > 600) return null
  if (!Number.isFinite(ttlMs) || ttlMs < 1_000 || ttlMs > 3_600_000) return null
  const parsed: PageField[] = []
  for (const raw of fields) {
    const field = raw as Record<string, unknown>
    const key = text(field.key, 64)
    const fieldTitle = text(field.title, 200)
    if (!key || !fieldTitle || typeof field.secret !== "boolean" || typeof field.required !== "boolean") return null
    if (field.value !== undefined && (field.secret || typeof field.value !== "string" || field.value.length > 512)) return null
    if (field.minLength !== undefined && (!Number.isInteger(field.minLength) || (field.minLength as number) < 1 || (field.minLength as number) > 512)) return null
    if (field.oneOf !== undefined && !Array.isArray(field.oneOf)) return null
    const oneOf = field.oneOf as unknown[] | undefined
    if (oneOf && (oneOf.length < 1 || oneOf.length > 32 || oneOf.some((item) => typeof item !== "string" || item.length < 1 || item.length > 64))) return null
    parsed.push({
      key,
      title: fieldTitle,
      secret: field.secret,
      required: field.required,
      ...(typeof field.value === "string" ? { value: field.value } : {}),
      ...(typeof field.minLength === "number" ? { minLength: field.minLength } : {}),
      ...(oneOf ? { oneOf: oneOf as string[] } : {}),
    })
  }
  return {
    kind,
    locale: body.locale === "es" ? "es" : "en",
    title,
    labels: labels as string[],
    fields: parsed,
    showSeconds,
    ttlMs,
  }
}

/** Lo que las rutas de control necesitan del daemon (el túnel y la tabla de rutas); se inyecta para poder probarlas. */
export interface CredPagesEnv {
  /** Hostname del túnel del dispositivo, o null si no hay. */
  hostname(): Promise<string | null>
  /** Una ruta aleatoria libre del túnel. */
  pickRoute(): string
  /** Aplica la tabla de rutas al túnel (alta o baja de la ruta de una página). */
  sync(): Promise<void>
  /** ¿El túnel está conectado ahora? */
  connected(): boolean
}

export interface CredPagesReply {
  status: number
  body: unknown
}

/**
 * Rutas `/v1/credpages` del control del daemon (el token ya se comprobó). El código correcto no sale nunca:
 * el código no sale nunca salvo en la creación. Los valores salen solo en `take` (entry) y entran en `deliver`
 * (show); ninguna respuesta repite un valor. Sin hostname de túnel, `create` responde `no-tunnel` y no crea nada.
 */
export async function credPagesRoute(
  pages: CredPages,
  env: CredPagesEnv,
  method: string,
  pathname: string,
  body: Record<string, unknown>,
): Promise<CredPagesReply> {
  if (pathname === "/v1/credpages" && method === "POST") {
    const spec = parsePageSpec(body)
    if (!spec) return { status: 400, body: { error: "invalid credential page" } }
    const hostname = await env.hostname()
    if (!hostname) return { status: 200, body: { status: "no-tunnel" } }
    const route = env.pickRoute()
    const page = pages.create({ ...spec, route })
    await env.sync()
    // Sin conexión no hay HTTPS que la persona pueda abrir: la página no se deja viva.
    if (!env.connected()) {
      pages.close(page.id)
      void env.sync()
      return { status: 200, body: { status: "no-tunnel" } }
    }
    // El código sale solo aquí: el plugin lo pone en el push y la persona lo escribe en la página.
    return { status: 201, body: { status: "ok", id: page.id, url: `https://${route}.${hostname}${page.path}`, code: page.code } }
  }
  const parts = pathname.split("/")
  const id = decodeURIComponent(parts[3] ?? "")
  const action = parts[4] ?? ""
  if (method === "GET" && id && !action) {
    const info = pages.info(id)
    return { status: 200, body: info ?? { state: null, opened: false, resends: 0 } }
  }
  if (method === "POST" && id && action === "take") return { status: 200, body: { values: pages.take(id) } }
  if (method === "POST" && id && action === "deliver") {
    const items = Array.isArray(body.items) ? body.items : []
    const valid = items.every((item) => {
      const entry = item as Record<string, unknown>
      return typeof entry.name === "string" && typeof entry.field === "string" && typeof entry.value === "string"
    })
    if (!valid) return { status: 400, body: { error: "invalid items" } }
    return { status: 200, body: { ok: pages.deliver(id, items as PageItem[]) } }
  }
  if (method === "POST" && id && action === "close") {
    const closed = pages.close(id)
    // La ruta de la página sale de la tabla y el túnel se actualiza.
    void env.sync()
    return { status: 200, body: { closed } }
  }
  return { status: 404, body: { error: `no route ${method} ${pathname}` } }
}

/**
 * Valida el cuerpo de «Guardar» (entry) o «Mostrar» (show): `code` (dos dígitos, texto) y, en entry, `fields` con
 * solo campos conocidos, todos texto. Null si no encaja. El código se compara aparte (handle).
 */
export function parseSave(raw: string, fields: readonly PageField[]): { code: string; fields: Record<string, string> } | null {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  const code = (body as { code?: unknown } | null)?.code
  if (typeof code !== "string" || !/^[0-9]{2}$/.test(code)) return null
  if (fields.length === 0) return { code, fields: {} }
  const source = (body as { fields?: unknown } | null)?.fields
  if (!source || typeof source !== "object" || Array.isArray(source)) return null
  const known = new Set(fields.map((field) => field.key))
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (!known.has(key) || typeof value !== "string" || value.length > PAGE_BODY_LIMIT) return null
    values[key] = value
  }
  return { code, fields: values }
}

/**
 * Reglas de campo al guardar: obligatorio y largo mínimo (un valor vacío que no es obligatorio pasa, p. ej. un
 * secreto que se deja igual). Devuelve el primer fallo con el texto para la persona; nunca el valor.
 */
export function checkFields(values: Record<string, string>, fields: readonly PageField[], locale: Locale = "en"): { field: string; message: string } | null {
  for (const field of fields) {
    const value = values[field.key] ?? ""
    if (field.required && value.length === 0) return { field: field.key, message: `${say(locale, "required", { field: field.title })}.` }
    if (field.minLength !== undefined && value.length > 0 && value.length < field.minLength) {
      return { field: field.key, message: `${say(locale, "atLeast", { field: field.title, n: field.minLength })}.` }
    }
    if (field.oneOf !== undefined && value.length > 0 && !field.oneOf.includes(value)) {
      return { field: field.key, message: `${say(locale, "oneOf", { field: field.key, list: field.oneOf.join(", ") })}.` }
    }
  }
  return null
}
