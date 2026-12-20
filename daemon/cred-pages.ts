/**
 * Páginas de un solo uso para credenciales desde el móvil (core/cred-ui.ts, canal móvil).
 *
 * La página la abre la persona en el navegador del teléfono, por el túnel HTTPS. Muestra un código de dos
 * dígitos (lo genera el daemon al crear la página; el plugin nunca lo conoce). Según el tipo:
 *   - entry: campos enmascarados; «Guardar» deja los valores en la memoria del daemon. El plugin los toma
 *     con `take` solo después de que la persona escriba el código correcto en el formulario.
 *   - show: el plugin entrega los valores con `deliver` tras el código correcto; la página los pide una vez
 *     (`/data`) y los borra al cabo de `showSeconds` o al ocultarse.
 *
 * Reglas (docs/CRED.md, «OpenCode mobile app»):
 *   - Ruta `/c/<id>.<secreto>`: el secreto son 32 bytes aleatorios; comparación en tiempo constante. Solo en
 *     memoria: nada se guarda en disco ni en el registro. Caduca con el plazo de la petición.
 *   - La primera GET liga la página a ese navegador (cookie `__Host-`, Secure, HttpOnly, SameSite=Strict).
 *   - Mientras no se haya guardado nada (open, bound, o verified sin valores), una GET sin esa cookie o con otra
 *     vuelve a ligar la página: cookie y CSRF nuevos y un código nuevo, distinto de todos los ya mostrados. Tras
 *     `PAGE_MAX_REBINDS` de esas, la siguiente GET → 410 y la página pasa a `contested`.
 *   - Un POST, `status` o `data` con cookie que no es la vigente, mientras no se haya guardado nada: 409
 *     `reopened`, sin cambiar el estado ni contestar (la página vieja pide usar la última abierta).
 *   - Ya guardado o entregado: otro navegador → 410 y la página pasa a `contested`: el plugin cancela la petición.
 *   - Cada POST lleva la cookie, el token CSRF y un `Origin` igual al del host.
 *   - Un código mal escrito cuenta como intento; el último (PAGE_MAX_CODE_TRIES) mata la página. Un navegador
 *     distinto tras guardar, también.
 *   - Cada código que la página ha mostrado queda usado: una nueva ligadura nunca repite ninguno (hasta seis).
 *     Una pestaña reabierta recibe 409, vacía su código y deja de sondear `status`.
 *   - Límites: las peticiones con la cookie vigente tienen cupo propio (20 por página, sin contar `status`; `status`
 *     aparte, PAGE_STATUS_PER_MINUTE por minuto y página). Las demás (sin la cookie vigente) cuentan en el listener
 *     (PAGE_LISTENER_PER_MINUTE por minuto, todas). Así un atacante con el enlace no empuja a 429 a la página viva.
 *
 * Sin dependencias del daemon: el listener y las rutas de control (daemon/main.ts) usan esta clase.
 */

import { randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

export const PAGE_COOKIE = "__Host-apex_cred"
export const PAGE_MAX_REQUESTS = 20
/** Nuevas aperturas (GET sin la cookie vigente) que una página sin guardar admite; la siguiente contesta. */
export const PAGE_MAX_REBINDS = 5
export const PAGE_LISTENER_PER_MINUTE = 30
/** Consultas `status` por minuto y página con la cookie vigente (la página sondea cada 3 s: 20 por minuto). */
export const PAGE_STATUS_PER_MINUTE = 30
/** Peticiones por minuto que no encajan con ninguna página viva (404): aparte, para que un escáner no bloquee una página. */
export const PAGE_MISSES_PER_MINUTE = 60
/** Códigos mal escritos que una página admite; el último mata la página. El plugin cuenta lo mismo (core/cred-ui.ts). */
export const PAGE_MAX_CODE_TRIES = 3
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
  /** Cookie y CSRF de la ligadura vigente: cambian al volver a ligar una página sin guardar. */
  cookie: string
  csrf: string
  readonly kind: "entry" | "show"
  readonly title: string
  /** Código correcto de la ligadura vigente (dos dígitos, "00"–"99"). Solo lo conoce el daemon. */
  code: string
  /** Todos los códigos que la página ha mostrado, en orden. Ninguna ligadura nueva los repite. */
  readonly issued: string[]
  /** Consultas `status` recientes con la cookie vigente (ventana de un minuto). */
  readonly polls: number[]
  /** Códigos mal escritos hasta ahora. Cuenta para toda la página, no por ligadura. */
  wrong: number
  readonly labels: readonly string[]
  readonly fields: readonly PageField[]
  readonly showSeconds: number
  readonly expiresAt: number
  state: PageState
  requests: number
  rebinds: number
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
const PAGE_PATH = /^\/c\/([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})(?:\/(status|data|save))?$/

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
export function renderPage(page: Pick<Page, "kind" | "title" | "code" | "labels" | "fields" | "csrf" | "showSeconds">, nonce: string): string {
  const e = escapeHtml
  const inputs = page.fields
    .map((field) => {
      const attrs = `name="${e(field.key)}" data-field="${e(field.key)}" autocomplete="off" autocapitalize="off" spellcheck="false"${field.required ? " required" : ""}`
      return field.secret
        ? `<label>${e(field.title)}<input type="password" ${attrs}></label>`
        : `<label>${e(field.title)}<input type="text" ${attrs} value="${e(field.value ?? "")}"></label>`
    })
    .join("\n")
  const body =
    page.kind === "entry"
      ? `<p>Type this code in the OpenCode app, after you save:</p>
<div class="fields">${inputs}</div>
<button type="button" id="save">Save</button>`
      : `<p>Type this code in the OpenCode app to show the values:</p>
<dl id="values"></dl>
<p class="labels">${page.labels.map((label) => e(label)).join("<br>")}</p>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="apex-csrf" content="${e(page.csrf)}">
<title>apex · ${e(page.title)}</title>
<style nonce="${nonce}">
body{font:16px/1.4 system-ui,sans-serif;margin:0;padding:1.25rem;background:#fff;color:#111}
h1{font-size:1.1rem;margin:0 0 .75rem}
.code{font-size:2.6rem;font-weight:700;letter-spacing:.12em;margin:.5rem 0 1rem;font-variant-numeric:tabular-nums}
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
<p class="code" id="code">${e(page.code)}</p>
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
  function say(text) { status.textContent = text; }
  function wipe() {
    document.querySelectorAll("input[type=password]").forEach(function (el) { el.value = ""; });
    var values = document.getElementById("values");
    if (values) values.textContent = "";
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  }
  function hideCode() { document.getElementById("code").textContent = ""; }
  function stopPolling() { if (poller) { clearInterval(poller); poller = null; } }
  function gone() {
    stopPolling();
    wipe();
    hideCode();
    say("This page is closed. Start again in the app.");
  }
  function reopened() {
    stopPolling();
    wipe();
    hideCode();
    say("This page was opened again. Use the page you opened last.");
  }
  if (kind === "entry") {
    var save = document.getElementById("save");
    save.addEventListener("click", function () {
      var fields = {};
      document.querySelectorAll("[data-field]").forEach(function (el) { fields[el.getAttribute("data-field")] = el.value; });
      save.disabled = true;
      fetch(base + "/save", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json", "x-apex-csrf": csrf },
        body: JSON.stringify({ fields: fields })
      }).then(function (res) {
        save.disabled = false;
        if (res.ok) { wipe(); say("Saved. Now type the code shown above in the app."); return; }
        if (res.status === 422) return res.json().then(function (body) { say(body.message); });
        if (res.status === 409) reopened();
        else say("Not saved. Reload this page and try again.");
      }).catch(function () { save.disabled = false; say("Not saved. Reload this page and try again."); });
    });
  } else {
    var fetchData = function () {
      fetch(base + "/data", { credentials: "same-origin", cache: "no-store" }).then(function (res) {
        if (res.status === 409) { reopened(); return; }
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
          say("Shown for " + seconds + " seconds. It clears when you leave this page.");
          hideTimer = setTimeout(wipe, seconds * 1000);
        });
      }).catch(function () { gone(); });
    };
    document.addEventListener("visibilitychange", function () { if (document.hidden) wipe(); });
  }
  // Ambas páginas sondean: una pestaña reabierta (409) o cerrada se entera, vacía su código y deja de sondear.
  // Un 429 del sondeo se ignora: no cierra la página.
  poller = setInterval(function () {
    fetch(base + "/status", { credentials: "same-origin", cache: "no-store" }).then(function (res) {
      if (res.status === 429) return;
      if (res.status === 409) { reopened(); return; }
      if (!res.ok) { gone(); return; }
      return res.json().then(function (body) {
        if (kind === "show" && body.state === "delivered") { stopPolling(); fetchData(); }
        else if (body.state !== "bound" && body.state !== "verified" && body.state !== "submitted") gone();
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
  create(spec: PageSpec): { id: string; path: string } {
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
      title: spec.title,
      code,
      issued: [code],
      polls: [],
      wrong: 0,
      labels: [...spec.labels],
      fields: spec.fields.map((field) => ({ ...field })),
      showSeconds: spec.showSeconds,
      expiresAt: this.#now() + spec.ttlMs,
      state: "open",
      requests: 0,
      rebinds: 0,
      values: null,
      items: null,
    }
    this.#pages.set(id, page)
    return { id, path: `/c/${id}.${secret.toString("base64url")}` }
  }

  /** Estado de una página, o null si no existe (cerrada, caducada o nunca creada). */
  status(id: string): PageState | null {
    const page = this.#live(id)
    return page ? page.state : null
  }

  /**
   * El código escrito en el formulario. Un fallo cuenta como intento; el último (PAGE_MAX_CODE_TRIES) mata la
   * página. Solo tras bind: nadie escribe un código sin ver la página.
   */
  verify(id: string, code: string): boolean {
    const page = this.#live(id)
    if (!page || (page.state !== "bound" && page.state !== "submitted")) return false
    if (sameText(page.code, code)) {
      page.state = "verified"
      return true
    }
    page.wrong++
    if (page.wrong >= PAGE_MAX_CODE_TRIES) this.#kill(page, "killed")
    return false
  }

  /** Entry: los valores guardados por la página. Una sola vez; la página queda `done` y se borran. */
  take(id: string): Record<string, string> | null {
    const page = this.#live(id)
    if (!page || page.kind !== "entry" || page.state !== "verified" || !page.values) return null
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

  /** Quita las caducadas. Devuelve cuántas quitó (el daemon actualiza las rutas si hubo alguna). */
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
    const match = PAGE_PATH.exec(url.pathname)
    const method = request.method ?? "GET"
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

    if (sub === "" && method === "GET") {
      if (page.state === "open") {
        page.state = "bound"
        return this.#serve(page, response, true)
      }
      if (bound) return this.#serve(page, response, false)
      // Sin cookie vigente y nada guardado: la última apertura gana, con otro código. Pasado el cupo, contest.
      if (!this.#unsaved(page) || page.rebinds >= PAGE_MAX_REBINDS) return this.#contest(page, response)
      this.#rebind(page)
      return this.#serve(page, response, true)
    }

    // Todo lo demás exige la cookie de la ligadura vigente. Antes de la primera GET, nada sale.
    if (page.state === "open") return json(response, 404, { error: "not found" })
    if (!bound) {
      // Una pestaña reabierta antes de guardar: 409, sin contest ni cambio de estado. Ya guardado: contest.
      if (this.#unsaved(page)) return json(response, 409, { error: "reopened" })
      return this.#contest(page, response)
    }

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
      if (page.kind !== "entry" || (page.state !== "bound" && page.state !== "submitted")) return json(response, 410, { error: "gone" })
      const raw = await readBody(request, PAGE_BODY_LIMIT)
      if (raw === null) return json(response, 413, { error: "too large" })
      // Durante la lectura del cuerpo la página pudo cerrarse, contestarse, verificarse o volver a ligarse. Se
      // comprueba otra vez, sin await hasta guardar: lo de antes no se guarda.
      if (page.state !== "bound" && page.state !== "submitted") return json(response, 410, { error: "gone" })
      if (cookie === undefined || !sameText(cookie, page.cookie)) {
        if (this.#unsaved(page)) return json(response, 409, { error: "reopened" })
        return this.#contest(page, response)
      }
      const parsed = parseSave(raw, page.fields)
      if (!parsed) return json(response, 400, { error: "invalid fields" })
      // Regla de campo: se responde sin guardar ni cambiar el estado; la página sigue ligada y la persona corrige.
      const rule = checkFields(parsed, page.fields)
      if (rule) return json(response, 422, { error: "invalid", ...rule })
      page.values = parsed
      page.state = "submitted"
      return json(response, 200, { ok: true })
    }

    return json(response, 405, { error: "method not allowed" })
  }

  /** Nada guardado todavía (la página puede volver a ligarse). `verified` cuenta solo si no hay valores. */
  #unsaved(page: Page): boolean {
    return page.state === "open" || page.state === "bound" || (page.state === "verified" && page.values === null)
  }

  /** Nueva ligadura: cookie y CSRF nuevos, código distinto del anterior, y vuelve a `bound` (hay que verificar otra vez). */
  #rebind(page: Page): void {
    page.cookie = randomBytes(32).toString("base64url")
    page.csrf = randomBytes(32).toString("base64url")
    page.code = newCode(page.issued)
    page.issued.push(page.code)
    page.rebinds++
    page.state = "bound"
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
 * `verify` responde solo si el código coincide. Los valores salen solo en `take` (entry) y entran en `deliver`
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
    return { status: 201, body: { status: "ok", id: page.id, url: `https://${route}.${hostname}${page.path}` } }
  }
  const parts = pathname.split("/")
  const id = decodeURIComponent(parts[3] ?? "")
  const action = parts[4] ?? ""
  if (method === "GET" && id && !action) return { status: 200, body: { state: pages.status(id) } }
  if (method === "POST" && id && action === "verify") return { status: 200, body: { ok: pages.verify(id, String(body.code ?? "")) } }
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

/** Valida el cuerpo de «Guardar»: solo campos conocidos, todos texto. Null si no encaja. */
export function parseSave(raw: string, fields: readonly PageField[]): Record<string, string> | null {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  const source = (body as { fields?: unknown } | null)?.fields
  if (!source || typeof source !== "object" || Array.isArray(source)) return null
  const known = new Set(fields.map((field) => field.key))
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (!known.has(key) || typeof value !== "string" || value.length > PAGE_BODY_LIMIT) return null
    values[key] = value
  }
  return values
}

/**
 * Reglas de campo al guardar: obligatorio y largo mínimo (un valor vacío que no es obligatorio pasa, p. ej. un
 * secreto que se deja igual). Devuelve el primer fallo con el texto para la persona; nunca el valor.
 */
export function checkFields(values: Record<string, string>, fields: readonly PageField[]): { field: string; message: string } | null {
  for (const field of fields) {
    const value = values[field.key] ?? ""
    if (field.required && value.length === 0) return { field: field.key, message: `${field.title} is required.` }
    if (field.minLength !== undefined && value.length > 0 && value.length < field.minLength) {
      return { field: field.key, message: `${field.title} must be at least ${field.minLength} characters.` }
    }
    if (field.oneOf !== undefined && value.length > 0 && !field.oneOf.includes(value)) {
      return { field: field.key, message: `${field.key} must be one of: ${field.oneOf.join(", ")}.` }
    }
  }
  return null
}
