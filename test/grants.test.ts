/**
 * Permisos dinámicos (core/grants.ts): derivación estrecha, cobertura, store por proyecto, hook
 * (ask → allow; nunca deny, ask forzado, comando opaco ni sesiones advisor/memoria), altas desde
 * el bus (una vez / siempre / rechazar; el bus es global y solo una instancia da el alta) y
 * símbolos/rutas reales en un directorio temporal.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const grants = await import(`${APEX}/core/grants.ts`)
const { setClassifier } = await import(`${APEX}/core/risk-mark.ts`)
const forced = await import(`${APEX}/core/forced-ask.ts`)
const { defaultGrantsConfig, loadApexConfig } = await import(`${APEX}/core/config.ts`)
const { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

const REPO = "/work/repo"
const rootOf = (dir: string) => (dir === REPO || dir.startsWith(`${REPO}/`) ? REPO : undefined)
const paths = grants.defaultGrantPaths(REPO, { XDG_CACHE_HOME: "/data/.cache" } as NodeJS.ProcessEnv, "/home/u", rootOf, () => undefined)
const derive = (action: string, resource: string) => grants.derivePattern(action, resource, paths)
const DAY = 24 * 60 * 60 * 1000
const OPTS = { ttlDays: 14, maxPerProject: 200 }
const NOW = Date.UTC(2026, 11, 9)

const base = mkdtempSync(join(tmpdir(), "apex-grants-test-"))
const scratch = mkdtempSync(join(tmpdir(), "apex-grants-scratch-"))

console.log("derivePattern · shell: lo seguro")
check("lectura sin metacaracteres → <cmd> *", derive("shell", "ls -la /x") === "ls *")
check("git de solo lectura → git <sub> *", derive("shell", "git status") === "git status *")
check("git log con opción whitelisted → git log *", derive("shell", "git log --oneline -5") === "git log *")
check("redirección inocua se ignora", derive("shell", "echo hi 2>/dev/null") === "echo *")
check("cd sin argumentos raros → cd *", derive("shell", "cd /work/repo") === "cd *")
check("find sin escritura ya es exacto (no está en la lista)", derive("shell", "find . -name x") === "find . -name x")
check("sort sin salida ya es exacto", derive("shell", "sort file.txt") === "sort file.txt")

console.log("derivePattern · shell: destructivos")
check("rm → nada", derive("shell", "rm -rf /x") === undefined)
check("git push → nada", derive("shell", "git push origin main") === undefined)
check("find -delete → nada", derive("shell", "find . -delete") === undefined)
check("curl POST → nada", derive("shell", "curl -X POST http://x") === undefined)
check("env envuelve rm → nada", derive("shell", "env rm x") === undefined)
check("sudo → nada", derive("shell", "sudo ls") === undefined)
check("destructivo dentro de $( ) → nada", derive("shell", "ls $(rm -rf x)") === undefined)
check("bloque con una línea destructiva → nada", derive("shell", "ls\nrm -rf x") === undefined)
check("docker system → nada", derive("shell", "docker system prune") === undefined)
check("chmod -R → nada", derive("shell", "chmod -R 777 x") === undefined)
check("npm publish → nada", derive("shell", "npm publish") === undefined)
check("comodín en el comando → nada", derive("shell", "ls *.ts") === undefined)

console.log("derivePattern · shell: bypass de B1 (generalizar) → exacto o nada")
check("rg --pre sh → exacto (rg no está en la lista)", derive("shell", "rg --pre sh x .") === "rg --pre sh x .")
check("git grep → exacto", derive("shell", "git grep -Orm -l .") === "git grep -Orm -l .")
check("sort --compress-program → exacto", derive("shell", "sort -S1 --compress-program=sh f") === "sort -S1 --compress-program=sh f")
check("sort --o=$F → exacto", derive("shell", "sort --o=$F") === "sort --o=$F")
check("git log --outp=$F → exacto", derive("shell", "git log --outp=$F") === "git log --outp=$F")
check("find \"-exec\" rm → nada (las comillas no esconden el destructivo)", derive("shell", 'find . "-exec" rm {} +') === undefined)
check("find -dele''te → nada (se quitan comillas)", derive("shell", "find . -dele''te") === undefined)
check("sort \"-o\" → exacto", derive("shell", 'sort "-o" F') === 'sort "-o" F')
check("git log --ext-diff → exacto", derive("shell", "git log --ext-diff -p") === "git log --ext-diff -p")
check("git diff --textconv → exacto", derive("shell", "git diff --textconv x") === "git diff --textconv x")
check("git --output → exacto", derive("shell", "git log --output=x") === "git log --output=x")
check("git con opción global → exacto", derive("shell", "git -C /x log") === "git -C /x log")
check("pipe a un shell → nada", derive("shell", "cat a | sh") === undefined)
check("pipe a un comando normal → exacto", derive("shell", "cat a | wc") === "cat a | wc")
check("ruta de binario propia no es «ls»", derive("shell", "/tmp/x/ls a") === "/tmp/x/ls a")
check("ruta con ~ → exacto", derive("shell", "ls ~/x") === "ls ~/x")
check("comillas en argumento → exacto", derive("shell", "grep 'a b' f") === "grep 'a b' f")

console.log("derivePattern · shell: bypass de B2 (redirección)")
check("echo >&1x no es inocuo", derive("shell", "echo x >&1x") === "echo x >&1x")
check("echo >/dev/nullx no es inocuo", derive("shell", "echo x >/dev/nullx") === "echo x >/dev/nullx")
check("echo > fichero → exacto", derive("shell", "echo x > out") === "echo x > out")

console.log("derivePattern · shell: ofuscados (S1)")
check("\\rm → nada", derive("shell", "\\rm x") === undefined)
check("\"rm\" → nada", derive("shell", '"rm" x') === undefined)
check("r''m → nada", derive("shell", "r''m x") === undefined)
check("busybox rm → nada", derive("shell", "busybox rm x") === undefined)
check("rm${IFS}-rf → nada", derive("shell", "rm${IFS}-rf${IFS}x") === undefined)
check("{ rm → nada", derive("shell", "{ rm x; }") === undefined)
check("! rm → nada", derive("shell", "! rm x") === undefined)
check("then rm → nada", derive("shell", "then rm x") === undefined)
check("bash -c → nada", derive("shell", "bash -c 'x'") === undefined)
check("sh -c → nada", derive("shell", "sh -c x") === undefined)
check("comando con $ → nada", derive("shell", "$CMD x") === undefined)

console.log("derivePattern · secretos")
check("cat .env → exacto", derive("shell", "cat .env") === "cat .env")
check("cat id_rsa → exacto", derive("shell", "cat id_rsa") === "cat id_rsa")
check("ls credentials.json → exacto", derive("shell", "ls credentials.json") === "ls credentials.json")
check("edit .env → nada", derive("edit", `${REPO}/.env`) === undefined)
check("edit key.pem → nada", derive("edit", `${REPO}/key.pem`) === undefined)
check("edit .git/config → nada", derive("edit", `${REPO}/.git/config`) === undefined)

console.log("derivePattern · rutas")
check("external de un subdir → raíz del repo", derive("external_directory", "/work/repo/src/*") === "/work/repo/*")
check("sin raíz de repo → el directorio exacto", derive("external_directory", "/work/other/deep/*") === "/work/other/deep/*")
check(".git → nada", derive("external_directory", "/work/repo/.git/hooks/*") === undefined)
check("/etc → nada", derive("external_directory", "/etc/*") === undefined)
check("primer nivel → nada", derive("external_directory", "/tmp/*") === undefined)
check("/ → nada", derive("external_directory", "/*") === undefined)
check("HOME → nada", derive("external_directory", "/home/u/*") === undefined)
check("padre del HOME → nada", derive("external_directory", "/home/*") === undefined)
check("caché de OpenCode → nada", derive("external_directory", "/data/.cache/opencode/npm/x/*") === undefined)
check("directorio que contiene la caché → nada", derive("external_directory", "/data/.cache/*") === undefined)
check("'..' → nada", derive("external_directory", "/work/repo/a/../../etc/*") === undefined)
check("comodín en medio → nada", derive("external_directory", "/work/*/x/*") === undefined)
check("resource «*» → nada", derive("external_directory", "*") === undefined)
check("edit de un fichero → el fichero exacto", derive("edit", "/work/repo/src/a.ts") === "/work/repo/src/a.ts")
check("read relativo → el fichero exacto (cwd del plugin)", derive("read", "src/a.ts") === "/work/repo/src/a.ts")
check("read con '..' → nada", derive("read", "../x") === undefined)
check("edit con comodín → nada", derive("edit", "/work/repo/*.ts") === undefined)
check("webfetch → origen", derive("webfetch", "https://api.x.com/a?b=1") === "https://api.x.com/*")
check("webfetch file: → nada", derive("webfetch", "file:///etc/passwd") === undefined)
check("webfetch loopback → URL exacta", derive("webfetch", "http://localhost:8080/x") === "http://localhost:8080/x")
check("webfetch RFC1918 → URL exacta", derive("webfetch", "http://10.1.2.3/a") === "http://10.1.2.3/a")
check("webfetch link-local → URL exacta", derive("webfetch", "http://169.254.169.254/latest") === "http://169.254.169.254/latest")
check("webfetch IPv6 loopback → URL exacta", derive("webfetch", "http://[::1]:9/x") === "http://[::1]:9/x")
check("webfetch host .internal → URL exacta", derive("webfetch", "https://svc.internal/a") === "https://svc.internal/a")
check("webfetch host público → origen", derive("webfetch", "https://example.com/a") === "https://example.com/*")
check("isLocalHost: una IP privada sí", grants.isLocalHost("172.20.0.1"))
check("isLocalHost: un dominio público no", !grants.isLocalHost("example.com"))

console.log("derivePattern · acciones no concedibles (B3)")
check("tool MCP con resource * → nada", derive("mcp__x__tool", "*") === undefined)
check("MCP con resource exacto → nada", derive("mcp__x__tool", "tool:x") === undefined)
check("task con resource * → nada", derive("task", "*") === undefined)
check("skill → nada", derive("skill", "x") === undefined)
check("apex_advisor_decide → nada", derive("apex_advisor_decide", "x") === undefined)
check("question → nada", derive("question", "x") === undefined)
check("doom_loop → nada", derive("doom_loop", "x") === undefined)

console.log("rutas por sesión y compartidas (S6)")
{
  const shared = { ...paths, rootOf: (dir: string) => (dir.startsWith("/srv/shared/") ? "/srv/shared" : undefined) }
  const inSession = grants.withSession(shared, "/srv/shared/proj")
  check("raíz compartida ancestro de la sesión → directorio exacto", grants.derivePattern("external_directory", "/srv/shared/other/x/*", inSession) === "/srv/shared/other/x/*")
  check("sin sesión, la raíz compartida sí vale", grants.derivePattern("external_directory", "/srv/shared/other/x/*", shared) === "/srv/shared/*")
  const sessionRoot = grants.withSession({ ...paths, rootOf: () => REPO }, REPO)
  check("la raíz es el propio directorio de la sesión → exacto", grants.derivePattern("external_directory", `${REPO}/src/*`, sessionRoot) === `${REPO}/src/*`)
}

console.log("símbolos y rutas reales")
{
  const proj = join(scratch, "proj")
  mkdirSync(join(proj, "src"), { recursive: true })
  writeFileSync(join(proj, "src", "a.ts"), "x")
  symlinkSync("/etc", join(proj, "link"))
  symlinkSync("/nonexistent-apex-test-xyz/file", join(proj, "dang"))
  const real = grants.defaultGrantPaths(proj, {}, "/home/u", (dir: string) => (dir.startsWith(proj) ? proj : undefined), grants.realpathSafe)
  check("enlace a un dir sensible: no se concede por la carpeta", grants.derivePattern("external_directory", `${proj}/link/*`, real) === undefined)
  check("fichero dentro de ese enlace: nada", grants.derivePattern("edit", `${proj}/link/passwd`, real) === undefined)
  check("enlace colgado: nada", grants.derivePattern("edit", `${proj}/dang`, real) === undefined)
  check("fichero normal del proyecto: sí", grants.derivePattern("edit", `${proj}/src/a.ts`, real) === `${proj}/src/a.ts`)
  check("raíz del repo real con .git simulado", grants.derivePattern("external_directory", `${proj}/src/*`, real) === `${proj}/*`)
  const cover = { id: "s1", action: "external_directory", pattern: `${proj}/*`, source: "user", createdAt: 0, lastUsedAt: 0, expiresAt: NOW + DAY, hits: 0 }
  check("una raíz concedida no cubre un enlace hacia /etc", !grants.covers(cover, "external_directory", `${proj}/link/*`, real))
  check("una raíz concedida sí cubre su subdirectorio", grants.covers(cover, "external_directory", `${proj}/src/*`, real))
}

console.log("cobertura")
const repoGrant = { id: "g1", action: "external_directory", pattern: "/work/repo/*", source: "user", createdAt: 0, lastUsedAt: 0, expiresAt: NOW + DAY, hits: 0 }
check("cubre un subdir del repo", grants.covers(repoGrant, "external_directory", "/work/repo/src/*", paths))
check("un prefijo parecido no", !grants.covers(repoGrant, "external_directory", "/work/repo2/x/*", paths))
check("no cubre .git", !grants.covers(repoGrant, "external_directory", "/work/repo/.git/*", paths))
check("cobertura parcial → no allow", !grants.allCovered([repoGrant], "external_directory", ["/work/repo/a/*", "/etc/*"], paths))
check("cobertura total → allow", grants.allCovered([repoGrant], "external_directory", ["/work/repo/a/*", "/work/repo/b/*"], paths))
const lsGrant = { ...repoGrant, id: "g2", action: "shell", pattern: "ls *" }
check("grant «ls *» cubre «ls -la»", grants.covers(lsGrant, "shell", "ls -la", paths))
check("grant «ls *» no cubre «ls $(rm x)»", !grants.covers(lsGrant, "shell", "ls $(rm x)", paths))
const gitGrant = { ...repoGrant, id: "g4", action: "shell", pattern: "git status *" }
check("grant «git status *» cubre «git status -s»", grants.covers(gitGrant, "shell", "git status -s", paths))
const fileGrant = { ...repoGrant, id: "g5", action: "edit", pattern: "/work/repo/src/a.ts" }
check("un grant de edit cubre ese fichero", grants.covers(fileGrant, "edit", "/work/repo/src/a.ts", paths))
check("un grant de edit no cubre otro fichero del mismo dir", !grants.covers(fileGrant, "edit", "/work/repo/src/b.ts", paths))
check("un grant de edit no cubre read", !grants.covers({ ...fileGrant, action: "edit" }, "read", "/work/repo/src/a.ts", paths))

console.log("altas desde una sola vez (grantsFromOnce)")
check("una vez con una acción no concedible → nada", grants.grantsFromOnce("task", ["*"], paths, { source: "user" }) === undefined)
check("comando opaco → nada", grants.grantsFromOnce("shell", ["ls -la"], paths, { source: "user", opaque: true }) === undefined)
check("alta del advisor: source advisor", grants.grantsFromOnce("edit", ["/work/repo/adv.ts"], paths, { source: "advisor" })?.[0]?.source === "advisor")

console.log("store")
function candidate(action: string, pattern: string): { action: string; pattern: string; source: "user" } {
  return { action, pattern, source: "user" }
}
{
  const list = grants.addGrants([], [candidate("external_directory", "/work/repo/*")], NOW, OPTS)
  check("alta: una entrada", list.length === 1)
  check("alta: caduca en ttlDays", list[0]?.expiresAt === NOW + 14 * DAY)
  const again = grants.addGrants(list, [candidate("external_directory", "/work/repo/*")], NOW + DAY, OPTS)
  check("sin duplicados por (acción, patrón, métodos)", again.length === 1)
  check("un duplicado solo alarga la caducidad", again[0]?.expiresAt === NOW + DAY + 14 * DAY)
  const touched = grants.touchGrant({ ...list[0] }, NOW + 5 * DAY, 14)
  check("caducidad deslizante: el uso la alarga", touched.expiresAt === NOW + 19 * DAY && touched.hits === 1)
  const forever = grants.addGrants([], [candidate("external_directory", "/work/forever/*")], NOW, { ttlDays: 0, maxPerProject: 10 })
  check("ttl 0 → sin caducidad", forever[0]?.expiresAt === grants.NO_EXPIRY)
  // What the advisor allowed: 24 h from its creation, whatever the ttl, and using it changes nothing.
  const adv = (action = "external_directory", pattern = "/work/adv/*") => ({ action, pattern, source: "advisor" as const })
  const HOUR = 60 * 60 * 1000
  const allowed = grants.addGrants([], [adv()], NOW, OPTS)
  check("advisor grant: ends 24 h after its creation", allowed[0]?.expiresAt === NOW + DAY)
  check("advisor grant: 24 h with no expiry configured too", grants.addGrants([], [adv()], NOW, { ttlDays: 0, maxPerProject: 10 })[0]?.expiresAt === NOW + DAY)
  const used = grants.touchGrant({ ...allowed[0] }, NOW + 23 * HOUR, 14)
  check("advisor grant: using it does not extend it", used.expiresAt === NOW + DAY && used.hits === 1)
  check("advisor grant: gone after 24 h, used or not", grants.liveGrants([used], NOW + 25 * HOUR, 14).length === 0 && grants.liveGrants([used], NOW + 23 * HOUR, 14).length === 1)
  check("advisor grant: a new allow while it lives does not extend it", grants.addGrants(allowed, [adv()], NOW + 23 * HOUR, OPTS)[0]?.expiresAt === NOW + DAY)
  check("advisor grant stored by an older version (14 days): ends 24 h after its creation", grants.liveGrants([{ ...allowed[0], expiresAt: NOW + 14 * DAY }], NOW + 25 * HOUR, 14).length === 0)
  const taken = grants.addGrants(allowed, [candidate("external_directory", "/work/adv/*")], NOW + HOUR, OPTS)
  check("the person's approval replaces the advisor's grant", taken.length === 1 && taken[0]?.source === "user" && taken[0]?.expiresAt === NOW + HOUR + 14 * DAY)
  check("an advisor allow never extends the person's grant", grants.addGrants(list, [adv("external_directory", "/work/repo/*")], NOW + DAY, OPTS)[0]?.expiresAt === NOW + 14 * DAY)
  check("sin caducidad sigue viva años después", grants.liveGrants(forever, NOW + 3650 * DAY).length === 1)
  check("caducado → fuera", grants.liveGrants(list, NOW + 15 * DAY).length === 0)
  const capped = grants.liveGrants(forever, NOW, 14)
  check("al leer con ttl 14, un NO_EXPIRY se limita", capped[0]?.expiresAt === NOW + 14 * DAY)
}
{
  const many = [1, 2, 3].map((n) => candidate("external_directory", `/work/r${n}/*`))
  let list = grants.addGrants([], many, NOW, { ttlDays: 14, maxPerProject: 10 })
  list = list.map((g: any, i: number) => ({ ...g, hits: [5, 0, 9][i] ?? 0 }))
  const capped = grants.capGrants(list, 2)
  check("tope: expulsa el menos usado", capped.length === 2 && !capped.some((g: any) => g.pattern === "/work/r2/*"))
}
{
  const list = grants.addGrants([], [candidate("edit", "/work/repo/a.ts"), candidate("edit", "/work/b.ts")], NOW, OPTS)
  const target = list[0]!
  const { next, removed } = grants.revokeGrant(list, target.id.slice(0, 8))
  check("revocar por prefijo quita uno", next.length === 1 && removed?.id === target.id)
  check("prefijo vacío no revoca nada", grants.revokeGrant(list, "").next.length === 2)
}
{
  const file = grants.grantsFile("project:store", base)
  const saved = grants.mutateGrantFile(file, "project:store", (list: any[], now: number) => grants.addGrants(list, [candidate("edit", "/work/repo/a.ts")], now, OPTS), NOW)
  const read = grants.readGrantFile(file)
  check("fichero: ida y vuelta", saved?.length === 1 && read.grants.length === 1 && read.project === "project:store")
  check("fichero: bajo el directorio de estado de apex", file.startsWith(join(base, "apex", "grants")))
}
{
  const file = grants.grantsFile("project:locked", base)
  mkdirSync(`${file}.lock`, { recursive: true })
  const result = grants.mutateGrantFile(file, "project:locked", (list: any[]) => grants.addGrants(list, [candidate("edit", "/work/x.ts")], NOW, OPTS), NOW, 50)
  check("bloqueo ocupado → no se escribe", result === undefined && !existsSync(file))
  rmSync(`${file}.lock`, { recursive: true, force: true })
}

console.log("proyecto: projectID global y sin id")
check("projectID «global» → clave por directorio", grants.projectKeyFromInfo({ projectID: "global", directory: "/work/x" }, "/fb").key === "/work/x")
check("projectID real → project:<id>", grants.projectKeyFromInfo({ projectID: "abc", directory: "/work/x" }, "/fb").key === "project:abc")
check("sin projectID → clave por directorio", grants.projectKeyFromInfo({ directory: "/work/y" }, "/fb").key === "/work/y")
check("sin directorio → el del plugin", grants.projectKeyFromInfo({}, "/fb").directory === "/fb")

console.log("hook permission.evaluate")
const storeRoot = grants.grantsDirectory(base)
const PROJECT = "project:hook"
const hookFile = grants.grantsFile(PROJECT, base)
grants.mutateGrantFile(hookFile, PROJECT, (list: any[], now: number) =>
  grants.addGrants(list, [candidate("external_directory", "/work/repo/*"), candidate("edit", "/work/repo/one.ts")], now, OPTS),
)
const hookOpts = { paths, storeRoots: [storeRoot], sessionFor: async () => ({ key: PROJECT, directory: REPO }), ttlDays: 14, base, profile: { enabled: false, allow: [] } }
const no = async () => false
const yes = async () => true
const ev = (effect: "ask" | "allow" | "deny", resources: string[], action = "external_directory", metadata?: Record<string, unknown>) =>
  ({ sessionID: "ses_h", action, resources, effect, ...(metadata ? { metadata } : {}) }) as any
{
  const e = ev("deny", ["/work/repo/a/*"])
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("deny intacto", e.effect === "deny")
}
{
  const e = ev("ask", ["/work/repo/a/*"])
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("ask cubierto → allow", e.effect === "allow")
}
{
  const e = ev("ask", ["/work/repo/a/*", "/etc/*"])
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("ask parcial → sigue ask", e.effect === "ask")
}
{
  const e = ev("ask", ["/work/repo/one.ts"], "edit")
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("edit de un fichero concedido → allow", e.effect === "allow")
}
{
  const e = ev("ask", ["/work/repo/a/*"])
  forced.markForcedAsk(e)
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("ask forzado por el guard → sigue ask", e.effect === "ask")
}
{
  const e = ev("ask", ["/work/repo/a/*"], "external_directory", { reason: "opaque" })
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("comando opaco (metadata.reason) → sigue ask, con guard en report", e.effect === "ask")
}
{
  const e = ev("ask", ["/work/repo/a/*"])
  await grants.evaluateWithGrants(e, hookOpts, () => true, no)
  check("sesión advisor ignorada", e.effect === "ask")
}
{
  const e = ev("ask", ["/work/repo/a/*"])
  await grants.evaluateWithGrants(e, hookOpts, () => false, yes)
  check("copia de memoria ignorada", e.effect === "ask")
}
{
  const e = ev("allow", [`${storeRoot}/abc.json`], "edit")
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("escritura del store por agente → deny", e.effect === "deny")
}
{
  const e = ev("ask", ["cat ~/.local/state/opencode/apex/grants/x.json"], "shell")
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("shell que toca apex/grants bajo ~/.local/state → deny", e.effect === "deny")
}
{
  const e = ev("ask", ["cat $XDG_STATE_HOME/opencode/apex/x"], "shell")
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("shell con $XDG_STATE_HOME → deny", e.effect === "deny")
}
{
  const e = ev("ask", ["/work/apex/grants/x.ts"], "edit")
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("ruta con apex/grants → deny", e.effect === "deny")
}

console.log("altas desde el bus")
const bus = (directory: string, fromUser = true) => ({
  directory,
  fromUser,
  ttlDays: 14,
  maxPerProject: 200,
  paths,
  sessionFor: async () => ({ key: "project:bus", directory: REPO }),
  base,
})
const asked = (id: string, action: string, resources: string[], directory = REPO, metadata?: Record<string, unknown>) => ({
  type: "permission.asked",
  location: { directory },
  data: { id, sessionID: "ses_bus", action, resources, ...(metadata ? { metadata } : {}) },
})
const replied = (requestID: string, reply: string, directory = REPO) => ({
  type: "permission.replied",
  location: { directory },
  data: { sessionID: "ses_bus", requestID, reply },
})
const busFile = grants.grantsFile("project:bus", base)
const countBus = () => grants.readGrantFile(busFile).grants.length
const resetBus = () => rmSync(busFile, { force: true })

{
  const a = bus(REPO)
  const b = bus(REPO)
  resetBus()
  await grants.handlePermissionEvent(asked("req-one", "edit", ["/work/repo/src/a.ts"]), a)
  await grants.handlePermissionEvent(asked("req-one", "edit", ["/work/repo/src/a.ts"]), b)
  await grants.handlePermissionEvent(replied("req-one", "once"), a)
  await grants.handlePermissionEvent(replied("req-one", "once"), b)
  check("dos instancias con el mismo replied → un solo alta", countBus() === 1)
}
{
  const a = bus(REPO)
  resetBus()
  await grants.handlePermissionEvent(asked("req-always", "edit", ["/work/repo/x.ts"]), a)
  await grants.handlePermissionEvent(replied("req-always", "always"), a)
  check("«siempre» crea el grant estrecho (igual que «una vez»)", countBus() === 1)
  await grants.handlePermissionEvent(asked("req-reject", "edit", ["/work/repo/y.ts"]), a)
  await grants.handlePermissionEvent(replied("req-reject", "reject"), a)
  check("«rechazar» no crea grant", countBus() === 1)
}
{
  const a = bus(REPO)
  resetBus()
  await grants.handlePermissionEvent(asked("req-shell", "shell", ["rm -rf /work/repo/x"]), a)
  await grants.handlePermissionEvent(replied("req-shell", "once"), a)
  check("«una vez» sobre algo no concedible → nada", countBus() === 0)
}
{
  const a = bus(REPO)
  resetBus()
  await grants.handlePermissionEvent(asked("req-opaque", "edit", ["/work/repo/op.ts"], REPO, { reason: "x" }), a)
  await grants.handlePermissionEvent(replied("req-opaque", "once"), a)
  check("«una vez» sobre un comando opaco → nada", countBus() === 0)
}
{
  const a = bus(REPO)
  resetBus()
  forced.markForcedAsk({ sessionID: "ses_bus", action: "edit", resources: ["/work/repo/forced.ts"] })
  await grants.handlePermissionEvent(asked("req-forced", "edit", ["/work/repo/forced.ts"]), a)
  await grants.handlePermissionEvent(replied("req-forced", "once"), a)
  check("«una vez» sobre un ask forzado (guard o choque) → nada", countBus() === 0)
}
{
  const other = bus("/work/other")
  resetBus()
  await grants.handlePermissionEvent(asked("req-foreign", "edit", ["/work/repo/z.ts"]), other)
  await grants.handlePermissionEvent(replied("req-foreign", "once"), other)
  check("evento de otro directorio se ignora", countBus() === 0)
}
{
  const a = bus(REPO)
  await grants.handlePermissionEvent(asked("req-pending", "edit", ["/work/repo/p.ts"]), a)
  await grants.handlePermissionEvent(replied("req-pending", "once", "/work/other"), a)
  check("un replied ajeno no retira la petición", grants.takeAsked("req-pending") !== undefined)
}
{
  const a = bus(REPO, false)
  resetBus()
  await grants.handlePermissionEvent(asked("req-user-off", "edit", ["/work/repo/q.ts"]), a)
  await grants.handlePermissionEvent(replied("req-user-off", "once"), a)
  check("fromUser false → sin altas de la persona", countBus() === 0)
}
{
  check("por defecto: enabled, fromUser, fromAdvisor, 14 días, 200", (() => {
    const c = defaultGrantsConfig()
    return c.enabled && c.fromUser && c.fromAdvisor && c.ttlDays === 14 && c.maxPerProject === 200
  })())
}

console.log("endurecimiento (segunda revisión del oracle)")
check("jq ya no se generaliza", derive("shell", "jq -n env") === "jq -n env")
check("grep -r → exacto", derive("shell", "grep -r x .") === "grep -r x .")
check("grep -rn (grupo con r) → exacto", derive("shell", "grep -rn x .") === "grep -rn x .")
check("grep -nR → exacto", derive("shell", "grep -nR x .") === "grep -nR x .")
check("grep --recursive → exacto", derive("shell", "grep --recursive x .") === "grep --recursive x .")
check("grep --dereference-recursive → exacto", derive("shell", "grep --dereference-recursive x .") === "grep --dereference-recursive x .")
check("grep -d recurse → exacto", derive("shell", "grep -d recurse x .") === "grep -d recurse x .")
check("grep --directories=recurse → exacto", derive("shell", "grep --directories=recurse x .") === "grep --directories=recurse x .")
check("diff -r → exacto", derive("shell", "diff -r a b") === "diff -r a b")
check("grep sin recursión sigue siendo grep *", derive("shell", "grep -A3 x f") === "grep *")
check("diff --from-file=.env → exacto (secreto tras =)", derive("shell", "diff --from-file=.env x") === "diff --from-file=.env x")
check("grep -f.env → exacto (secreto tras la letra de opción)", derive("shell", "grep -f.env x") === "grep -f.env x")
for (const name of [".env-prod", ".envrc", ".npmrc", ".pypirc", ".git-credentials", "db.p12", "x.pfx", "x.kdbx"]) {
  check(`cat ${name} → exacto (nombre secreto)`, derive("shell", `cat ${name}`) === `cat ${name}`)
}
check("timeout -s KILL 5 rm → nada", derive("shell", "timeout -s KILL 5 rm x") === undefined)
check("env -u X rm → nada", derive("shell", "env -u X rm x") === undefined)
check("xargs -a f rm → nada", derive("shell", "xargs -a f rm") === undefined)
check("chroot /x rm → nada", derive("shell", "chroot /x rm") === undefined)
check("setsid rm → nada", derive("shell", "setsid rm x") === undefined)
check("unbuffer sh → nada", derive("shell", "unbuffer sh x") === undefined)
check("timeout con comando inocuo → exacto, no ls *", derive("shell", "timeout 5 ls") === "timeout 5 ls")
check("find -exec rm → nada", derive("shell", "find . -exec rm {} +") === undefined)
check("find -exec sh → nada", derive("shell", "find . -exec sh x ;") === undefined)
check("find -execdir rm → nada", derive("shell", "find . -execdir rm x ;") === undefined)
check("find -exec ls → exacto (no destructivo)", derive("shell", "find . -exec ls {} ;") === "find . -exec ls {} ;")
check("webfetch IPv4-mapped IPv6 loopback → URL exacta", derive("webfetch", "http://[::ffff:127.0.0.1]:4096/") === "http://[::ffff:127.0.0.1]:4096/")
check("webfetch IP pública literal → URL exacta", derive("webfetch", "http://8.8.8.8/x") === "http://8.8.8.8/x")
check("webfetch 100.64/10 → URL exacta", derive("webfetch", "http://100.64.0.1/x") === "http://100.64.0.1/x")
check("webfetch IP decimal → URL exacta", derive("webfetch", "http://2130706433/") === "http://2130706433/")
{
  const withLinks = grants.defaultGrantPaths(REPO, {}, "/home/u", rootOf, (p: string) => (p === "/home/u/.ssh" ? "/" : undefined))
  check("ruta real «/» no entra en sensible", !withLinks.sensitive.includes("/"))
  check("ruta real «/» no entra en homes", !withLinks.homes.includes("/"))
  check("con un enlace colgado, la raíz del repo sigue concedible", grants.derivePattern("external_directory", "/work/repo/src/*", withLinks) === "/work/repo/*")
}
check("session.moved de otro directorio también olvida la sesión", grants.handleSessionMoved({ type: "session.moved", data: { sessionID: "ses_m" }, location: { directory: "/otro" } }) === "ses_m")
check("otro tipo de evento → nada", grants.handleSessionMoved({ type: "permission.asked", data: { sessionID: "x" } }) === undefined)
{
  const e = ev("ask", ["grep -r x /data/.local/state/opencode/log"], "shell")
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("grep -r sobre el log de OpenCode (XDG_STATE_HOME): ask, nunca deny", e.effect === "ask")
}
{
  const e = ev("ask", ["/work/opencode-apex/grants/x.ts"], "edit")
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("opencode-apex/grants no es el store", e.effect !== "deny")
}
{
  const sid = "ses_guard"
  const e = { sessionID: sid, action: "edit", resources: ["/work/repo/guarded.ts"], effect: "ask", metadata: { reason: "x" } } as any
  await grants.evaluateWithGrants(e, hookOpts, () => false, no)
  check("guard en report con razón: sigue ask", e.effect === "ask")
  const before = countBus()
  const a = bus(REPO)
  await grants.handlePermissionEvent({ type: "permission.asked", location: { directory: REPO }, data: { id: "req-guard", sessionID: sid, action: "edit", resources: ["/work/repo/guarded.ts"] } }, a)
  await grants.handlePermissionEvent({ type: "permission.replied", location: { directory: REPO }, data: { sessionID: sid, requestID: "req-guard", reply: "once" } }, a)
  check("una vez tras un comando con razón (sin razón en asked) → nada", countBus() === before)
}

// El entorno de este servidor: XDG_DATA_HOME, XDG_CACHE_HOME y XDG_STATE_HOME fuera de $HOME.
const SERVER_ENV = { XDG_DATA_HOME: "/data/.local/share", XDG_CACHE_HOME: "/data/.cache", XDG_STATE_HOME: "/data/.local/state" }
console.log("carpetas donde escribir equivale a ejecutar (HOME=/workspace)")
{
  const ws = grants.defaultGrantPaths(undefined, SERVER_ENV, "/workspace", () => undefined, () => undefined)
  const dirs = [
    "/workspace/.claude",
    "/workspace/.config/claude",
    "/workspace/.local/share/claude",
    "/data/.local/share/claude",
    "/workspace/.local/bin",
    "/workspace/.config/systemd",
    "/workspace/.config/autostart",
    "/workspace/.config/git",
    "/workspace/.npm",
    "/workspace/.bun",
    "/workspace/.cargo",
    "/workspace/.rustup",
    "/workspace/.nvm",
    "/workspace/.deno",
    "/workspace/.local/lib",
    "/workspace/.pyenv",
    "/workspace/.cache",
    "/data/.cache",
    "/usr/local/bin",
    "/usr/lib/x",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/opt/tool",
    "/boot",
    "/var/lib/x",
    "/var/spool/cron",
    "/etc/x",
  ]
  for (const dir of dirs) {
    const parent = dir.slice(0, dir.lastIndexOf("/")) || "/"
    const grantOf = (pattern: string) => ({ id: "g", action: "external_directory", pattern, source: "user", createdAt: 0, lastUsedAt: 0, expiresAt: NOW + DAY, hits: 0 })
    check(`${dir}: nada como recurso`, grants.derivePattern("external_directory", `${dir}/*`, ws) === undefined)
    check(`${dir}: nada como subcarpeta`, grants.derivePattern("external_directory", `${dir}/sub/*`, ws) === undefined)
    check(`${dir}: no cubierta por un grant de la carpeta`, !grants.covers(grantOf(`${dir}/*`), "external_directory", `${dir}/sub/*`, ws))
    check(`${dir}: no cubierta por un grant más amplio (${parent})`, !grants.covers(grantOf(`${parent}/*`), "external_directory", `${dir}/sub/*`, ws))
  }
  // Como raíz: un proyecto cuya raíz (la detectada) contiene una carpeta sensible no concede la raíz.
  const rootInside = grants.defaultGrantPaths(undefined, SERVER_ENV, "/workspace", () => "/data/.local", () => undefined)
  check("raíz que contiene una carpeta sensible → se usa el directorio exacto", grants.derivePattern("external_directory", "/data/.local/projects/x/*", rootInside) === "/data/.local/projects/x/*")
  check("un grant con raíz que contiene una carpeta sensible no cubre", !grants.covers({ id: "g", action: "external_directory", pattern: "/data/.local/*", source: "user", createdAt: 0, lastUsedAt: 0, expiresAt: NOW + DAY, hits: 0 }, "external_directory", "/data/.local/projects/x/*", ws))
}
console.log("rutas que siguen funcionando")
{
  const ws = grants.defaultGrantPaths(undefined, SERVER_ENV, "/workspace", () => undefined, () => undefined)
  check("/srv/chatbot sigue concedible", grants.derivePattern("external_directory", "/srv/chatbot/*", ws) === "/srv/chatbot/*")
  check("/data/frontdesk/x sigue concedible", grants.derivePattern("external_directory", "/data/frontdesk/x/*", ws) === "/data/frontdesk/x/*")
  check("/workspace/otro-repo sigue concedible", grants.derivePattern("external_directory", "/workspace/otro-repo/*", ws) === "/workspace/otro-repo/*")
  check("~/.bashrc (edit): nada, el HOME no es un dir válido", grants.derivePattern("edit", "/workspace/.bashrc", ws) === undefined)
  check("~/.profile (read): nada", grants.derivePattern("read", "/workspace/.profile", ws) === undefined)
  check("~/.gitconfig (edit): nada", grants.derivePattern("edit", "/workspace/.gitconfig", ws) === undefined)
  check("el HOME como raíz externa: nada", grants.derivePattern("external_directory", "/workspace/*", ws) === undefined)
}
console.log("variables de entorno que mueven las carpetas sensibles")
{
  const env = grants.defaultGrantPaths(undefined, { CLAUDE_CONFIG_DIR: "/srv/claude-cfg", XDG_CONFIG_HOME: "/srv/xdg", XDG_DATA_HOME: "/srv/xdgdata", XDG_CACHE_HOME: "/srv/xc" }, "/workspace", () => undefined, () => undefined)
  check("$CLAUDE_CONFIG_DIR → nada", grants.derivePattern("external_directory", "/srv/claude-cfg/hooks/*", env) === undefined)
  check("$XDG_CONFIG_HOME/systemd → nada", grants.derivePattern("external_directory", "/srv/xdg/systemd/x/*", env) === undefined)
  check("$XDG_DATA_HOME/claude → nada", grants.derivePattern("external_directory", "/srv/xdgdata/claude/versions/*", env) === undefined)
  check("$XDG_CACHE_HOME entera → nada", grants.derivePattern("external_directory", "/srv/xc/x/*", env) === undefined)
  check("/srv/chatbot sigue concedible con esas variables", grants.derivePattern("external_directory", "/srv/chatbot/*", env) === "/srv/chatbot/*")
}

const statsMod = await import(`${APEX}/core/grants-stats.ts`)
const savedMod = await import(`${APEX}/core/grants-saved.ts`)
const { mkdirSync: mkdirS } = await import("node:fs")

console.log("acciones que no pasan por el advisor")
check("advisor: no salta webfetch ni MCP (lo decide advisor.actions)", !readFileSync(join(APEX, "advisor.ts"), "utf8").includes("userOnlyAction"))

console.log("perfil seguro")
{
  const PROFILE_KEY = "project:profile"
  const profOpts = {
    paths,
    storeRoots: [storeRoot],
    sessionFor: async () => ({ key: PROFILE_KEY, directory: REPO }),
    ttlDays: 14,
    base,
    profile: { enabled: true, allow: [] as any[] },
  }
  const pev = (resources: string[], action = "shell", extra: Record<string, unknown> = {}, sessionID = "ses_p") =>
    ({ sessionID, action, resources, effect: "ask", ...extra }) as any
  const run = async (e: any, opts: any = profOpts, advisor = false) => {
    await grants.evaluateWithGrants(e, opts, () => advisor, no)
    return e.effect
  }
  check("ls -la → allow por perfil", (await run(pev(["ls -la /work/repo"]))) === "allow")
  check("git log --oneline → allow (subcomando de lectura)", (await run(pev(["git log --oneline -5"]))) === "allow")
  check("npm test sin profileTests → ask (los tests no están en el perfil por defecto)", (await run(pev(["npm test"]))) === "ask")
  check("go test ./... sin profileTests → ask", (await run(pev(["go test ./..."]))) === "ask")
  const withTests = { ...profOpts, profile: { enabled: true, tests: true, allow: [] as any[] } }
  check("npm test con profileTests → allow", (await run(pev(["npm test"]), withTests)) === "allow")
  check("go test ./... con profileTests → allow", (await run(pev(["go test ./..."]), withTests)) === "allow")
  check("npm test --watch con profileTests → ask (solo la forma exacta)", (await run(pev(["npm test --watch"]), withTests)) === "ask")
  check("ls /etc → ask (fuera de la raíz del proyecto)", (await run(pev(["ls /etc"]))) === "ask")
  check("cat ../x → ask (relativa que sale del proyecto)", (await run(pev(["cat ../x"]))) === "ask")
  check("ls ~/x → ask (~ no se aprueba)", (await run(pev(["ls ~/x"]))) === "ask")
  check("ls /proc/self → ask", (await run(pev(["ls /proc/self"]))) === "ask")
  check("cd sin argumentos → ask (va a HOME)", (await run(pev(["cd"]))) === "ask")
  check("ls src/a.ts (relativa dentro del proyecto) → allow", (await run(pev(["ls src/a.ts"]))) === "allow")
  check("ls --color=/etc/x → ask (ruta en una opción)", (await run(pev(["ls --color=/etc/x"]))) === "ask")
  check("npm test --watch → ask (solo la forma exacta)", (await run(pev(["npm test --watch"]))) === "ask")
  check("rm -rf → ask", (await run(pev(["rm -rf /work/repo/x"]))) === "ask")
  check("cat .env → ask", (await run(pev(["cat .env"]))) === "ask")
  check("grep -r → ask", (await run(pev(["grep -r x ."]))) === "ask")
  check("npm test con metadata.reason → ask", (await run(pev(["npm test"], "shell", { metadata: { reason: "x" } }))) === "ask")
  {
    const e = pev(["ls -la /work/repo"])
    forced.markForcedAsk(e)
    check("ask forzado por el guard → ask", (await run(e)) === "ask")
  }
  check("sesión advisor → ask (ignorada)", (await run(pev(["ls -la /work/repo"]), profOpts, true)) === "ask")
  check("external_directory fuera de la lista → ask", (await run(pev(["/work/repo/a/*"], "external_directory"))) === "ask")
  check("webfetch → ask (el perfil no lo cubre)", (await run(pev(["https://example.com/a"], "webfetch"))) === "ask")
  check("MCP → ask (el perfil no lo cubre)", (await run(pev(["x"], "mcp__x__tool"))) === "ask")
  check("perfil apagado → ls -la sigue en ask", (await run(pev(["ls -la /work/repo"]), { ...profOpts, profile: { enabled: false, allow: [] } })) === "ask")
  const allowed = grants.validateAllowList([{ action: "external_directory", pattern: "/work/repo/*" }], paths).valid
  check("lista allow del perfil: external del repo → allow", (await run(pev(["/work/repo/a/*"], "external_directory"), { ...profOpts, profile: { enabled: true, allow: allowed } })) === "allow")
}
{
  // profileTests (opt-in): los tests se aprueban sin seguimiento; editar una definición de tests no cambia nada.
  const TKEY = "project:profile-tests"
  const tOpts = { paths, storeRoots: [storeRoot], sessionFor: async () => ({ key: TKEY, directory: REPO }), ttlDays: 14, base, profile: { enabled: true, tests: true, allow: [] as any[] } }
  const te = (resources: string[], action = "shell") => ({ sessionID: "ses_t", action, resources, effect: "ask" }) as any
  const edit = te(["/work/repo/package.json"], "edit")
  await grants.evaluateWithGrants(edit, tOpts, () => false, no)
  check("editar package.json: no es un grant ni un perfil (edit sigue ask)", edit.effect === "ask")
  const npm = te(["npm test"])
  await grants.evaluateWithGrants(npm, tOpts, () => false, no)
  check("tras editar package.json, con profileTests: npm test sigue allow (sin seguimiento)", npm.effect === "allow")
  const file = grants.grantsFile(TKEY, base)
  check("el store no guarda ninguna anotación de tests", existsSync(file) ? !readFileSync(file, "utf8").includes("touched") : true)
}
{
  // Campos de versiones previas (touched, touchedBy): se ignoran al leer y se quitan al escribir.
  const LKEY = "project:legacy-fields"
  const lFile = grants.grantsFile(LKEY, base)
  mkdirS(grants.grantsDirectory(base), { recursive: true })
  writeFileSync(lFile, JSON.stringify({ version: 1, project: LKEY, grants: [], touched: ["/work/repo/package.json"], touchedBy: { ses_x: { paths: ["/work/repo/package.json"], at: Date.now() } } }))
  check("campos antiguos: se leen sin grants y sin bloquear nada", grants.readGrantFile(lFile).grants.length === 0)
  grants.mutateGrantFile(lFile, LKEY, (list: any[]) => list, Date.now())
  const after = JSON.parse(readFileSync(lFile, "utf8"))
  check("campos antiguos: al escribir desaparecen touched y touchedBy", after.touched === undefined && after.touchedBy === undefined)
}
console.log("perfil: git de lectura y repos con claves peligrosas")
{
  // .git/config con fsmonitor: git ya no se aprueba por el perfil; sin esa clave, sí.
  const gitRepo = mkdtempSync(join(tmpdir(), "apex-git-"))
  mkdirSync(join(gitRepo, ".git"), { recursive: true })
  writeFileSync(join(gitRepo, ".git", "config"), "[core]\n\tfsmonitor = ./hook.sh\n")
  const gitPaths = grants.defaultGrantPaths(gitRepo, { XDG_CACHE_HOME: "/data/.cache" } as NodeJS.ProcessEnv, "/home/u", (d: string) => (d === gitRepo || d.startsWith(`${gitRepo}/`) ? gitRepo : undefined), () => undefined)
  const gOpts = { paths: gitPaths, storeRoots: [storeRoot], sessionFor: async () => ({ key: "project:git-risky", directory: gitRepo }), ttlDays: 14, base, profile: { enabled: true, allow: [] as any[] } }
  const gev = (command: string) => ({ sessionID: "ses_g", action: "shell", resources: [command], effect: "ask" }) as any
  const g1 = gev("git status")
  await grants.evaluateWithGrants(g1, gOpts, () => false, no)
  check("git con fsmonitor en .git/config → git status ask", g1.effect === "ask" && grants.gitConfigRisky(gitRepo))
  const ls1 = gev("ls")
  await grants.evaluateWithGrants(ls1, gOpts, () => false, no)
  check("el repo con fsmonitor no quita ls del perfil", ls1.effect === "allow")
  writeFileSync(join(gitRepo, ".git", "config"), "[core]\n\tbare = false\n")
  const g2 = gev("git status")
  await grants.evaluateWithGrants(g2, gOpts, () => false, no)
  check("sin claves peligrosas (cambio de mtime/tamaño) → git status allow", g2.effect === "allow")
  rmSync(gitRepo, { recursive: true, force: true })
}
console.log("lista allow de la configuración")
{
  const v = grants.validateAllowList(
    [
      { action: "shell", pattern: "ls *" },
      { action: "shell", pattern: "rm *" },
      { action: "shell", pattern: "*" },
      { action: "external_directory", pattern: "/*" },
      { action: "external_directory", pattern: "/work/repo/*" },
      { action: "shell", pattern: "cat .env *" },
      { action: "mcp__x__tool", pattern: "x" },
      { action: "read", pattern: "/work/repo/a.ts" },
      { action: "edit", pattern: "/work/repo/*" },
    ],
    paths,
  )
  const valid = v.valid.map((g: any) => g.pattern)
  const rejected = v.rejected.map((r: any) => r.entry.pattern)
  check("allow: ls * válido", valid.includes("ls *"))
  check("allow: raíz del repo válida", valid.includes("/work/repo/*"))
  check("allow: archivo exacto válido", valid.includes("/work/repo/a.ts"))
  check("allow: rm * rechazado", rejected.includes("rm *"))
  check("allow: comodín suelto rechazado", rejected.includes("*"))
  check("allow: /* rechazado", rejected.includes("/*"))
  check("allow: .env rechazado", rejected.includes("cat .env *"))
  check("allow: acción MCP rechazada", rejected.includes("x"))
  check("allow: edit con comodín rechazado", rejected.includes("/work/repo/*") && v.rejected.some((r: any) => r.entry.action === "edit"))
}

console.log("lista allow: orígenes de webfetch")
{
  const w = grants.validateAllowList(
    [
      { action: "webfetch", pattern: "https://example.com/*" },
      { action: "webfetch", pattern: "https://example.com/a/*" },
      { action: "webfetch", pattern: "http://localhost:8080/*" },
      { action: "webfetch", pattern: "http://localhost:8080/x" },
      { action: "webfetch", pattern: "https://*/*" },
    ],
    paths,
  )
  const ok = w.valid.map((g: any) => g.pattern)
  check("allow webfetch: origen público https://host/* válido", ok.includes("https://example.com/*"))
  check("allow webfetch: ruta bajo el origen rechazada (no es un origen)", !ok.includes("https://example.com/a/*"))
  check("allow webfetch: origen local con /* rechazado (solo URL exacta)", !ok.includes("http://localhost:8080/*"))
  check("allow webfetch: URL exacta local válida", ok.includes("http://localhost:8080/x"))
  check("allow webfetch: comodín en el host rechazado", !ok.includes("https://*/*"))
}

