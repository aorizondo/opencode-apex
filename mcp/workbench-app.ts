/**
 * Vista del workbench para el servidor MCP `apex` (mcp/apex-events.ts), como MCP App (`ui://apex/workbench`).
 * Android la pinta con OpenCode's `mcp_apps` activo; los clientes sin MCP Apps reciben el resumen como texto.
 *
 * - `workbench_view` (modelo y vista): resumen de los últimos días: totales de uso, modelos y herramientas
 *   principales, clusters de fallos y sesiones atascadas. Lleva `_meta.ui.resourceUri`.
 * - `workbench_refresh` (solo la vista, `_meta.ui.visibility: ["app"]`): lo vuelve a leer para el botón.
 *
 * Los datos salen de los RPC `apex-ui/usage.summary`, `usage.models`, `usage.tools`, `usage.failures` y
 * `maint.stuck` de OpenCode (rpc-ui.ts). Con `workbench.enabled` apagado responden `{ code: "disabled" }`: la vista
 * dice cómo encenderlo. No hay texto de mensajes salvo las muestras de 60 caracteres que ya entrega
 * `usage.failures` (enmascaradas), ni secretos ni contenido de sesiones.
 *
 * Sin I/O propio salvo `fetchWorkbench`, que recibe la URL y las cabeceras (la auth la pone el llamador).
 */

export const WORKBENCH_URI = "ui://apex/workbench"
export const WORKBENCH_MIME = "text/html;profile=mcp-app"
export const WORKBENCH_TOOL = "workbench_view"
export const WORKBENCH_REFRESH_TOOL = "workbench_refresh"
/** Días de la ventana del resumen. Fijo: la vista no tiene selector. */
export const WORKBENCH_DAYS = 14
const TOP = 5
const STUCK_SHOWN = 10

/** Herramientas que apex anuncia en tools/list. `workbench_refresh` no la ve el modelo (visibility ["app"]). */
export const WORKBENCH_TOOLS = [
  {
    name: WORKBENCH_TOOL,
    title: "Show the workbench",
    description:
      "Shows the apex workbench for the last 14 days: usage totals, top models and tools, failure clusters and stuck sessions. Clients with MCP Apps show an interactive view; others get the summary as text.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: WORKBENCH_URI, visibility: ["model", "app"] } },
  },
  {
    name: WORKBENCH_REFRESH_TOOL,
    title: "Refresh the workbench",
    description: "Reads the workbench summary again for the workbench view. Only the view calls it.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: WORKBENCH_URI, visibility: ["app"] } },
  },
] as const

export const WORKBENCH_RESOURCE_INFO = {
  uri: WORKBENCH_URI,
  name: "apex-workbench",
  title: "Apex workbench",
  description: "Interactive summary of usage, failures and stuck sessions.",
  mimeType: WORKBENCH_MIME,
} as const

