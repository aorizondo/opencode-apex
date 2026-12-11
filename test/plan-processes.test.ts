/**
 * Procesos de fondo de la tarea (core/plan-processes.ts) y el `kill` que el guard deja a la propia tarea
 * (core/guard.ts, decide). /proc falso en un directorio temporal: no depende de los procesos reales.
 * Ejecutar: bun test/plan-processes.test.ts
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const P = await import(`${APEX}/core/plan-processes.ts`)
const G = await import(`${APEX}/core/guard.ts`)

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

// /proc falso: <root>/<pid>/cmdline y <root>/<pid>/stat
const fakeProc = (entries: Record<number, { cmd: string; state?: string }>): string => {
  const root = mkdtempSync(join(tmpdir(), "apex-fake-proc-"))
  for (const [pid, { cmd, state = "S" }] of Object.entries(entries)) {
    mkdirSync(join(root, pid), { recursive: true })
    writeFileSync(join(root, pid, "cmdline"), cmd.split(" ").join("\0") + "\0")
    writeFileSync(join(root, pid, "stat"), `${pid} (${cmd.split(" ")[0]}) ${state} 1 1 1 0 -1`)
  }
  return root
}

console.log("procesos (/proc falso)")
const proc = fakeProc({
  4100: { cmd: "sleep 47" },
  4101: { cmd: "node server.js --port 3000" },
  4102: { cmd: "sleep 9", state: "Z" },
  4103: { cmd: "bash -c sleep 47" },
})
check("vivo: existe y no es zombi", P.isAlive(4100, proc) && !P.isAlive(4102, proc) && !P.isAlive(9999, proc))
const table = P.processTable(proc)
check("tabla: pid → línea de comando", table.get(4101) === "node server.js --port 3000", [...table])

const before = new Map([[4100, "sleep 47"]])
const found = P.newProcesses(before, table, "sleep 47", proc).map((p: { pid: number }) => p.pid)
check("nuevos: el que no existía antes y casa con la cabeza del comando", found.length === 0, found)
const fresh = P.newProcesses(new Map(), table, "node server.js", proc).map((p: { pid: number }) => p.pid)
check("nuevos: solo los vivos (el zombi no cuenta) y no el shell envoltorio", fresh.join(",") === "4101", fresh)
check("cabecera de comando: dos primeras palabras", P.commandNeedle("node server.js --port 3000") === "node server.js")
check("puertos del comando", JSON.stringify(P.portsIn("node server.js --port 3000 -p 8080 & npx vite :5173")) === JSON.stringify([3000, 5173, 8080]), P.portsIn("node server.js --port 3000"))

console.log("registro por árbol")
P.resetProcessesForTest()
P.linkSession("ses_child", "ses_root")
check("sesión hija ligada a su raíz", P.rootOfSession("ses_child") === "ses_root" && P.rootOfSession("ses_other") === undefined)
P.recordProcess("ses_root", { pid: 4101, head: "node server.js", sessionID: "ses_child", startedAt: 1, ports: [3000] })
P.recordProcess("ses_root", { pid: 4100, head: "sleep 47", sessionID: "ses_root", startedAt: 2, ports: [] })
check("registro: lista los vivos de la raíz", P.taskProcesses("ses_root", proc).map((p: { pid: number }) => p.pid).sort().join(",") === "4100,4101", P.taskProcesses("ses_root", proc))
check("solo el árbol: otra raíz no ve sus PIDs", P.ownedPIDs("ses_other", proc).size === 0)
check("parar: solo un PID registrado del árbol", P.markStopped("ses_root", 4100) === true && P.markStopped("ses_root", 7777) === false)
check("parado: sale de los dueños", !P.ownedPIDs("ses_root", proc).has(4100) && P.ownedPIDs("ses_root", proc).has(4101))
const dead = fakeProc({ 4101: { cmd: "node server.js", state: "Z" } })
check("muerto: al leer, sale del registro", P.taskProcesses("ses_root", dead).length === 0 && P.taskProcesses("ses_root", dead).length === 0)

console.log("kill permitido solo a los PIDs del árbol (guard)")
const config = { mode: "enforce", fallback: "keep", keep: 10, agents: {} } as never
const paths = { projectDir: "/work/app", home: "/home/x" }
const askShell = (resources: string[]) => ({ agent: "fixer", action: "shell", resources, incoming: "ask", opaque: false }) as never
const owned = new Set([4101])
check("kill de un PID del árbol → allow", G.decide(config, askShell(["kill 4101"]), paths, owned).effect === "allow")
check("kill -9 de un PID del árbol → allow", G.decide(config, askShell(["kill -9 4101"]), paths, owned).effect === "allow")
check("kill de otro PID → sigue su curso (ask)", G.decide(config, askShell(["kill 5555"]), paths, owned).effect === "ask")
check("sin PIDs del árbol → sigue su curso", G.decide(config, askShell(["kill 4101"]), paths, new Set()).effect === "ask")
check("kill encadenado con otra orden → no se permite por el árbol", G.decide(config, askShell(["kill 4101; rm -rf /tmp/x"]), paths, owned).effect === "ask")
check("kill + otra orden en la misma llamada → no se permite", G.decide(config, askShell(["kill 4101", "rm -rf x"]), paths, owned).effect === "ask")
check("sin el conjunto, decide como antes", G.decide(config, askShell(["kill 4101"]), paths).effect === "ask")
check("killedPID: solo la orden kill sola", P.killedPID("kill 12") === 12 && P.killedPID("kill -15 12") === 12 && P.killedPID("echo kill 12") === null)

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