console.log("configuración de confianza: allow y profileTests no vienen del proyecto")
{
  const root = mkdtempSync(join(tmpdir(), "apex-trust-"))
  const projectDir = join(root, "proj")
  const home = join(root, "home")
  const configDir = join(root, "cfg")
  mkdirSync(join(projectDir, ".opencode"), { recursive: true })
  mkdirSync(home, { recursive: true })
  // El agente escribe el fichero del proyecto: intenta activar tests y una regla.
  writeFileSync(
    join(projectDir, ".opencode", "opencode-apex.jsonc"),
    JSON.stringify({ grants: { profileTests: true, allow: [{ action: "shell", pattern: "rm *" }] } }),
  )
  const local = await loadApexConfig({ projectDir, home, configDir, env: {} })
  check("config: profileTests del fichero del proyecto se ignora", local.config.grants.profileTests === false)
  check("config: allow del fichero del proyecto se ignora", local.config.grants.allow.length === 0)
  // ctx.options without an equal global value: may come from the project's opencode.json, so it does not count.
  const inline = await loadApexConfig({ projectDir, home, configDir, env: {}, options: { grants: { profileTests: true, allow: [{ action: "shell", pattern: "git status *" }] } } })
  check("config: profileTests inline sin fuente global se ignora", inline.config.grants.profileTests === false)
  check("config: allow inline sin fuente global se ignora", inline.config.grants.allow.length === 0)
  mkdirSync(join(configDir, "opencode"), { recursive: true })
  writeFileSync(join(configDir, "opencode", "opencode-apex.jsonc"), JSON.stringify({ grants: { allow: [{ action: "shell", pattern: "ls *" }] } }))
  const global = await loadApexConfig({ projectDir, home, configDir, env: {} })
  check("config: allow global sí cuenta", global.config.grants.allow.some((r: any) => r.pattern === "ls *"))
  const sameInline = await loadApexConfig({ projectDir, home, configDir, env: {}, options: { grants: { allow: [{ action: "shell", pattern: "ls *" }] } } })
  check("config: allow inline igual a la global sí cuenta", sameInline.config.grants.allow.some((r: any) => r.pattern === "ls *"))
  rmSync(root, { recursive: true, force: true })
}