/** `resources/read` de la vista: HTML autocontenido, sin red (CSP vacía), con borde. */
export function workbenchResource() {
  return {
    contents: [
      {
        uri: WORKBENCH_URI,
        mimeType: WORKBENCH_MIME,
        text: WORKBENCH_HTML,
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

export interface WorkbenchRpcOptions {
  baseUrl: string
  directory: string
  headers: Record<string, string>
}

export type RpcOutcome = { ok: true; output: Record<string, unknown> } | { ok: false; error: string; code?: string }

// Forma de cada salida (core/usage-query.ts, core/usage-failures.ts, core/wb-maint-rpc.ts). Solo lo que se pinta.
export interface Totals {
  steps: number
  sessions: number
  tokens: number
  costUSD: number
  toolCalls: number
  toolErrors: number
}
export interface ModelRow {
  model: string
  variant: string
  steps: number
  costUSD: number
}
export interface ToolRow {
  tool: string
  calls: number
  errors: number
  errorRate: number
}
export interface FailureCluster {
  key: string
  cls: string
  n: number
  tools: string[]
  sample: { msg60: string }
}
export interface StuckSession {
  agent: string
  signal: string
  sinceMs: number
  next: string
}

/** Lo que la vista pinta. `disabled` cuando el workbench está apagado; `errors` por sección que falló de otra forma. */
export interface WorkbenchView {
  days: number
  disabled: boolean
  totals: Totals | null
  models: ModelRow[]
  tools: ToolRow[]
  failures: { calls: number; failures: number; policy: number; clusters: FailureCluster[] } | null
  stuck: { mode: string; sessions: StuckSession[] } | null
  errors: Record<string, string>
}

/** `POST /api/rpc/apex-ui/<method>` con el directorio del proyecto. Nunca devuelve el cuerpo en el error. */
export async function fetchWorkbench(
  method: string,
  input: Record<string, unknown>,
  options: WorkbenchRpcOptions,
): Promise<RpcOutcome> {
  if (!options.baseUrl) return { ok: false, error: "no OpenCode server URL" }
  if (!options.directory) return { ok: false, error: "no project directory (APEX_DIRECTORY)" }
  const url = `${options.baseUrl}/api/rpc/apex-ui/${method}?location%5Bdirectory%5D=${encodeURIComponent(options.directory)}`
  let response: Response
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    return { ok: false, error: `workbench RPC unreachable (${(error as Error)?.name ?? "error"})` }
  }
  if (!response.ok) return { ok: false, error: `workbench RPC HTTP ${response.status}` }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { ok: false, error: "workbench RPC answered something that is not JSON" }
  }
  if (!isObject(body)) return { ok: false, error: "workbench RPC answered an unexpected shape" }
  // El RPC envuelve su salida en `output`.
  const output = isObject(body.output) ? body.output : body
  if (typeof output.error === "string") {
    return { ok: false, error: output.error, ...(typeof output.code === "string" ? { code: output.code } : {}) }
  }
  return { ok: true, output }
}

const topBy = <T>(rows: T[], key: (row: T) => number): T[] => [...rows].sort((a, b) => key(b) - key(a)).slice(0, TOP)
const arrayOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])

/** Arma la vista a partir de las cinco respuestas. Todas `disabled` → `disabled: true`. */
export function workbenchView(outcomes: Record<string, RpcOutcome>, days = WORKBENCH_DAYS): WorkbenchView {
  const values = Object.values(outcomes)
  const errors: Record<string, string> = {}
  const pick = (name: string): Record<string, unknown> | null => {
    const outcome = outcomes[name]
    if (!outcome) return null
    if (outcome.ok) return outcome.output
    if (outcome.code !== "disabled") errors[name] = outcome.error
    return null
  }
  if (values.length > 0 && values.every((o) => !o.ok && o.code === "disabled"))
    return { days, disabled: true, totals: null, models: [], tools: [], failures: null, stuck: null, errors }

  const summary = pick("usage.summary")
  const models = pick("usage.models")
  const tools = pick("usage.tools")
  const failures = pick("usage.failures")
  const stuck = pick("maint.stuck")
  return {
    days,
    disabled: false,
    totals: (summary?.totals as Totals | undefined) ?? null,
    models: topBy(arrayOf<ModelRow>(models?.rows), (r) => r.steps),
    tools: topBy(arrayOf<ToolRow>(tools?.rows), (r) => r.calls),
    failures: failures
      ? {
          calls: Number(failures.calls ?? 0),
          failures: Number(failures.failures ?? 0),
          policy: Number(failures.policy ?? 0),
          clusters: topBy(arrayOf<FailureCluster>(failures.clusters), (c) => c.n),
        }
      : null,
    stuck: stuck
      ? {
          mode: typeof stuck.mode === "string" ? stuck.mode : "off",
          sessions: arrayOf<StuckSession>(stuck.sessions).slice(0, STUCK_SHOWN),
        }
      : null,
    errors,
  }
}

