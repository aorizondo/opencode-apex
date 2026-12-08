/**
 * Panel del plan (daemon/panel.ts): token firmado, lista blanca del proxy y render de la
 * página. Puro: el proxy real necesita un servidor de OpenCode vivo y no se prueba aquí.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { panelToken, verifyPanelToken, panelRpc, panelRpcPath, panelPage, PANEL_CSP } = await import(`${APEX}/daemon/panel.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const SECRET = "a".repeat(64)
const ID = "pan_abc123def456"
const NOW = 1_800_000_000_000

console.log("panel: token firmado")
{
  const forever = panelToken(SECRET, ID, null)
  check("token sin caducidad: id.0.firma", forever.startsWith(`${ID}.0.`) && forever.split(".").length === 3, forever)
  check("token sin caducidad, válido siempre", verifyPanelToken(SECRET, forever, NOW + 10 ** 12).ok)

  const expiresAt = NOW + 60_000
  const token = panelToken(SECRET, ID, expiresAt)
  check("token válido antes de caducar", verifyPanelToken(SECRET, token, NOW).ok)
  const verdict = verifyPanelToken(SECRET, token, expiresAt)
  check("token caducado → expired", !verdict.ok && verdict.reason === "expired", verdict)

  const [, , sig] = token.split(".")
  const flipped = sig!.slice(0, -1) + (sig!.endsWith("0") ? "1" : "0")
  const tampered = verifyPanelToken(SECRET, `${ID}.${expiresAt}.${flipped}`, NOW)
  check("firma manipulada → bad token", !tampered.ok && tampered.reason === "bad token", tampered)

  const later = verifyPanelToken(SECRET, `${ID}.${expiresAt + 3_600_000}.${sig}`, NOW)
  check("caducidad manipulada → bad token (la firma cubre la fecha)", !later.ok && later.reason === "bad token", later)

  const other = verifyPanelToken("b".repeat(64), token, NOW)
  check("otro secreto → bad token", !other.ok && other.reason === "bad token", other)

  check("token mal formado", !verifyPanelToken(SECRET, "no-es-un-token", NOW).ok)
  check("exp no numérica → malformado", !verifyPanelToken(SECRET, `${ID}.abc.${sig}`, NOW).ok)
}

console.log("panel: lista blanca del proxy")
{
  check("apex/ping permitido", panelRpc("apex", "ping") !== null)
  check("apex-ui/plan.get permitido", panelRpc("apex-ui", "plan.get") !== null)
  check("apex-ui/forms.pending permitido", panelRpc("apex-ui", "forms.pending") !== null)
  check("otro método del mismo namespace → 403", panelRpc("apex", "tools.run") === null)
  check("método de escritura → 403", panelRpc("apex-ui", "forms.submit") === null)
  check("namespace desconocido → 403", panelRpc("opencode", "plan.get") === null)
  check("claves del prototipo no cuentan", panelRpc("constructor", "toString") === null && panelRpc("__proto__", "x") === null)

  const planInput = panelRpc("apex-ui", "plan.get")!("ses_root")
  check("plan.get usa el sessionID de la entrada", JSON.stringify(planInput) === JSON.stringify({ sessionID: "ses_root" }), planInput)
  const pingInput = panelRpc("apex", "ping")!("ses_root")
  check("ping no lleva el sessionID del navegador", !("sessionID" in pingInput), pingInput)

  const path = panelRpcPath("apex-ui", "plan.get", "/proyecto con espacios")
  check("ruta RPC con namespace y directorio codificado", path === "/api/rpc/apex-ui/plan.get?location%5Bdirectory%5D=%2Fproyecto%20con%20espacios", path)
}

console.log("panel: página")
{
  const token = panelToken(SECRET, ID, null)
  const html = panelPage(token)
  check("tabla de pasos", html.includes('<table id="steps">'))
  check("botón actualizar", html.includes('id="refresh"'))
  check("botón ping", html.includes('id="ping"'))
  check("BASE apunta al propio panel", html.includes(`var BASE = "/panel/${token}";`))
  check("sin marcador sin sustituir", !html.includes("__BASE__"))
  check("CSP sin red externa", PANEL_CSP.includes("connect-src 'self'") && !PANEL_CSP.includes("http"))
  check("sin CORS: no llama a otros orígenes", !/fetch\(\s*['"]https?:/.test(html))
}

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
