/**
 * Vista del plan para el servidor MCP `apex` (mcp/apex-events.ts), como MCP App (`ui://apex/plan`):
 * OpenCode Desktop y la app de Android la pintan en la línea de tiempo; los clientes sin MCP Apps
 * (TUI, modelo) reciben el plan como texto (el Markdown del plan, el mismo que ve la persona).
 *
 * - `plan_view` (modelo y vista): muestra el plan. Lleva `_meta.ui.resourceUri`.
 * - `plan_refresh` (solo la vista, `_meta.ui.visibility: ["app"]`): lo vuelve a leer para el botón.
 *
 * Los datos salen del RPC `apex-ui/plan.view` de OpenCode (rpc-ui.ts, ui.ts). La sesión es la que
 * OpenCode pone en `_meta["ai.opencode/sessionID"]` de cada tools/call; si no llega, el argumento
 * `sessionID`. No hay otra forma de elegir plan (el RPC no lista planes).
 *
 * Sin I/O propio salvo `fetchPlanView`, que recibe la URL y las cabeceras (la auth la pone el llamador).
 */

import type { PlanView, PlanViewOutput } from "../rpc-ui.js"

export const PLAN_URI = "ui://apex/plan"
export const PLAN_MIME = "text/html;profile=mcp-app"
export const PLAN_TOOL = "plan_view"
export const PLAN_REFRESH_TOOL = "plan_refresh"
/** `_meta` que OpenCode pone en cada tools/call con la sesión que lo hace (core/src/mcp/client.ts). */
export const SESSION_META = "ai.opencode/sessionID"

const SESSION_PROPERTY = {
  type: "string",
  description: "Session ID of the plan. Optional: the calling session is used when the client sends it.",
} as const

/** Herramientas que apex anuncia en tools/list. `plan_refresh` no la ve el modelo (visibility ["app"]). */
export const PLAN_TOOLS = [
  {
    name: PLAN_TOOL,
    title: "Show the plan",
    description:
      "Shows this session's apex plan: goal, progress and steps. Clients with MCP Apps show an interactive view; others get the plan as text.",
    inputSchema: { type: "object", properties: { sessionID: SESSION_PROPERTY } },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: PLAN_URI, visibility: ["model", "app"] } },
  },
  {
    name: PLAN_REFRESH_TOOL,
    title: "Refresh the plan",
    description: "Reads the session's plan again for the plan view. Only the view calls it.",
    inputSchema: { type: "object", properties: { sessionID: SESSION_PROPERTY } },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: PLAN_URI, visibility: ["app"] } },
  },
] as const

export const PLAN_RESOURCE_INFO = {
  uri: PLAN_URI,
  name: "apex-plan",
  title: "Apex plan",
  description: "Interactive view of the session's apex plan.",
  mimeType: PLAN_MIME,
} as const