/** Texto para clientes sin MCP Apps (y para el modelo): el mismo resumen en líneas. */
export function workbenchText(view: WorkbenchView): string {
  if (view.disabled) return "The workbench is off. Set workbench.enabled to true in the apex config to see usage, failures and stuck sessions."
  const lines = [`Workbench, last ${view.days} days`]
  const t = view.totals
  if (t)
    lines.push(
      `Steps ${t.steps} · Sessions ${t.sessions} · Tokens ${t.tokens} · Cost $${t.costUSD} · Tool calls ${t.toolCalls} · Tool errors ${t.toolErrors}`,
    )
  if (view.models.length) lines.push("Top models:", ...view.models.map((m) => `  ${m.model} ${m.variant}: ${m.steps} steps, $${m.costUSD}`))
  if (view.tools.length) lines.push("Top tools:", ...view.tools.map((r) => `  ${r.tool}: ${r.calls} calls, ${r.errors} errors`))
  if (view.failures) {
    lines.push(`Failures: ${view.failures.failures} of ${view.failures.calls} calls (${view.failures.policy} policy)`)
    lines.push(...view.failures.clusters.map((c) => `  ${c.key} (${c.cls}): ${c.n}, sample: ${c.sample?.msg60 ?? ""}`))
  }
  if (view.stuck) {
    lines.push(`Stuck sessions: ${view.stuck.sessions.length} (watcher ${view.stuck.mode})`)
    lines.push(...view.stuck.sessions.map((s) => `  ${s.agent}: ${s.signal}, next ${s.next}`))
  }
  for (const [name, error] of Object.entries(view.errors)) lines.push(`${name} failed: ${error}`)
  return lines.join("\n")
}

/**
 * tools/call de `workbench_view` y `workbench_refresh`. `content` lleva el resumen como texto; `structuredContent`
 * la vista. Si ninguna sección responde (y no es que esté apagado), es un error.
 */
export async function workbenchToolCall(options: WorkbenchRpcOptions) {
  const days = WORKBENCH_DAYS
  const [summary, models, tools, failures, stuck] = await Promise.all([
    fetchWorkbench("usage.summary", { days }, options),
    fetchWorkbench("usage.models", { days, by: ["model", "variant"] }, options),
    fetchWorkbench("usage.tools", { days }, options),
    fetchWorkbench("usage.failures", { days, by: "tool" }, options),
    fetchWorkbench("maint.stuck", {}, options),
  ])
  const outcomes = { "usage.summary": summary, "usage.models": models, "usage.tools": tools, "usage.failures": failures, "maint.stuck": stuck }
  const view = workbenchView(outcomes, days)
  if (!view.disabled && Object.values(outcomes).every((o) => !o.ok))
    return {
      isError: true,
      content: [{ type: "text", text: `Could not read the workbench: ${Object.values(view.errors)[0] ?? "no answer"}` }],
    }
  return { content: [{ type: "text", text: workbenchText(view) }], structuredContent: view }
}

/**
 * La vista: un documento HTML con su script. Habla con el host por postMessage (JSON-RPC 2.0, protocolo
 * 2026-01-26), como la del plan (mcp/plan-app.ts): `ui/initialize`, `ui/notifications/initialized`, luego el host
 * envía `ui/notifications/tool-result`. El botón llama a `workbench_refresh` con `tools/call`.
 * Todo texto va con textContent (nunca HTML). No pide ni muestra secretos.
 * Es un template literal: en el script no hay `${` ni barras invertidas.
 * test/mcp-app.test.ts comprueba que el script parsea.
 */