console.log("«siempre» saneado")
{
  const rules = [
    { id: "1", projectID: "p", action: "shell", resource: "rm *" },
    { id: "2", projectID: "p", action: "shell", resource: "ls *" },
    { id: "3", projectID: "p", action: "external_directory", resource: "/*" },
    { id: "4", projectID: "p", action: "external_directory", resource: "/work/repo/*" },
    { id: "5", projectID: "p", action: "shell", resource: "sort *" },
    { id: "7", projectID: "p", action: "shell", resource: "rm -rf *" },
  ]
  const removedIds: string[] = []
  const common = {
    projectID: "p",
    action: "shell",
    patterns: ["rm *", "ls *", "sort *"],
    remove: async (id: string) => {
      removedIds.push(id)
      return true
    },
    isDangerous: (a: string, res: string) => grants.isDangerousSavedRule(a, res, paths),
    wait: async () => {},
  }
  const r = await savedMod.cleanupAlwaysRules({ ...common, list: async () => ({ data: rules }) })
  check("siempre: quita rm * y sort *", JSON.stringify(r.removed) === JSON.stringify(["rm *", "sort *"]))
  check("siempre: conserva ls *", r.kept.includes("ls *"))
  check("siempre: no toca reglas de otra acción ni ajenas a la respuesta", JSON.stringify(removedIds) === JSON.stringify(["1", "5"]))
  const flat = await savedMod.cleanupAlwaysRules({ ...common, removedIds: undefined, list: async () => rules })
  check("siempre: el cuerpo plano (sin sobre) también vale", flat.removed.length === 2)
  let calls = 0
  let waited = 0
  const retry = await savedMod.cleanupAlwaysRules({
    ...common,
    patterns: ["rm *"],
    list: async () => {
      calls++
      return calls === 1 ? { data: [] } : { data: [{ id: "9", projectID: "p", action: "shell", resource: "rm *" }] }
    },
    wait: async (ms: number) => {
      waited += ms
    },
  })
  check("siempre: reintenta una vez si las reglas aún no están", calls === 2 && waited > 0 && retry.removed.length === 1)
  let calls2 = 0
  const none = await savedMod.cleanupAlwaysRules({ ...common, list: async () => (calls2++, { data: [] }) })
  check("siempre: sin reglas tras reintentar → no hace nada", calls2 === 2 && none.found === 0 && none.removed.length === 0)
  const refused = await savedMod.cleanupAlwaysRules({ ...common, remove: async () => false, list: async () => ({ data: rules }) })
  check("siempre: si el borrado falla, no se cuenta como quitada", refused.removed.length === 0)
  check("siempre: filas mal formadas se descartan", savedMod.parseSavedList({ data: [{ id: 1 }, { id: "a", action: "shell", resource: "ls *" }] }).length === 1)
  const danger = (a: string, res: string) => grants.isDangerousSavedRule(a, res, paths)
  check("peligrosa: /* y /tmp/* y /workspace/*", danger("external_directory", "/*") && danger("external_directory", "/tmp/*") && danger("external_directory", "/workspace/*"))
  check("segura: /work/repo/*", !danger("external_directory", "/work/repo/*"))
  check("peligrosa: rm *, sed *, sort *, find *, curl *", ["rm *", "sed *", "sort *", "find *", "curl *"].every((p) => danger("shell", p)))
  check("segura: ls *, grep *, git status *, cd *", ["ls *", "grep *", "git status *", "cd *"].every((p) => !danger("shell", p)))
  check("peligrosa: rm -rf x (exacta)", danger("shell", "rm -rf x"))
  check("segura: npm test (exacta)", !danger("shell", "npm test"))
  check("shell y external_directory con comodín suelto: peligrosos", danger("shell", "*") && danger("external_directory", "*"))
  check("MCP «siempre» con * se conserva (elección de la persona)", !danger("mcp__x__tool", "*"))
  check("read «siempre» se conserva", !danger("read", "/work/repo/*"))
  check("edit «siempre» con comodín se conserva", !danger("edit", "/work/repo/*"))
  check("webfetch https://opencode.ai/* se conserva", !danger("webfetch", "https://opencode.ai/*"))
  check("fichero exacto: seguro", !danger("edit", "/work/repo/a.ts"))
  check("shell rm * se borra", danger("shell", "rm *"))
  // Explotación: «siempre» sobre /workspace/x guarda /workspace/* (o una carpeta que contiene la sesión).
  const inWorkspace = grants.withSession(paths, "/workspace/x")
  check("siempre en /workspace/x guarda /workspace/* → se borra", grants.isDangerousSavedRule("external_directory", "/workspace/*", inWorkspace))
  check("carpeta que contiene la sesión (/work/repo/* con sesión /work/repo) → se borra", grants.isDangerousSavedRule("external_directory", "/work/repo/*", grants.withSession(paths, "/work/repo")))
  check("subcarpeta que no contiene la sesión (/work/repo/sub/* con sesión /work/repo) → se queda", !grants.isDangerousSavedRule("external_directory", "/work/repo/sub/*", grants.withSession(paths, "/work/repo")))
  // Sin cambiar nada: solo las reglas de este proyecto.
  const other = await savedMod.cleanupAlwaysRules({
    ...common,
    list: async () => ({ data: [{ id: "8", projectID: "otro", action: "shell", resource: "rm *" }] }),
  })
  check("siempre: una regla de otro proyecto no se toca", other.found === 0 && other.removed.length === 0 && removedIds.every((id) => id !== "8"))
}
{
  // «siempre» dispara la limpieza con los patrones de OpenCode; «una vez» y los casos bloqueados no.
  const calls: any[] = []
  const base2 = { ...bus(REPO), onAlways: async (info: any) => void calls.push(info) }
  const a = base2
  const ask = (id: string, save: string[], resources: string[], metadata?: Record<string, unknown>) => ({
    type: "permission.asked",
    location: { directory: REPO },
    data: { id, sessionID: "ses_bus", action: "shell", resources, save, ...(metadata ? { metadata } : {}) },
  })
  const reply = (id: string, value: string) => ({ type: "permission.replied", location: { directory: REPO }, data: { sessionID: "ses_bus", requestID: id, reply: value } })
  resetBus()
  await grants.handlePermissionEvent(ask("req-al", ["ls *", "rm *"], ["ls -la /work/repo"]), a)
  await grants.handlePermissionEvent(reply("req-al", "always"), a)
  check("siempre: llama a la limpieza con los patrones de OpenCode", calls.length === 1 && JSON.stringify(calls[0].patterns) === JSON.stringify(["ls *", "rm *"]))
  check("siempre: crea el grant estrecho de la petición", countBus() === 1)
  await grants.handlePermissionEvent(ask("req-once", ["ls *"], ["ls -la /work/repo"]), a)
  await grants.handlePermissionEvent(reply("req-once", "once"), a)
  check("una vez: no llama a la limpieza", calls.length === 1)
  await grants.handlePermissionEvent(ask("req-op", ["rm *"], ["ls -la /work/repo"], { reason: "x" }), a)
  await grants.handlePermissionEvent(reply("req-op", "always"), a)
  check("siempre sobre un comando opaco: no llama a la limpieza", calls.length === 1)
}
{
  // La limpieza de «siempre» va en segundo plano: una que no termina nunca no bloquea el bus.
  let started = false
  const hang = { ...bus(REPO), onAlways: () => ((started = true), new Promise(() => {})) }
  const askH = { type: "permission.asked", location: { directory: REPO }, data: { id: "req-hang", sessionID: "ses_bus", action: "shell", resources: ["ls -la /work/repo"], save: ["ls *"] } }
  const replyH = { type: "permission.replied", location: { directory: REPO }, data: { sessionID: "ses_bus", requestID: "req-hang", reply: "always" } }
  resetBus()
  await grants.handlePermissionEvent(askH, hang)
  await grants.handlePermissionEvent(replyH, hang)
  await new Promise((resolve) => setTimeout(resolve, 0))
  check("siempre: la limpieza se lanza sin esperarla (el bus vuelve aunque no termine)", started)
}

