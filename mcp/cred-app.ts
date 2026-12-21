/**
 * Vista inline de una credencial para Android (MCP App `ui://apex/cred/<viewID>`), servida por el servidor MCP
 * `apex` (mcp/apex-events.ts). Al leer el recurso, pide al daemon un mint (`POST /v1/credpages/mint`, con el token
 * de control de daemon.json) y pinta el formulario con los metadatos (título y campos, sin valores).
 *
 * - La vista envía los valores a `POST <origin>/i/<pageID>/save` (text/plain, sin cabeceras propias: petición simple)
 *   con el token en el cuerpo. El código de dos dígitos sale SOLO en esa respuesta y la vista lo muestra.
 * - La vista sondea `POST <origin>/i/<pageID>/status` cada 3 s: `open`, `bound`, `verified` y `submitted` siguen
 *   vivos; `done`, `contested`, `killed`, `closed`, 409 o 410 cierran la vista (vacía campos y código).
 * - CSP: connectDomains = el origen exacto de la página (sin comodines); nada más.
 *
 * Nada de esto registra el viewID, el token ni el contenido del recurso.
 */

import { escapeHtml } from "../daemon/cred-pages.js"
import { readDaemonControl } from "./feed.js"

export const CRED_URI_PREFIX = "ui://apex/cred/"
export const CRED_MIME = "text/html;profile=mcp-app"
/** viewID: 16 bytes en base64url (22 caracteres). */
const VIEW_ID = /^[A-Za-z0-9_-]{22}$/
/** pageID: 12 bytes en base64url (16 caracteres). */
const PAGE_ID = /^[A-Za-z0-9_-]{16}$/
/** Token de la vista: 32 bytes en base64url (43 caracteres). */
const TOKEN = /^[A-Za-z0-9_-]{43}$/
/** Origen de la página: `https://<ruta>.<host del túnel>`. */
const ORIGIN = /^https:\/\/[a-z0-9.-]+$/

export interface CredField {
  key: string
  title: string
  secret: boolean
  required: boolean
  value?: string
  minLength?: number
  oneOf?: string[]
}

export interface CredMint {
  pageID: string
  origin: string
  token: string
  title: string
  fields: CredField[]
}

export function isCredUri(uri: unknown): uri is string {
  return typeof uri === "string" && uri.startsWith(CRED_URI_PREFIX)
}

/** JSON seguro dentro de un `<script>`: sin `<` que pueda cerrar la etiqueta. */
function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c")
}

/**
 * Lógica de la vista (cliente). Va en una constante aparte: sin comillas invertidas, sin `${` y sin barras
 * invertidas (así no hace falta escapar nada dentro de la plantilla).
 */
const CRED_SCRIPT = `(function () {
  var data = JSON.parse(document.getElementById("apex-data").textContent);
  var form = document.getElementById("form");
  var codeEl = document.getElementById("code");
  var statusEl = document.getElementById("status");
  var saveBtn = document.getElementById("save");
  var timer = null;
  function say(text) { statusEl.textContent = text; }
  function clearInputs() {
    document.querySelectorAll("input").forEach(function (el) { el.value = ""; });
  }
  function stop(text) {
    if (timer) { clearInterval(timer); timer = null; }
    clearInputs();
    codeEl.textContent = "";
    form.hidden = true;
    saveBtn.disabled = true;
    data.token = "";
    say(text);
  }
  function post(path, fields) {
    var payload = { token: data.token };
    if (fields) payload.fields = fields;
    return fetch(data.origin + "/i/" + data.pageID + "/" + path, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(payload)
    });
  }
  saveBtn.addEventListener("click", function () {
    var short = false;
    document.querySelectorAll("input[data-min-length]").forEach(function (el) {
      var min = Number(el.getAttribute("data-min-length"));
      if (el.value.length > 0 && el.value.length < min) short = true;
    });
    if (short) { say("A value is too short."); return; }
    var fields = {};
    document.querySelectorAll("[data-field]").forEach(function (el) {
      fields[el.getAttribute("data-field")] = el.value;
    });
    saveBtn.disabled = true;
    post("save", fields).then(function (res) {
      if (res.status === 200) {
        return res.json().then(function (body) {
          clearInputs();
          form.hidden = true;
          codeEl.textContent = body.code;
          say("Saved. Type the code above in the OpenCode app, or use the form there.");
        });
      }
      if (res.status === 422) {
        saveBtn.disabled = false;
        return res.json().then(function (body) { say(body.message); });
      }
      if (res.status === 409) return stop("This page was opened again or already saved.");
      if (res.status === 410 || res.status === 404) return stop("Closed. Start again in the app.");
      saveBtn.disabled = false;
      say("Not saved. Try again.");
    }).catch(function () { saveBtn.disabled = false; say("Not saved. Try again."); });
  });
  timer = setInterval(function () {
    post("status").then(function (res) {
      if (res.status === 429) return;
      if (res.status === 200) {
        return res.json().then(function (body) {
          if (body.state === "done" || body.state === "contested" || body.state === "killed" || body.state === "closed") {
            stop("Closed.");
          }
        });
      }
      if (res.status === 409) return stop("This page was opened again. Use the page you opened last.");
      stop("Closed.");
    }).catch(function () {});
  }, 3000);
})();`