export const WORKBENCH_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Apex workbench</title>
<style>
:root { color-scheme: light; --bg: var(--color-background-primary, #ffffff); --fg: var(--color-text-primary, #1d1d1f); --muted: var(--color-text-secondary, #6e6e73); --line: var(--color-border-primary, #d2d2d7); --warn: #a65f00; --bad: #c62828; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) { color-scheme: dark; --bg: var(--color-background-primary, #1c1c1e); --fg: var(--color-text-primary, #f5f5f7); --muted: var(--color-text-secondary, #a1a1a6); --line: var(--color-border-primary, #3a3a3c); --warn: #f0a040; --bad: #ff6b6b; }
}
:root[data-theme="dark"] { color-scheme: dark; --bg: var(--color-background-primary, #1c1c1e); --fg: var(--color-text-primary, #f5f5f7); --muted: var(--color-text-secondary, #a1a1a6); --line: var(--color-border-primary, #3a3a3c); --warn: #f0a040; --bad: #ff6b6b; }
[hidden] { display: none !important; }
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--fg); font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
html { height: auto; }
body { padding: 10px 12px; }
.head { display: flex; gap: 10px; align-items: flex-start; justify-content: space-between; }
.headText { min-width: 0; flex: 1; }
.title { margin: 0; font-size: 14px; font-weight: 600; }
.meta, .status, .sub, .note { color: var(--muted); font-size: 12px; }
.status.error, .errors { color: var(--bad); font-size: 12px; }
.disabled { color: var(--warn); white-space: pre-wrap; }
button { font: inherit; color: var(--fg); background: transparent; border: 1px solid var(--line); border-radius: 6px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
button:disabled { opacity: 0.5; cursor: default; }
h3 { font-size: 12px; font-weight: 600; margin: 12px 0 4px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.02em; }
.totals { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 10px; margin: 8px 0 0; }
.totals div { min-width: 0; }
.totals dt { color: var(--muted); font-size: 11px; }
.totals dd { margin: 0; font-size: 14px; font-weight: 600; }
ol { list-style: none; margin: 0; padding: 0; }
li { padding: 3px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
li:first-child { border-top: 0; }
.sample { color: var(--muted); font-size: 12px; font-family: ui-monospace, Menlo, Consolas, monospace; }
.empty { color: var(--muted); border: 0; }
pre.text { margin: 8px 0 0; white-space: pre-wrap; font: 12px/1.45 ui-monospace, Menlo, Consolas, monospace; }
footer { margin-top: 10px; min-height: 1.4em; }
</style>
</head>
<body>
<div class="head">
  <div class="headText">
    <p class="title" id="title">Workbench</p>
    <div class="meta" id="meta">Loading the workbench…</div>
  </div>
  <button id="refresh" type="button" disabled>Refresh</button>
</div>
<p class="disabled" id="off" hidden></p>
<div id="data" hidden>
  <dl class="totals" id="totals"></dl>
  <h3>Top models</h3>
  <ol id="models"></ol>
  <h3>Top tools</h3>
  <ol id="tools"></ol>
  <h3>Failures</h3>
  <div class="sub" id="failSummary"></div>
  <ol id="clusters"></ol>
  <h3>Stuck sessions</h3>
  <div class="sub" id="stuckSummary"></div>
  <ol id="stuck"></ol>
  <div class="errors" id="errors"></div>
</div>
<pre class="text" id="text" hidden></pre>
<footer><span class="status" id="status" role="status"></span></footer>
<script>
(function () {
  var PROTOCOL = "2026-01-26";
  var nextId = 1;
  var waiting = {};
  var titleEl = document.getElementById("title");
  var metaEl = document.getElementById("meta");
  var offEl = document.getElementById("off");
  var dataEl = document.getElementById("data");
  var totalsEl = document.getElementById("totals");
  var modelsEl = document.getElementById("models");
  var toolsEl = document.getElementById("tools");
  var failSummaryEl = document.getElementById("failSummary");
  var clustersEl = document.getElementById("clusters");
  var stuckSummaryEl = document.getElementById("stuckSummary");
  var stuckEl = document.getElementById("stuck");
  var errorsEl = document.getElementById("errors");
  var textEl = document.getElementById("text");
  var statusEl = document.getElementById("status");
  var refreshEl = document.getElementById("refresh");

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
  // Altura del contenido (body), como en la vista del plan: el host puede agrandar la vista tras Refresh.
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
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }
  function num(value) {
    return typeof value === "number" && isFinite(value) ? value : 0;
  }
  function list(node, rows, emptyText, draw) {
    clear(node);
    if (!rows || !rows.length) node.appendChild(el("li", "empty", emptyText));
    (rows || []).forEach(function (row) {
      node.appendChild(draw(row));
    });
  }
  function drawTotals(t) {
    clear(totalsEl);
    if (!t) {
      totalsEl.appendChild(el("div", "note", "No usage data yet."));
      return;
    }
    [
      ["Steps", num(t.steps)],
      ["Sessions", num(t.sessions)],
      ["Cost", "$" + num(t.costUSD)],
      ["Tool calls", num(t.toolCalls)],
      ["Tool errors", num(t.toolErrors)],
      ["Tokens", num(t.tokens)]
    ].forEach(function (pair) {
      var cell = el("div");
      cell.appendChild(el("dt", null, pair[0]));
      cell.appendChild(el("dd", null, String(pair[1])));
      totalsEl.appendChild(cell);
    });
  }
  function drawText(text) {
    titleEl.textContent = "Workbench";
    metaEl.textContent = "";
    offEl.hidden = true;
    dataEl.hidden = true;
    textEl.textContent = text;
    textEl.hidden = false;
    reportSize();
  }
  // Un resultado de tools/call o de tool-result: la vista en structuredContent, o el texto si es un error.
  function show(result) {
    var structured = result && result.structuredContent;
    if (result && result.isError) {
      drawText(textOf(result) || "Could not read the workbench.");
      return;
    }
    if (!structured || typeof structured !== "object") {
      drawText(textOf(result) || "No workbench data.");
      return;
    }
    textEl.hidden = true;
    titleEl.textContent = "Workbench";
    metaEl.textContent = "Last " + num(structured.days) + " days";
    if (structured.disabled) {
      dataEl.hidden = true;
      offEl.hidden = false;
      offEl.textContent = textOf(result) || "The workbench is off. Set workbench.enabled to true in the apex config.";
      reportSize();
      return;
    }
    offEl.hidden = true;
    dataEl.hidden = false;
    drawTotals(structured.totals);
    list(modelsEl, structured.models, "No model usage yet.", function (m) {
      var li = el("li");
      li.appendChild(el("div", null, (m.model || "?") + " " + (m.variant || "")));
      li.appendChild(el("div", "sub", num(m.steps) + " steps · $" + num(m.costUSD)));
      return li;
    });
    list(toolsEl, structured.tools, "No tool calls yet.", function (t) {
      var li = el("li");
      li.appendChild(el("div", null, t.tool || "?"));
      li.appendChild(el("div", "sub", num(t.calls) + " calls · " + num(t.errors) + " errors"));
      return li;
    });
    var f = structured.failures;
    failSummaryEl.textContent = f ? num(f.failures) + " of " + num(f.calls) + " calls failed (" + num(f.policy) + " policy)" : "";
    list(clustersEl, f && f.clusters, "No failure clusters.", function (c) {
      var li = el("li");
      li.appendChild(el("div", null, (c.key || "?") + " (" + (c.cls || "?") + ") · " + num(c.n)));
      li.appendChild(el("div", "sample", (c.sample && c.sample.msg60) || ""));
      return li;
    });
    var s = structured.stuck;
    stuckSummaryEl.textContent = s ? "Watcher " + (s.mode || "off") + " · " + ((s.sessions || []).length) + " stuck" : "";
    list(stuckEl, s && s.sessions, "No stuck sessions.", function (x) {
      var li = el("li");
      li.appendChild(el("div", null, (x.agent || "?") + " · " + (x.signal || "?")));
      li.appendChild(el("div", "sub", "next: " + (x.next || "?")));
      return li;
    });
    var errors = structured.errors || {};
    errorsEl.textContent = Object.keys(errors).map(function (name) {
      return name + " failed: " + errors[name];
    }).join(" · ");
    reportSize();
  }
  function textOf(result) {
    return (result && result.content ? result.content : [])
      .filter(function (part) { return part && part.type === "text"; })
      .map(function (part) { return part.text; })
      .join(" ");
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
    request("tools/call", { name: "workbench_refresh", arguments: {} }, 300000)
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

  request("ui/initialize", { protocolVersion: PROTOCOL, appInfo: { name: "apex-workbench", version: "1.0.0" }, appCapabilities: {} }, 15000)
    .then(function (result) {
      applyHostContext(result.hostContext);
      notify("ui/notifications/initialized", {});
      refreshEl.disabled = false;
    })
    .catch(function () {
      setStatus("Could not connect to the host.", true);
    });
  if (typeof ResizeObserver === "function") new ResizeObserver(reportSize).observe(document.body);
  reportSize();
})();
</script>
</body>
</html>
`;
