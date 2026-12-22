/**
 * UI presence (core/ui-presence.ts): input validation of `ui.presence`, TTL and pruning, the first-report log line,
 * and the per-session view that core/cred-ui.ts reads. Pure: no server, no clock (`now` is passed in).
 * Ejecutar: bun test/ui-presence.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createUiPresence, parsePresence, PRESENCE_TTL_MS, PRESENCE_KEEP_MS } = await import(`${APEX}/core/ui-presence.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const NOW = 1_800_000_000_000
const base = { client: "desktop", instance: "desktop-a1", sessionID: "ses_1", focused: true, activeAt: NOW }

console.log("\n[validación de ui.presence]")
{
  const ok = parsePresence(base, NOW)
  check("un reporte válido se acepta", !("error" in ok) && ok.client === "desktop" && ok.sessionID === "ses_1")
  check("el cliente web y tui se aceptan", !("error" in parsePresence({ ...base, client: "web" }, NOW)) && !("error" in parsePresence({ ...base, client: "tui" }, NOW)))
  check("un cliente desconocido se rechaza", "error" in parsePresence({ ...base, client: "phone" }, NOW))
  check("una instancia con espacios se rechaza", "error" in parsePresence({ ...base, instance: "a b" }, NOW))
  check("una instancia vacía o demasiado larga se rechaza", "error" in parsePresence({ ...base, instance: "" }, NOW) && "error" in parsePresence({ ...base, instance: "a".repeat(65) }, NOW))
  check("un sessionID con caracteres de control se rechaza", "error" in parsePresence({ ...base, sessionID: "ses\u0007x" }, NOW))
  check("un sessionID demasiado largo se rechaza", "error" in parsePresence({ ...base, sessionID: "s".repeat(129) }, NOW))
  check("un directory demasiado largo se rechaza", "error" in parsePresence({ ...base, directory: "d".repeat(1025) }, NOW))
  check("focused no booleano se rechaza", "error" in parsePresence({ ...base, focused: "yes" }, NOW))
  check("activeAt no numérico se rechaza", "error" in parsePresence({ ...base, activeAt: "now" }, NOW))
  check("un activeAt futuro se recorta a now", !("error" in parsePresence({ ...base, activeAt: NOW + 3_600_000 }, NOW)) && (parsePresence({ ...base, activeAt: NOW + 3_600_000 }, NOW) as any).activeAt === NOW)
  check("sin sessionID el reporte se acepta (home o ajustes)", !("error" in parsePresence({ client: "tui", instance: "tui-1", focused: false, activeAt: NOW }, NOW)))
  check("una entrada no objeto se rechaza", "error" in parsePresence("desktop", NOW) && "error" in parsePresence(null, NOW))
}

console.log("\n[vistas por sesión, TTL y caducidad]")
{
  const logged: string[] = []
  const store = createUiPresence({ onAttach: (client: string, instance: string) => logged.push(`${client}:${instance}`) })
  store.report(parsePresence(base, NOW) as any, NOW)
  store.report(parsePresence({ ...base, activeAt: NOW }, NOW) as any, NOW + 1_000)
  check("la primera vez de una instancia se registra una sola vez", logged.length === 1 && logged[0] === "desktop:desktop-a1", logged)

  const views = store.viewers("ses_1", NOW + 1_000)
  check("viewers devuelve la instancia que muestra la sesión", views.length === 1 && views[0].focused === true && views[0].fresh === true, views)
  check("viewers no devuelve otra sesión", store.viewers("ses_2", NOW).length === 0)

  const stale = store.viewers("ses_1", NOW + 1_000 + PRESENCE_TTL_MS + 1)
  check("tras el TTL el reporte sigue visible pero no fresco", stale.length === 1 && stale[0].fresh === false, stale)

  const gone = store.viewers("ses_1", NOW + 1_000 + PRESENCE_KEEP_MS + 1)
  check("tras KEEP_MS el reporte se borra", gone.length === 0 && store.size() === 0)

  store.report(parsePresence({ ...base, instance: "desktop-b2" }, NOW) as any, NOW)
  store.report(parsePresence({ ...base, instance: "desktop-b2", focused: false }, NOW + 500) as any, NOW + 500)
  check("la misma instancia actualiza su reporte sin duplicarse", store.viewers("ses_1", NOW + 600).length === 1 && store.viewers("ses_1", NOW + 600)[0].focused === false)
  check("una instancia que vuelve tras caducar se registra otra vez", logged.length === 2, logged)
}

console.log("\n[tope de instancias]")
{
  const store = createUiPresence()
  for (let i = 0; i < 300; i++) store.report(parsePresence({ ...base, instance: `tui-${i}`, sessionID: `ses_${i}` }, NOW + i) as any, NOW + i)
  check("no guarda más de 256 instancias", store.size() <= 256, store.size())
  check("olvida las más antiguas", store.viewers("ses_0", NOW + 300).length === 0 && store.viewers("ses_299", NOW + 300).length === 1)
}

console.log("\n[un onAttach que falla no impide el reporte]")
{
  const store = createUiPresence({ onAttach: () => { throw new Error("log down") } })
  store.report(parsePresence(base, NOW) as any, NOW)
  check("el reporte se guarda aunque el log falle", store.viewers("ses_1", NOW).length === 1)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