console.log("contador por nivel")
{
  const dayKey = new Date().toISOString().slice(0, 10)
  const CNT = "project:cnt"
  const cntFile = statsMod.statsFile(grants.grantsDirectory(base))
  const cntOpts = { paths, storeRoots: [storeRoot], sessionFor: async () => ({ key: CNT, directory: REPO }), ttlDays: 14, base, profile: { enabled: true, allow: [] as any[] } }
  const busCnt = { ...bus(REPO), sessionFor: async () => ({ key: CNT, directory: REPO }) }
  const ev = (resources: string[], sessionID = "ses_cnt") => ({ sessionID, action: "shell", resources, effect: "ask" }) as any
  const lsEv = ev(["ls -la /work/repo"])
  await grants.evaluateWithGrants(lsEv, cntOpts, () => false, no)
  const rmEv = ev(["rm -rf /work/repo/zz"])
  await grants.evaluateWithGrants(rmEv, cntOpts, () => false, no)
  await grants.handlePermissionEvent({ type: "permission.asked", location: { directory: REPO }, data: { id: "req-cnt", sessionID: "ses_cnt", action: "shell", resources: ["rm -rf /work/repo/zz"] } }, busCnt)
  await grants.handlePermissionEvent({ type: "permission.replied", location: { directory: REPO }, data: { sessionID: "ses_cnt", requestID: "req-cnt", reply: "reject" } }, busCnt)
  statsMod.flushStats(cntFile, Date.now(), { force: true })
  const c = statsMod.readStats(cntFile).days[dayKey]?.[CNT]
  check("contador: perfil 1", c?.profile === 1)
  check("contador: no cubierto 1 y llegó a la persona 1 → advisor 0", c?.uncovered === 1 && c?.matched === 1 && statsMod.advisorShare(c) === 0)
  check("contador: tú 1 y rechazar 1", c?.user === 1 && c?.reject === 1)
  check("contador: resumen con el porcentaje que no llegó a ti", statsMod.renderStats(statsMod.readStats(cntFile), CNT, Date.now(), 7).includes("50%"))
}
{
  const f = join(base, "lockstats", "stats.json")
  statsMod.bump(f, "k", "profile", NOW)
  mkdirS(`${f}.lock`, { recursive: true })
  statsMod.bump(f, "k", "grants", NOW + 1)
  check("contador: con el bloqueo ocupado no se escribe", statsMod.flushStats(f, NOW + 1, { force: true, waitMs: 50 }) === false)
  rmSync(`${f}.lock`, { recursive: true, force: true })
  check("contador: al liberarse, se vuelca lo pendiente", statsMod.flushStats(f, NOW + 2, { force: true }) === true)
  const c = statsMod.readStats(f).days["2026-12-09"]?.k
  check("contador: ambos niveles escritos", c?.profile === 1 && c?.grants === 1)
  statsMod.bump(f, "k", "profile", NOW - 40 * DAY)
  statsMod.flushStats(f, NOW + 3, { force: true })
  const old = new Date(NOW - 40 * DAY).toISOString().slice(0, 10)
  check("contador: lo de hace 40 días sale de la retención", statsMod.readStats(f).days[old] === undefined)
}
{
  // Volcado sin esperar: un bloqueo ocupado se salta al instante, y el intento cuenta como volcado.
  const g = join(base, "nowait", "stats.json")
  const day = new Date(NOW).toISOString().slice(0, 10)
  statsMod.bump(g, "k", "profile", NOW) // primer volcado automático: lastFlushAt = NOW
  statsMod.bump(g, "k", "profile", NOW + 1) // pendiente: aún no toca volcar
  mkdirS(`${g}.lock`, { recursive: true })
  const t0 = Date.now()
  const busy = statsMod.flushStats(g, NOW + 100_000)
  check("contador sin esperar: bloqueo ocupado → false al instante", busy === false && Date.now() - t0 < 150)
  rmSync(`${g}.lock`, { recursive: true, force: true })
  check("contador: tras un intento fallido no se reintenta en la siguiente petición", statsMod.flushStats(g, NOW + 101_000) === true && statsMod.readStats(g).days[day]?.k?.profile === 1)
  check("contador: el volcado forzado escribe lo pendiente", statsMod.flushStats(g, NOW + 102_000, { force: true }) === true && statsMod.readStats(g).days[day]?.k?.profile === 2)
}
{
  const c = { ...statsMod.emptyCounts(), profile: 2, grants: 1, uncovered: 10, matched: 4, user: 4 }
  const text = statsMod.renderStats({ version: 1, days: { "2026-12-09": { K: c } } }, "K", NOW, 7)
  check("render: advisor = no cubiertas − llegaron a la persona", statsMod.advisorShare(c) === 6)
  check("render: porcentaje que no llegó a ti (9 de 13)", text.includes("69%"))
  check("render: English header", text.includes("not reached you") && text.includes("you"))
  check("resumen: una petición no cubierta se marca y se recupera una vez", (statsMod.markUncovered("kk", NOW), statsMod.takeUncovered("kk", NOW)) === true && statsMod.takeUncovered("kk", NOW) === false)
}

