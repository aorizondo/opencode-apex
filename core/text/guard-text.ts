/** `/apex-guard` (guard.ts). The report the model asks for (`apex_guard_report`) stays in English in guard.ts. */
export const EN = {
  header: "[apex · guard] mode={mode} · fallback={fallback} · {n} decisions recorded",
  empty: "no decisions recorded yet",
  summary: "summary (allow/deny/ask per agent):",
  noMatch: "no decisions match the filter",
  last: "last {n} (most recent first):",
  rule: "rule",
  reportNote: 'mode "report": the → column shows what WOULD have been applied; the permission was not touched.',
}

export const ES: Record<keyof typeof EN, string> = {
  header: "[apex · guardia] mode={mode} · fallback={fallback} · {n} decisiones anotadas",
  empty: "aún no hay decisiones anotadas",
  summary: "resumen (allow/deny/ask por agente):",
  noMatch: "ninguna decisión encaja con el filtro",
  last: "últimas {n} (la más reciente primero):",
  rule: "regla",
  reportNote: 'modo "report": la columna → dice lo que se HABRÍA aplicado; el permiso no se tocó.',
}