/** Vista de la credencial con los metadatos del mint. Nunca contiene valores ni código. */
export function renderCredView(mint: CredMint): string {
  const fields = mint.fields
    .map((field) => {
      const required = field.required ? " required" : ""
      if (field.oneOf) {
        // A choice, never free text: the proposed value is selected when allowed, else the first option.
        const picked = field.oneOf.includes(field.value ?? "") ? (field.value ?? "") : (field.oneOf[0] ?? "")
        const options = field.oneOf
          .map((value) => `<option value="${escapeHtml(value)}"${value === picked ? " selected" : ""}>${escapeHtml(value)}</option>`)
          .join("")
        return `<label>${escapeHtml(field.title)}<select data-field="${escapeHtml(field.key)}"${required}>${options}</select></label>`
      }
      const attrs = `data-field="${escapeHtml(field.key)}" autocomplete="off" autocapitalize="off" spellcheck="false"${required}${field.minLength !== undefined ? ` data-min-length="${Math.trunc(field.minLength)}"` : ""}`
      return `<label>${escapeHtml(field.title)}<input type="${field.secret ? "password" : "text"}" ${attrs}></label>`
    })
    .join("\n")
  const data = safeJson({ pageID: mint.pageID, origin: mint.origin, token: mint.token })
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>apex · ${escapeHtml(mint.title)}</title>
<style>
body{font:16px/1.4 system-ui,sans-serif;margin:0;padding:1rem;background:#fff;color:#111}
h1{font-size:1.1rem;margin:0 0 .5rem}
label{display:block;margin:.6rem 0;font-size:.9rem}
input{display:block;width:100%;box-sizing:border-box;font:inherit;padding:.5rem;margin-top:.25rem}
button{font:inherit;padding:.6rem 1rem}
.code{font-size:2.2rem;font-weight:700;letter-spacing:.12em;margin:.5rem 0;font-variant-numeric:tabular-nums}
#status{color:#555;min-height:1.2em}
</style>
</head>
<body>
<h1>${escapeHtml(mint.title)}</h1>
<div id="form">
${fields}
<button type="button" id="save">Save</button>
</div>
<p class="code" id="code"></p>
<p id="status" role="status"></p>
<script type="application/json" id="apex-data">${data}</script>
<script>
${CRED_SCRIPT}
</script>
</body>
</html>
`
}

/** Vista cerrada: estática, sin red (CSP vacía). Lo usa cualquier lectura que no pueda mintear. */
export function closedView(uri: string) {
  return {
    contents: [
      {
        uri,
        mimeType: CRED_MIME,
        text: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>apex</title></head><body style="font:16px system-ui,sans-serif;padding:1rem"><p>Closed. Start again in the app.</p></body></html>`,
        _meta: {
          ui: {
            csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
            prefersBorder: true,
          },
        },
      },
    ],
  }
}

/** Comprueba la respuesta del mint (solo lo que la vista necesita). Null si no encaja. */
function validMint(reply: unknown): CredMint | null {
  if (!reply || typeof reply !== "object") return null
  const body = reply as Record<string, unknown>
  if (body.status !== "ok") return null
  if (typeof body.pageID !== "string" || !PAGE_ID.test(body.pageID)) return null
  if (typeof body.token !== "string" || !TOKEN.test(body.token)) return null
  if (typeof body.origin !== "string" || !ORIGIN.test(body.origin)) return null
  if (typeof body.title !== "string" || !Array.isArray(body.fields)) return null
  const fields: CredField[] = []
  for (const raw of body.fields) {
    const field = raw as Record<string, unknown>
    if (typeof field.key !== "string" || typeof field.title !== "string") return null
    const oneOf = Array.isArray(field.oneOf) && field.oneOf.every((item) => typeof item === "string") ? (field.oneOf as string[]) : undefined
    fields.push({
      key: field.key,
      title: field.title,
      secret: field.secret === true,
      required: field.required === true,
      ...(typeof field.value === "string" && field.secret !== true ? { value: field.value } : {}),
      ...(typeof field.minLength === "number" ? { minLength: field.minLength } : {}),
      ...(oneOf ? { oneOf } : {}),
    })
  }
  return { pageID: body.pageID, origin: body.origin, token: body.token, title: body.title, fields }
}

/** Contenido de `resources/read` para la vista: la vista renderizada con el origen exacto, o la vista cerrada. */
export function credContent(uri: string, reply: unknown) {
  const mint = validMint(reply)
  if (!mint) return closedView(uri)
  return {
    contents: [
      {
        uri,
        mimeType: CRED_MIME,
        text: renderCredView(mint),
        _meta: {
          ui: {
            csp: { connectDomains: [mint.origin], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
            prefersBorder: true,
          },
        },
      },
    ],
  }
}

/** `resources/read` de `ui://apex/cred/<viewID>`: minta con el daemon; si no puede, la vista cerrada. */
export async function credResource(uri: string, home: string) {
  const viewID = uri.slice(CRED_URI_PREFIX.length)
  if (!VIEW_ID.test(viewID)) return closedView(uri)
  const control = readDaemonControl(home)
  if (!control) return closedView(uri)
  let reply: unknown = null
  try {
    const response = await fetch(`http://127.0.0.1:${control.port}/v1/credpages/mint`, {
      method: "POST",
      headers: { authorization: `Bearer ${control.token}`, "content-type": "application/json" },
      body: JSON.stringify({ viewID }),
      signal: AbortSignal.timeout(10_000),
    })
    if (response.ok) reply = await response.json()
  } catch {
    reply = null
  }
  return credContent(uri, reply)
}
