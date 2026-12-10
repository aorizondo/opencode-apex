/**
 * Módulo idle-compact: temporizador con reloj inyectado.
 * Ejecutar: bun test/idle-compact.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createIdleCompactor, contextTokensOf } = await import(`${APEX}/idle-compact.ts`)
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
  check("cada decisión deja una línea", ["subagent", "archived", "activity", "no longer exists"].every((w) => h.logs.some((l: string) => l.includes(w))), h.logs)
  const d = harness({ a: idleSession(1_000_000) })
  d.compactor.arm("a")
  d.compactor.drop("a", "session deleted")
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
  // Contexto pequeño se omite; grande compacta; sin recuento compacta igual.
  const sizes: Record<string, number | undefined> = { a: 100, b: 50_000, c: undefined }
  const h = harness({ a: idleSession(1_000_000), b: idleSession(1_000_000), c: idleSession(1_000_000) }, {
    minContextTokens: 1000,
    contextTokens: async (id: string) => sizes[id],
  })
  for (const id of ["a", "b", "c"]) h.compactor.arm(id)
  await h.advance(60_000)
  check("contexto pequeño se omite; grande y sin recuento compactan", [...h.compacted].sort().join() === "b,c", h.compacted)
  check("el contexto pequeño deja una línea con sus tokens", h.logs.some((l: string) => l.includes("context of 100 tokens")), h.logs)
  check("sin recuento se registra y compacta igual", h.logs.some((l: string) => l.includes("context not counted")), h.logs)
}
{
  // Sin minContextTokens no se consulta el contexto.
  let asked = 0
  const h = harness({ a: idleSession(1_000_000) }, { contextTokens: async () => (asked++, 1) })
  h.compactor.arm("a")
  await h.advance(60_000)
  check("sin minContextTokens no se consulta y compacta", asked === 0 && h.compacted.join() === "a", asked)
}
{
  // Recuento del contexto: último mensaje del asistente completado.
  const usage = (input: number, output: number, read: number, write: number) => ({
    type: "assistant",
    tokens: { input, output, reasoning: 0, cache: { read, write } },
  })
  check("suma entrada, salida y caché del último completado", contextTokensOf([usage(1, 2, 3, 4)]) === 10)
  check("usa el último, no la suma de todos", contextTokensOf([usage(1, 1, 1, 1), usage(5, 5, 5, 5)]) === 20)
  check("salta el mensaje en curso (tokens null)", contextTokensOf([usage(1, 2, 3, 4), { type: "assistant", tokens: null }]) === 10)
  check("ignora los mensajes que no son del asistente", contextTokensOf([{ type: "user", payload: { text: "hola" } }]) === undefined)
  check("sin mensajes no hay recuento", contextTokensOf([]) === undefined)
}
{
  const e = harness({ a: idleSession(1_000_000) }, { compact: async () => { throw new Error("boom") } })
  e.compactor.arm("a")
  await e.advance(60_000)
  check("un error no se propaga y se registra", e.logs.some((l: string) => l.includes("compaction error")), e.logs)
}

console.log("\n5. Config")
const cfg = apexConfigSchema.parse({})
check("por defecto 50 min", cfg.idleCompact.afterMinutes === 50)
check("módulo apagado por defecto", cfg.modules.idleCompact === undefined)
check("acepta fracciones", apexConfigSchema.parse({ idleCompact: { afterMinutes: 0.5 } }).idleCompact.afterMinutes === 0.5)

console.log("\n6. Volcado previo (beforeCompact)")
const { dumpState, markPredumped, takePredumped, PREDUMP_TTL_MS, quietWindow } = await import(`${APEX}/core/memory-track.ts`)
dumpState().inFlight.clear()
dumpState().predumped.clear()
{
  // El volcado se espera antes de compactar.
  const order: string[] = []
  let finish = () => {}
  const h = harness({ a: idleSession(1_000_000) }, {
    beforeCompact: (id: string) =>
      new Promise<void>((resolve) => {
        order.push(`dump:${id}`)
        finish = () => {
          order.push("dumped")
          resolve()
        }
      }),
    beforeCompactMs: 300_000,
    compact: async (id: string) => void order.push(`compact:${id}`),
  })
  h.compactor.arm("a")
  await h.advance(60_000)
  check("el volcado empieza antes de compactar", order.join() === "dump:a", order)
  finish()
  await h.advance(0)
  check("compacta solo cuando el volcado termina", order.join() === "dump:a,dumped,compact:a", order)
}
{
  // Sin fin del volcado: compacta al vencer el plazo.
  const compactedAt: string[] = []
  const h = harness({ a: idleSession(1_000_000) }, {
    beforeCompact: () => new Promise<void>(() => {}),
    beforeCompactMs: 300_000,
    compact: async (id: string) => void compactedAt.push(id),
  })
  h.compactor.arm("a")
  await h.advance(60_000)
  check("volcando: aún no compacta", compactedAt.length === 0)
  await h.advance(299_000)
  check("antes del plazo: sigue esperando", compactedAt.length === 0)
  await h.advance(2_000)
  check("vencido el plazo: compacta igual", compactedAt.join() === "a", compactedAt)
  check("el plazo vencido se registra", h.logs.some((l: string) => l.includes("not finished")), h.logs)
}
{
  // Sin beforeCompact: compacta al vencer el temporizador, como antes.
  const h = harness({ a: idleSession(1_000_000) })
  h.compactor.arm("a")
  await h.advance(60_000)
  check("sin volcado: compacta al vencer", h.compacted.join() === "a", h.compacted)
}
{
  // Bucle: los eventos del propio volcado no re-arman el temporizador.
  const loop: string[] = []
  const h: any = harness({ a: idleSession(1_000_000) }, {
    beforeCompact: async (id: string) => {
      h.compactor.activity(id) // execution.started del volcado
      h.compactor.activity(id)
    },
    compact: async (id: string) => void loop.push(id),
  })
  h.compactor.arm("a")
  await h.advance(60_000)
  h.compactor.arm("a") // el experimental.idle que deja el volcado al terminar
  check("tras el volcado no se re-arma", h.compactor.pending() === 0)
  await h.advance(600_000)
  check("sin bucle: una sola compactación", loop.length === 1, loop)
  h.compactor.activity("a") // un turno real de la persona sí cuenta
  h.compactor.arm("a")
  check("un turno real sí rearma", h.compactor.pending() === 1)
}
{
  // La marca `predumped` está puesta durante la compactación y se limpia al terminar.
  let seen: boolean | undefined
  const h = harness({ a: idleSession(1_000_000) }, {
    beforeCompact: async () => {},
    compact: async (id: string) => void (seen = dumpState().predumped.has(id)),
  })
  h.compactor.arm("a")
  await h.advance(60_000)
  check("durante la compactación la sesión figura como volcada", seen === true, seen)
  // El evento compaction.ended puede llegar tras volver compact(): la marca sigue hasta que se consume.
  check("al terminar la marca sigue (la consume compaction.ended)", dumpState().predumped.has("a"))
  check("takePredumped la consume una vez", takePredumped("a", 1_000_000) === true && takePredumped("a", 1_000_000) === false)
  markPredumped("z", 0)
  check("marca caducada no cuenta", takePredumped("z", PREDUMP_TTL_MS + 1) === false)
  let plain: boolean | undefined
  const n = harness({ b: idleSession(1_000_000) }, { compact: async (id: string) => void (plain = dumpState().predumped.has(id)) })
  n.compactor.arm("b")
  await n.advance(60_000)
  check("sin volcado no se marca", plain === false, plain)
}
{
  // Nota de apex justo tras armar (aviso de memoria): su evento no cancela el temporizador.
  const h = harness({ q: idleSession(1_000_000) })
  h.compactor.arm("q")
  quietWindow("q", h.now())
  h.compactor.activity("q")
  check("nota de apex en la ventana: el temporizador sigue", h.compactor.pending() === 1)
  dumpState().inFlight.delete("q")
  h.compactor.activity("q")
  check("fuera de la ventana: la actividad sí cancela", h.compactor.pending() === 0)
  quietWindow("w", 0, 60_000)
  quietWindow("w", 0, 1_000)
  check("la ventana no se acorta", dumpState().inFlight.get("w") === 60_000)
  dumpState().inFlight.delete("w")
}
{
  // Un volcado que falla no impide compactar.
  const h = harness({ a: idleSession(1_000_000) }, {
    beforeCompact: async () => {
      throw new Error("sin red")
    },
  })
  h.compactor.arm("a")
  await h.advance(60_000)
  check("un volcado fallido no impide compactar", h.compacted.join() === "a", h.compacted)
  check("el fallo del volcado se registra", h.logs.some((l: string) => l.includes("dump failed")), h.logs)
}

console.log("\n7. Espera del volcado: el fin lo trata otra instancia")
{
  const { awaitDumpEnd, settleDumpWait, clearDumpWait } = await import(`${APEX}/idle-compact.ts`)
  // La instancia que empezó el volcado espera; el fin de ejecución llega a otra instancia del directorio.
  const seen = { resolved: false, late: false }
  const waiting = awaitDumpEnd("ses_dump").then(() => {
    seen.resolved = true
  })
  await Promise.resolve()
  check("antes del fin, la espera sigue abierta", seen.resolved === false)
  settleDumpWait("ses_dump")
  await waiting
  check("el fin de otra instancia resuelve la espera", seen.resolved === true)
  let threw = false
  try {
    settleDumpWait("ses_dump")
  } catch {
    threw = true
  }
  check("un segundo fin no lanza (idempotente)", threw === false)
  // Espera quitada al acabar el volcado: un fin posterior no la resuelve.
  const cleared = awaitDumpEnd("ses_dump2").then(() => {
    seen.late = true
  })
  clearDumpWait("ses_dump2")
  settleDumpWait("ses_dump2")
  await Promise.resolve()
  check("una espera quitada no se resuelve con un fin posterior", seen.late === false)
  void cleared
}

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)