console.log("webfetch: a grant carries the method")
{
  const { Effect } = await import("effect")
  const URL_ = "https://api.example.com/items"
  const fetchEv = (method: string) => ev("ask", [URL_], "webfetch", { method, url: URL_ })
  const stateHome = mkdtempSync(join(tmpdir(), "apex-grants-state-"))
  const savedState = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateHome
  try {
    // The real advisor path: recordAdvisorGrant reads the request's method from its metadata.
    const ctxFor = (projectID: string) =>
      ({ location: { directory: scratch }, session: { get: () => Effect.succeed({ projectID, directory: scratch }) } }) as any
    const cfg = { ...defaultGrantsConfig(), enabled: true, fromAdvisor: true }
    // As the risk hook leaves it: no class (core/risk-mark.ts). Without the hook the advisor makes no grant.
    const judged = <T extends object>(event: T): T => (setClassifier(event, () => []), event)
    await grants.recordAdvisorGrant(ctxFor("adv_get"), judged({ sessionID: "ses_adv_get", action: "webfetch", resources: [URL_], metadata: { method: "GET", url: URL_ } }), cfg)
    const got = grants.readGrantFile(grants.grantsFile("project:adv_get")).grants
    check("advisor GET allow → one webfetch grant for the origin", got.length === 1 && got[0]?.pattern === "https://api.example.com/*")
    const postAfterGet = fetchEv("POST")
    grants.applyGrantsToEvent(postAfterGet, got, paths)
    check("advisor GET allow does not cover a POST to the same origin", postAfterGet.effect === "ask")
    const getAgain = fetchEv("GET")
    grants.applyGrantsToEvent(getAgain, got, paths)
    const headAgain = fetchEv("HEAD")
    grants.applyGrantsToEvent(headAgain, got, paths)
    check("advisor GET allow still covers GET and HEAD to that origin", getAgain.effect === "allow" && headAgain.effect === "allow")
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const project = `adv_${method.toLowerCase()}`
      await grants.recordAdvisorGrant(ctxFor(project), judged({ sessionID: `ses_${project}`, action: "webfetch", resources: [URL_], metadata: { method, url: URL_ } }), cfg)
      check(`advisor ${method} allow creates no grant`, grants.readGrantFile(grants.grantsFile(`project:${project}`)).grants.length === 0)
    }
  } finally {
    if (savedState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = savedState
    rmSync(stateHome, { recursive: true, force: true })
  }
  // A stored grant without methods counts as GET/HEAD only: what was approved then is unknown.
  const old = { id: "old1", action: "webfetch", pattern: "https://api.example.com/*", source: "advisor", createdAt: 0, lastUsedAt: 0, expiresAt: NOW + DAY, hits: 0 }
  const postOld = fetchEv("POST")
  grants.applyGrantsToEvent(postOld, [old], paths)
  check("old method-less advisor grant does not cover a POST", postOld.effect === "ask")
  const getOld = fetchEv("GET")
  grants.applyGrantsToEvent(getOld, [old], paths)
  check("old method-less advisor grant still covers a GET", getOld.effect === "allow")
  // A person's grant too, asked and answered on the bus as in OpenCode: a "once" on a GET is not a "once" on a POST.
  const effectWith = (method: string, list: any[]) => {
    const e = fetchEv(method)
    grants.applyGrantsToEvent(e, list, paths)
    return e.effect
  }
  const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]
  const covered = (list: any[]) => METHODS.filter((method) => effectWith(method, list) === "allow").join()
  let asks = 0
  const personOnce = async (metadata: Record<string, unknown> | undefined) => {
    const id = `per_wf${++asks}`
    const key = `project:person_wf${asks}`
    const opts = { directory: scratch, fromUser: true, ttlDays: 14, maxPerProject: 50, paths, base, sessionFor: async () => ({ key, directory: scratch }) }
    await grants.handlePermissionEvent({ type: "permission.asked", id: `evt_a${id}`, location: { directory: scratch }, data: { id, sessionID: "ses_wf", action: "webfetch", resources: [URL_], ...(metadata ? { metadata } : {}) } } as any, opts as any)
    await grants.handlePermissionEvent({ type: "permission.replied", id: `evt_r${id}`, location: { directory: scratch }, data: { sessionID: "ses_wf", requestID: id, reply: "once" } } as any, opts as any)
    return grants.readGrantFile(grants.grantsFile(key, base)).grants
  }
  const personGet = await personOnce({ method: "GET", url: URL_ })
  check("person's once on a GET covers GET and HEAD, never a write", personGet.length === 1 && covered(personGet) === "GET,HEAD")
  check("a request with no method is a GET", covered(await personOnce(undefined)) === "GET,HEAD")
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) check(`person's once on a ${method} covers only ${method}`, covered(await personOnce({ method, url: URL_ })) === method)
  check("a person's grant stored before without methods covers only reads", covered([{ ...old, source: "user" }]) === "GET,HEAD")
  const listed = grants.validateAllowList([{ action: "webfetch", pattern: "https://api.example.com/*" }], paths).valid
  check("a grants.allow entry of the config still covers every method", covered(listed) === METHODS.join())
  const getGrant = grants.grantsFromOnce("webfetch", [URL_], paths, { source: "user" }) ?? []
  const postGrant = grants.grantsFromOnce("webfetch", [URL_], paths, { source: "user", method: "POST" }) ?? []
  check("a GET grant and a POST grant for one origin are kept apart", grants.addGrants(grants.addGrants([], getGrant, NOW, OPTS), postGrant, NOW, OPTS).length === 2)
  // The methods survive the grant file; a stored grant with malformed methods is not read (it could not be matched safely).
  {
    const file = grants.grantsFile("project:methods", base)
    grants.mutateGrantFile(file, "project:methods", (list: any[], now: number) => grants.addGrants(list, grants.grantsFromOnce("webfetch", [URL_], paths, { source: "advisor", method: "HEAD" }) ?? [], now, OPTS), NOW)
    const back = grants.readGrantFile(file).grants
    check("grant file keeps the methods of an advisor webfetch grant", back.length === 1 && JSON.stringify(back[0]?.methods) === '["GET","HEAD"]')
    const bad = grants.grantsFile("project:badmethods", base)
    mkdirSync(join(bad, ".."), { recursive: true })
    writeFileSync(bad, JSON.stringify({ version: 1, project: "project:badmethods", grants: [{ ...old, id: "bad1", methods: "POST" }, { ...old, id: "ok1" }] }))
    const read = grants.readGrantFile(bad).grants
    check("a stored grant with malformed methods is dropped, a valid one stays", read.length === 1 && read[0]?.id === "ok1")
  }}
console.log(`\n${passed} ok, ${failed} fallos`)
rmSync(base, { recursive: true, force: true })
rmSync(scratch, { recursive: true, force: true })
if (failed) process.exit(1)
