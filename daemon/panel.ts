/**
 * Panel del plan (`apex_plan_panel`): una página que el daemon sirve en el mismo origen que
 * su proxy RPC, así que no hay CORS ni login. Puro (sin red ni disco) para poder probarlo;
 * el proxy real y el registro están en daemon/main.ts.
 *
 * La URL lleva un token firmado: el id de la entrada, su caducidad y un HMAC con el secreto
 * de la entrada. El proxy solo deja pasar la lista blanca de abajo, y siempre con el
 * sessionID guardado en la entrada: nunca con el que mande el navegador.
 */

import { createHmac, timingSafeEqual } from "node:crypto"

/** Input fijo de cada RPC permitido, a partir del sessionID de la entrada del panel. */
type PanelInput = (sessionID: string) => Record<string, unknown>

/** Lo que el panel puede llamar en el servidor de OpenCode: `ns/método` → input. Lo demás, 403. */
const ALLOWED = new Map<string, PanelInput>([
  ["apex/ping", () => ({ payload: "panel" })],
  ["apex-ui/plan.get", (sessionID) => ({ sessionID })],
  ["apex-ui/forms.pending", (sessionID) => ({ sessionID })],
])

/** El input del RPC permitido, o null si el método no está en la lista blanca. */
export function panelRpc(ns: string, method: string): PanelInput | null {
  return ALLOWED.get(`${ns}/${method}`) ?? null
}

/** Ruta del RPC en el servidor de OpenCode (mismo formato que rpcUrl de core/server-endpoint.ts). */
export function panelRpcPath(ns: string, method: string, directory: string): string {
  return `/api/rpc/${ns}/${method}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
}

/** Cabecera CSP de la página: sin red salvo el propio origen (el proxy). */
export const PANEL_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"

function signature(secret: string, id: string, exp: string): string {
  return createHmac("sha256", secret).update(`${id}.${exp}`).digest("hex")
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Token de la URL: `<id>.<caducidad en ms, o 0 si no caduca>.<HMAC-SHA256 de id.caducidad>`. */
export function panelToken(secret: string, id: string, expiresAt: number | null): string {
  const exp = expiresAt === null ? "0" : String(expiresAt)
  return `${id}.${exp}.${signature(secret, id, exp)}`
}

export type PanelVerdict = { readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: string }

/** Firma antes que caducidad: un token manipulado es "bad token" aunque su fecha ya haya pasado. */
export function verifyPanelToken(secret: string, token: string, now: number = Date.now()): PanelVerdict {
  const parts = token.split(".")
  if (parts.length !== 3) return { ok: false, reason: "malformed token" }
  const [id, exp, sig] = parts as [string, string, string]
  if (!/^\d+$/.test(exp)) return { ok: false, reason: "malformed token" }
  if (!safeEqual(sig, signature(secret, id, exp))) return { ok: false, reason: "bad token" }
  const expiresAt = Number(exp)
  if (expiresAt !== 0 && now >= expiresAt) return { ok: false, reason: "expired" }
  return { ok: true, id }
}

// El cliente va en comillas simples y sin barras invertidas: esta plantilla es TypeScript.
const PAGE = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>apex · plan</title>
<style>
body{font:15px/1.6 system-ui;max-width:700px;margin:2rem auto;padding:0 1rem;background:#111;color:#ddd}
h1{font-size:1.15rem} .meta{color:#999;font-size:.9rem;margin-bottom:.8rem}
table{border-collapse:collapse;width:100%} td{padding:.4rem .6rem;border-top:1px solid #333;vertical-align:top}
.m{font-size:1.05rem}.sp{color:#8ab;font-size:.85rem;white-space:nowrap}.n{color:#999;font-size:.85rem}
button{font:inherit;padding:.45rem .9rem;margin:.2rem;border-radius:8px;border:1px solid #466;background:#1a2a33;color:#cde;cursor:pointer}
button:hover{background:#23404d} pre{background:#1a1a1a;padding:.8rem;border-radius:8px;white-space:pre-wrap}
</style>
</head>
<body>
<h1 id="goal">apex · plan</h1>
<div class="meta" id="meta">cargando…</div>
<table id="steps"></table>
<p><button id="refresh">↻ Actualizar</button> <button id="ping">ping</button></p>
<pre id="out"></pre>
<script>
var BASE = __BASE__;
var MARK = { pending: '☐', 'in-progress': '◐', delivered: '☑', blocked: '⚠', failed: '⚠', skipped: '⊘' };
var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return ESC[c]; });
}
function rpc(ns, method, input) {
  return fetch(BASE + '/rpc/' + ns + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: input || {} })
  }).then(function (response) {
    return response.text().then(function (text) {
      var body;
      try { body = JSON.parse(text); } catch (e) { body = { error: text.slice(0, 200) }; }
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status));
      return body.output;
    });
  });
}
function load() {
  var meta = document.getElementById('meta');
  rpc('apex-ui', 'plan.get', {}).then(function (output) {
    var plan = output && output.plan;
    if (!plan) {
      meta.textContent = 'sin plan activo';
      document.getElementById('steps').innerHTML = '';
      return;
    }
    var steps = plan.steps || [];
    var done = steps.filter(function (s) { return s.status === 'delivered'; }).length;
    document.getElementById('goal').textContent = 'Plan: ' + plan.goal;
    meta.textContent = 'versión ' + plan.version + ' · ' + done + '/' + steps.length + ' entregados · ' + (plan.active ? 'activo' : 'cerrado');
    document.getElementById('steps').innerHTML = steps.map(function (s) {
      var note = s.note ? '<div class="n">' + esc(s.note) + '</div>' : '';
      return '<tr><td class="m">' + (MARK[s.status] || '☐') + '</td><td>' + esc(s.title) + note +
        '</td><td class="sp">' + esc(s.specialist) + '</td></tr>';
    }).join('');
  }).catch(function (error) {
    meta.textContent = 'error: ' + error.message;
  });
}
document.getElementById('refresh').onclick = load;
document.getElementById('ping').onclick = function () {
  var out = document.getElementById('out');
  rpc('apex', 'ping', {}).then(function (o) {
    out.textContent = JSON.stringify(o, null, 2);
  }).catch(function (error) {
    out.textContent = 'error: ' + error.message;
  });
};
load();
</script>
</body>
</html>
`

/** La página del panel para un token ya verificado (BASE = /panel/<token>, el mismo origen). */
export function panelPage(token: string): string {
  // El token solo tiene letras, dígitos, guiones bajos y puntos; el escape es por si acaso.
  const base = JSON.stringify(`/panel/${token}`).replace(/</g, "\\u003c")
  return PAGE.replace("__BASE__", () => base)
}
