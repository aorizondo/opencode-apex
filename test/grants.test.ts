/**
 * Permisos dinámicos (core/grants.ts): derivación estrecha, cobertura, store por proyecto, hook
 * (ask → allow; nunca deny, ask forzado, comando opaco ni sesiones advisor/memoria), altas desde
 * el bus (una vez / siempre / rechazar; el bus es global y solo una instancia da el alta) y
 * símbolos/rutas reales en un directorio temporal.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const grants = await import(`${APEX}/core/grants.ts`)
const forced = await import(`${APEX}/core/forced-ask.ts`)
const { defaultGrantsConfig } = await import(`${APEX}/core/config.ts`)
const { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } = await import("node:fs")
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
  check("sin duplicados por (acción, patrón)", again.length === 1)
  check("un duplicado solo alarga la caducidad", again[0]?.expiresAt === NOW + DAY + 14 * DAY)
  const touched = grants.touchGrant({ ...list[0] }, NOW + 5 * DAY, 14)
  check("caducidad deslizante: el uso la alarga", touched.expiresAt === NOW + 19 * DAY && touched.hits === 1)
  const forever = grants.addGrants([], [candidate("external_directory", "/work/forever/*")], NOW, { ttlDays: 0, maxPerProject: 10 })
  check("ttl 0 → sin caducidad", forever[0]?.expiresAt === grants.NO_EXPIRY)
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
const hookOpts = { paths, storeRoots: [storeRoot], sessionFor: async () => ({ key: PROJECT, directory: REPO }), ttlDays: 14, base }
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

{
  const a = bus(REPO)
  const b = bus(REPO)
  await grants.handlePermissionEvent(asked("req-one", "edit", ["/work/repo/src/a.ts"]), a)
  await grants.handlePermissionEvent(asked("req-one", "edit", ["/work/repo/src/a.ts"]), b)
  await grants.handlePermissionEvent(replied("req-one", "once"), a)
  await grants.handlePermissionEvent(replied("req-one", "once"), b)
  check("dos instancias con el mismo replied → un solo alta", countBus() === 1)
}
{
  const a = bus(REPO)
  await grants.handlePermissionEvent(asked("req-always", "edit", ["/work/repo/x.ts"]), a)
  await grants.handlePermissionEvent(replied("req-always", "always"), a)
  check("«siempre» no crea grant (lo guarda OpenCode)", countBus() === 1)
  await grants.handlePermissionEvent(asked("req-reject", "edit", ["/work/repo/y.ts"]), a)
  await grants.handlePermissionEvent(replied("req-reject", "reject"), a)
  check("«rechazar» no crea grant", countBus() === 1)
}
{
  const a = bus(REPO)
  await grants.handlePermissionEvent(asked("req-shell", "shell", ["rm -rf /work/repo/x"]), a)
  await grants.handlePermissionEvent(replied("req-shell", "once"), a)
  check("«una vez» sobre algo no concedible → nada", countBus() === 1)
}
{
  const a = bus(REPO)
  await grants.handlePermissionEvent(asked("req-opaque", "edit", ["/work/repo/op.ts"], REPO, { reason: "x" }), a)
  await grants.handlePermissionEvent(replied("req-opaque", "once"), a)
  check("«una vez» sobre un comando opaco → nada", countBus() === 1)
}
{
  const a = bus(REPO)
  forced.markForcedAsk({ sessionID: "ses_bus", action: "edit", resources: ["/work/repo/forced.ts"] })
  await grants.handlePermissionEvent(asked("req-forced", "edit", ["/work/repo/forced.ts"]), a)
  await grants.handlePermissionEvent(replied("req-forced", "once"), a)
  check("«una vez» sobre un ask forzado (guard o choque) → nada", countBus() === 1)
}
{
  const other = bus("/work/other")
  await grants.handlePermissionEvent(asked("req-foreign", "edit", ["/work/repo/z.ts"]), other)
  await grants.handlePermissionEvent(replied("req-foreign", "once"), other)
  check("evento de otro directorio se ignora", countBus() === 1)
}
{
  const a = bus(REPO)
  await grants.handlePermissionEvent(asked("req-pending", "edit", ["/work/repo/p.ts"]), a)
  await grants.handlePermissionEvent(replied("req-pending", "once", "/work/other"), a)
  check("un replied ajeno no retira la petición", grants.takeAsked("req-pending") !== undefined)
}
{
  const a = bus(REPO, false)
  await grants.handlePermissionEvent(asked("req-user-off", "edit", ["/work/repo/q.ts"]), a)
  await grants.handlePermissionEvent(replied("req-user-off", "once"), a)
  check("fromUser false → sin altas de la persona", countBus() === 1)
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

console.log(`\n${passed} ok, ${failed} fallos`)
rmSync(base, { recursive: true, force: true })
rmSync(scratch, { recursive: true, force: true })
if (failed) process.exit(1)