/** `resources/read` de la vista: HTML autocontenido, sin red (CSP vacía), con borde. */
export function planResource() {
  return {
    contents: [
      {
        uri: PLAN_URI,
        mimeType: PLAN_MIME,
        text: PLAN_HTML,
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Sesión de un tools/call: la del cliente (`_meta`), o el argumento `sessionID` si no llega. */
export function sessionFromRequest(params: Record<string, unknown>): string | null {
  const meta = isObject(params._meta) ? params._meta : {}
  const fromClient = meta[SESSION_META]
  if (typeof fromClient === "string" && fromClient.length > 0) return fromClient
  const args = isObject(params.arguments) ? params.arguments : {}
  return typeof args.sessionID === "string" && args.sessionID.length > 0 ? args.sessionID : null
}

export type PlanViewResult = { ok: true; rootID: string; plan: PlanView | null } | { ok: false; error: string }

/** `POST /api/rpc/apex-ui/plan.view` con el directorio del proyecto. Nunca devuelve el cuerpo en el error. */
export async function fetchPlanView(options: {
  baseUrl: string
  directory: string
  headers: Record<string, string>
  sessionID: string
}): Promise<PlanViewResult> {
  if (!options.baseUrl) return { ok: false, error: "no OpenCode server URL" }
  if (!options.directory) return { ok: false, error: "no project directory (APEX_DIRECTORY)" }
  const url = `${options.baseUrl}/api/rpc/apex-ui/plan.view?location%5Bdirectory%5D=${encodeURIComponent(options.directory)}`
  let response: Response
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify({ input: { sessionID: options.sessionID } }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    return { ok: false, error: `plan RPC unreachable (${(error as Error)?.name ?? "error"})` }
  }
  if (!response.ok) return { ok: false, error: `plan RPC HTTP ${response.status}` }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { ok: false, error: "plan RPC answered something that is not JSON" }
  }
  if (!isObject(body)) return { ok: false, error: "plan RPC answered an unexpected shape" }
  // El RPC envuelve su salida en `output`.
  const out = (isObject(body.output) ? body.output : body) as PlanViewOutput
  if (typeof out.error === "string") return { ok: false, error: out.error }
  return { ok: true, rootID: typeof out.rootID === "string" ? out.rootID : "", plan: out.plan ?? null }
}

export function planToolError(text: string) {
  return { isError: true, content: [{ type: "text", text }] }
}

/**
 * Resultado de tools/call. `content` lleva el plan como texto (clientes sin MCP Apps); `structuredContent`
 * lleva `{ sessionID, rootID, plan }` para la vista. El Markdown no va en `structuredContent`: ya está en el
 * texto y OpenCode usa `structuredContent` como salida del modelo, así no se duplica.
 */
export function planToolResult(sessionID: string, result: PlanViewResult) {
  if (!result.ok) return planToolError(`Could not read the plan: ${result.error}`)
  if (!result.plan)
    return {
      content: [{ type: "text", text: "No plan for this session." }],
      structuredContent: { sessionID, rootID: result.rootID, plan: null },
    }
  const { markdown, ...plan } = result.plan
  return {
    content: [{ type: "text", text: markdown || "The plan has no steps yet." }],
    structuredContent: { sessionID, rootID: result.rootID, plan },
  }
}

/**
 * La vista: un documento HTML con su script. Habla con el host por postMessage (JSON-RPC 2.0, protocolo
 * 2026-01-26): `ui/initialize` (petición) → `ui/notifications/initialized` → el host envía
 * `ui/notifications/tool-result` con el plan. El botón llama a `plan_refresh` con `tools/call`.
 * Todo texto del plan va con textContent (nunca HTML). No pide ni muestra secretos.
 * Es un template literal: los escapes del script van dobles (un salto de línea se escribe barra-barra-n).
 */
export const PLAN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Apex plan</title>
<style>
/* Tema: hostContext.theme (data-theme) manda; sin él, prefers-color-scheme. Las variables estándar de MCP Apps
   (--color-*) que envíe el host en hostContext.styles ganan a los colores propios. color-scheme igual al del host:
   si difiere del de su iframe, el navegador pinta un lienzo opaco (blanco sobre tema oscuro). */
:root { color-scheme: light; --bg: var(--color-background-primary, #ffffff); --fg: var(--color-text-primary, #1d1d1f); --muted: var(--color-text-secondary, #6e6e73); --line: var(--color-border-primary, #d2d2d7); --accent: #0a7ea4; --ok: #2a8a3e; --warn: #a65f00; --bad: #c62828; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) { color-scheme: dark; --bg: var(--color-background-primary, #1c1c1e); --fg: var(--color-text-primary, #f5f5f7); --muted: var(--color-text-secondary, #a1a1a6); --line: var(--color-border-primary, #3a3a3c); --accent: #4cc2e6; --ok: #5cc46c; --warn: #f0a040; --bad: #ff6b6b; }
}
:root[data-theme="dark"] { color-scheme: dark; --bg: var(--color-background-primary, #1c1c1e); --fg: var(--color-text-primary, #f5f5f7); --muted: var(--color-text-secondary, #a1a1a6); --line: var(--color-border-primary, #3a3a3c); --accent: #4cc2e6; --ok: #5cc46c; --warn: #f0a040; --bad: #ff6b6b; }
[hidden] { display: none !important; }
* { box-sizing: border-box; }
/* Fondo propio: el escritorio pinta la vista sobre blanco aunque su tema sea oscuro. Sin alturas de viewport:
   la altura que se informa al host es la del contenido (ver reportSize). */
html, body { margin: 0; background: var(--bg); color: var(--fg); font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
html { height: auto; }
body { padding: 10px 12px; }
.head { display: flex; gap: 10px; align-items: flex-start; justify-content: space-between; }
.headText { min-width: 0; flex: 1; }
.goal { margin: 0; font-size: 14px; font-weight: 600; white-space: pre-wrap; overflow-wrap: anywhere; }
.meta, .status { color: var(--muted); font-size: 12px; }
.waiting { color: var(--warn); font-size: 12px; }
.waiting:empty { display: none; }
.bar { height: 6px; border-radius: 3px; background: var(--line); overflow: hidden; margin: 8px 0; }
.bar > span { display: block; height: 100%; width: 0; background: var(--accent); }
button { font: inherit; color: var(--fg); background: transparent; border: 1px solid var(--line); border-radius: 6px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
button:disabled { opacity: 0.5; cursor: default; }
ol { list-style: none; margin: 0; padding: 0; }
li { display: flex; gap: 8px; padding: 4px 0; border-top: 1px solid var(--line); }
li:first-child { border-top: 0; }
li.current .title { font-weight: 600; }
li.skipped .title { text-decoration: line-through; color: var(--muted); }
.icon { flex: none; width: 1.2em; text-align: center; color: var(--muted); }
.in-progress .icon { color: var(--accent); }
.delivered .icon { color: var(--ok); }
.blocked .icon, .failed .icon { color: var(--bad); }
.body { min-width: 0; flex: 1; }
.title { overflow-wrap: anywhere; }
.sub { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.empty { color: var(--muted); border: 0; }
.text { margin: 0; white-space: pre-wrap; font: 12px/1.45 ui-monospace, Menlo, Consolas, monospace; }
.error { color: var(--bad); }
footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; min-height: 1.4em; }
</style>
</head>
<body>
<div class="head">
  <div class="headText">
    <p class="goal" id="goal">Loading the plan…</p>
    <div class="meta" id="meta"></div>
    <div class="waiting" id="waiting"></div>
  </div>
  <button id="refresh" type="button" disabled>Refresh</button>
</div>
<div class="bar"><span id="bar"></span></div>
<ol id="steps"></ol>
<pre class="text" id="text" hidden></pre>
<footer><span class="status" id="status" role="status"></span></footer>
<script>
(function () {
  var PROTOCOL = "2026-01-26";
  var nextId = 1;
  var waiting = {};
  var goalEl = document.getElementById("goal");
  var metaEl = document.getElementById("meta");
  var waitingEl = document.getElementById("waiting");
  var barEl = document.getElementById("bar");
  var stepsEl = document.getElementById("steps");
  var textEl = document.getElementById("text");
  var statusEl = document.getElementById("status");
  var refreshEl = document.getElementById("refresh");
  var ICON = { pending: "·", "in-progress": "▶", delivered: "✓", blocked: "⏸", failed: "✗", skipped: "–" };

  function post(message) {
    window.parent.postMessage(message, "*");
  }
  function notify(method, params) {
    post({ jsonrpc: "2.0", method: method, params: params || {} });
  }
  function request(method, params, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      var timer = setTimeout(function () {
        delete waiting[id];
        reject(new Error("no answer from the host"));
      }, timeoutMs);
      waiting[id] = function (message) {
        clearTimeout(timer);
        delete waiting[id];
        if (message.error) reject(new Error(message.error.message || "host error"));
        else resolve(message.result || {});
      };
      post({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  }
  // Altura del contenido (body), no documentElement.scrollHeight: esa nunca baja del alto del viewport, así que
  // si el host agranda la vista (Android tras Refresh) cada informe la vuelve a agrandar y queda un hueco en blanco.
  var lastHeight = -1;
  function reportSize() {
    var height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height === lastHeight) return;
    lastHeight = height;
    notify("ui/notifications/size-changed", { height: height });
  }
  function setStatus(text, isError) {
    statusEl.textContent = text;
    statusEl.className = isError ? "status error" : "status";
    reportSize();
  }
  // hostContext (ui/initialize) o su cambio (host-context-changed): tema y variables de estilo estándar.
  function applyHostContext(context) {
    if (!context || typeof context !== "object") return;
    var root = document.documentElement;
    if (context.theme === "dark" || context.theme === "light") root.setAttribute("data-theme", context.theme);
    var variables = context.styles && context.styles.variables;
    if (variables && typeof variables === "object") {
      Object.keys(variables).slice(0, 200).forEach(function (name) {
        var value = variables[name];
        if (/^--[A-Za-z0-9-]{1,64}$/.test(name) && typeof value === "string" && value.length <= 200) root.style.setProperty(name, value);
      });
    }
    reportSize();
  }
  function duration(ms) {
    if (typeof ms !== "number" || !isFinite(ms) || ms < 0) return "";
    var s = Math.floor(ms / 1000);
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    if (m < 60) return m + " min";
    return Math.floor(m / 60) + " h " + (m % 60) + " min";
  }
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }
  function stepItem(step, current) {
    var status = ICON[step.status] ? step.status : "pending";
    var li = el("li", status);
    if (current && current.id === step.id) li.classList.add("current");
    li.style.paddingLeft = Math.min(step.depth || 0, 6) * 16 + "px";
    li.title = status;
    li.appendChild(el("span", "icon", ICON[status]));
    var body = el("div", "body");
    body.appendChild(el("div", "title", step.id + " " + step.title));
    var sub = [];
    var who = step.owner === "person" ? "you" : step.specialist || (step.owner === "subagent" ? "subagent" : "");
    if (who && step.ownerState) who += " (" + step.ownerState + ")";
    if (who) sub.push(who);
    if (step.question) sub.push("asks: " + step.question);
    if (step.waitingOn && step.waitingOn.length) sub.push("waits on " + step.waitingOn.join(", "));
    if (step.note) sub.push(step.note);
    if (step.unverified) sub.push("unverified");
    if (step.durationMs) sub.push(duration(step.durationMs));
    if (sub.length) body.appendChild(el("div", "sub", sub.join(" · ")));
    li.appendChild(body);
    return li;
  }
  function renderText(text) {
    goalEl.textContent = "Plan";
    metaEl.textContent = "";
    waitingEl.textContent = "";
    barEl.style.width = "0%";
    clear(stepsEl);
    stepsEl.hidden = true;
    textEl.textContent = text;
    textEl.hidden = false;
  }
  function render(plan) {
    if (!plan) {
      renderText("No plan for this session.");
      return;
    }
    textEl.hidden = true;
    stepsEl.hidden = false;
    var progress = plan.progress || { done: 0, total: 0 };
    goalEl.textContent = plan.goal || "(no goal)";
    var parts = [progress.done + " of " + progress.total + " delivered"];
    if (plan.closedAt) parts.push("closed");
    var elapsed = duration(plan.elapsedMs);
    if (elapsed) parts.push(elapsed);
    metaEl.textContent = parts.join(" · ");
    waitingEl.textContent = plan.header || "";
    barEl.style.width = progress.total ? Math.round((100 * progress.done) / progress.total) + "%" : "0%";
    clear(stepsEl);
    var steps = plan.steps || [];
    if (!steps.length) stepsEl.appendChild(el("li", "empty", "No steps yet."));
    steps.forEach(function (step) {
      stepsEl.appendChild(stepItem(step, progress.current));
    });
  }
  // Un resultado de tools/call o de tool-result: el plan en structuredContent, o el texto si es un error.
  function show(result) {
    var structured = result && result.structuredContent;
    if (result && result.isError) {
      renderText(textOf(result) || "Could not read the plan.");
    } else if (structured && typeof structured === "object") {
      render(structured.plan || null);
    } else {
      renderText(textOf(result) || "No plan for this session.");
    }
    reportSize();
  }
  function textOf(result) {
    return (result && result.content ? result.content : [])
      .filter(function (part) { return part && part.type === "text"; })
      .map(function (part) { return part.text; })
      .join("\\n");
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return;
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined) && waiting[message.id]) {
      waiting[message.id](message);
      return;
    }
    if (message.method === "ui/notifications/tool-result") {
      show(message.params || {});
      return;
    }
    if (message.method === "ui/notifications/host-context-changed") {
      applyHostContext(message.params);
      return;
    }
    if (message.method === "ui/resource-teardown" && message.id !== undefined) {
      post({ jsonrpc: "2.0", id: message.id, result: {} });
    }
  });

  refreshEl.addEventListener("click", function () {
    refreshEl.disabled = true;
    setStatus("Refreshing…");
    request("tools/call", { name: "plan_refresh", arguments: {} }, 300000)
      .then(function (result) {
        show(result);
        if (result.isError) setStatus("Refresh failed", true);
        else setStatus("Updated " + new Date().toLocaleTimeString());
      })
      .catch(function (error) {
        setStatus("Refresh failed: " + error.message, true);
      })
      .then(function () {
        refreshEl.disabled = false;
      });
  });

  request("ui/initialize", { protocolVersion: PROTOCOL, appInfo: { name: "apex-plan", version: "1.0.0" }, appCapabilities: {} }, 15000)
    .then(function (result) {
      applyHostContext(result.hostContext);
      notify("ui/notifications/initialized", {});
      refreshEl.disabled = false;
    })
    .catch(function () {
      setStatus("Could not connect to the host.", true);
    });
  // Cambios de ancho (giro del móvil, panel) reenvuelven el texto: se informa la nueva altura si cambia.
  if (typeof ResizeObserver === "function") new ResizeObserver(reportSize).observe(document.body);
  reportSize();
})();
</script>
</body>
</html>
`;
