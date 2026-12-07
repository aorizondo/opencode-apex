/**
 * Módulo idle-compact: temporizador con reloj inyectado.
 * Ejecutar: bun test/idle-compact.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createIdleCompactor } = await import(`${APEX}/idle-compact.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)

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

// Reloj y temporizadores falsos: advance(ms) dispara los vencidos en orden.
const harness = (sessions: Record<string, any>, over: any = {}) => {
  let t = 1_000_000
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const compacted: string[] = []
  const logs: string[] = []
  const compactor = createIdleCompactor({
    afterMs: 60_000,
    now: () => t,
    setTimer: (fn: () => void, ms: number) => (timers.set(++seq, { at: t + ms, fn }), seq),
    clearTimer: (h: number) => void timers.delete(h),
    getSession: async (id: string) => sessions[id] ?? null,
    compact: async (id: string) => void compacted.push(id),
    log: (l: string) => void logs.push(l),
    ...over,
  })
  const advance = async (ms: number) => {
    t += ms
    for (const [h, timer] of [...timers]) if (timer.at <= t) (timers.delete(h), timer.fn())
    await new Promise((r) => setTimeout(r, 0))
  }
  return { compactor, advance, compacted, logs, now: () => t, setIdle: (id: string, at: number) => (sessions[id].time.idle = at) }
}
const idleSession = (idle: number, extra: any = {}) => ({ time: { idle }, ...extra })

console.log("\n1. Arma y dispara una vez")
{
  const h = harness({ a: idleSession(1_000_000) })
  h.compactor.arm("a")
  await h.advance(59_000)
  check("antes del plazo no compacta", h.compacted.length === 0)
  await h.advance(1_000)
  check("al vencer compacta", h.compacted.join() === "a", h.logs)
  await h.advance(600_000)
  check("una sola vez", h.compacted.length === 1)
  h.compactor.arm("a")
  check("no se rearma sin un turno nuevo", h.compactor.pending() === 0)
  h.compactor.activity("a")
  h.compactor.arm("a")
  check("tras un turno nuevo se rearma", h.compactor.pending() === 1)
}

console.log("\n2. La actividad reinicia")
{
  const h = harness({ a: idleSession(1_000_000) })
  h.compactor.arm("a")
  await h.advance(30_000)
  h.compactor.activity("a")
  check("actividad cancela", h.compactor.pending() === 0)
  await h.advance(120_000)
  check("no compacta tras cancelar", h.compacted.length === 0)
  h.compactor.arm("a")
  h.compactor.arm("a")
  check("armar dos veces deja un solo temporizador", h.compactor.pending() === 1)
}

console.log("\n3. Se omiten")
{
  const h = harness({
    sub: idleSession(1_000_000, { parentID: "root" }),
    arch: idleSession(1_000_000, { time: { idle: 1_000_000, archived: 5 } }),
    busy: idleSession(1_050_000),
  })
  for (const id of ["sub", "arch", "busy", "gone"]) h.compactor.arm(id)
  await h.advance(60_000)
  check("ni subagente, ni archivada, ni con actividad, ni borrada", h.compacted.length === 0, h.logs)
  check("cada decisión deja una línea", ["subagente", "archivada", "actividad", "ya no existe"].every((w) => h.logs.some((l: string) => l.includes(w))), h.logs)
  const d = harness({ a: idleSession(1_000_000) })
  d.compactor.arm("a")
  d.compactor.drop("a", "sesión borrada")
  await d.advance(120_000)
  check("borrada cancela", d.compacted.length === 0)
  const m = harness({ a: idleSession(1_000_000) })
  m.compactor.arm("a")
  m.compactor.markCompacted("a")
  await m.advance(120_000)
  check("compactada a mano: no repite", m.compacted.length === 0)
}

console.log("\n4. Tokens y errores")
{
  const h = harness({ a: idleSession(1_000_000, { tokens: { total: 100 } }), b: idleSession(1_000_000) }, { minContextTokens: 1000 })
  h.compactor.arm("a")
  h.compactor.arm("b")
  await h.advance(60_000)
  check("bajo el mínimo se omite; sin recuento se ignora el mínimo", h.compacted.join() === "b", h.compacted)
  const e = harness({ a: idleSession(1_000_000) }, { compact: async () => { throw new Error("boom") } })
  e.compactor.arm("a")
  await e.advance(60_000)
  check("un error no se propaga y se registra", e.logs.some((l: string) => l.includes("error compactando")), e.logs)
}

console.log("\n5. Config")
const cfg = apexConfigSchema.parse({})
check("por defecto 50 min", cfg.idleCompact.afterMinutes === 50)
check("módulo apagado por defecto", cfg.modules.idleCompact === undefined)
check("acepta fracciones", apexConfigSchema.parse({ idleCompact: { afterMinutes: 0.5 } }).idleCompact.afterMinutes === 0.5)

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
