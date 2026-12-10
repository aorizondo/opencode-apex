/**
 * Cron de cinco campos para `librarian.nightly`: minuto, hora, día del mes, mes y día de la semana,
 * en hora local. Sin dependencias: `*`, números, listas (`,`), rangos (`a-b`) y pasos (`*\/n`, `a-b/n`).
 * Como cron: si día del mes y día de la semana van restringidos, basta con que cumpla uno.
 */

export interface CronSpec {
  readonly minute: ReadonlySet<number>
  readonly hour: ReadonlySet<number>
  readonly dayOfMonth: ReadonlySet<number>
  readonly month: ReadonlySet<number>
  readonly dayOfWeek: ReadonlySet<number>
  readonly dayOfMonthAny: boolean
  readonly dayOfWeekAny: boolean
}

const RANGES: readonly [min: number, max: number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]

const FIELD = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/

/** Un campo → conjunto de valores; `null` si no es válido. El día de la semana 7 es domingo (0). */
function parseField(raw: string, [min, max]: readonly [number, number], isWeekday: boolean): Set<number> | null {
  const values = new Set<number>()
  for (const part of raw.split(",")) {
    const match = FIELD.exec(part)
    if (!match) return null
    const [, head, tail, step] = match
    const stepValue = step === undefined ? 1 : Number(step)
    if (stepValue < 1) return null
    let start: number
    let end: number
    if (head === "*") {
      start = min
      end = max
    } else {
      start = Number(head)
      end = tail !== undefined ? Number(tail) : step !== undefined ? max : start
    }
    if (start < min || end > max || start > end) return null
    for (let value = start; value <= end; value += stepValue) values.add(isWeekday && value === 7 ? 0 : value)
  }
  return values.size > 0 ? values : null
}

/** Cron de cinco campos → especificación; `null` si el texto no es un cron válido. */
export function parseCron(expression: string): CronSpec | null {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const parsed = fields.map((field, index) => parseField(field, RANGES[index]!, index === 4))
  if (parsed.some((set) => set === null)) return null
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parsed as Set<number>[]
  return {
    minute: minute!,
    hour: hour!,
    dayOfMonth: dayOfMonth!,
    month: month!,
    dayOfWeek: dayOfWeek!,
    dayOfMonthAny: fields[2]!.startsWith("*"),
    dayOfWeekAny: fields[4]!.startsWith("*"),
  }
}

/** ¿Cumple el instante (hora local, minuto) la especificación? */
export function cronMatches(spec: CronSpec, when: Date): boolean {
  if (!spec.minute.has(when.getMinutes()) || !spec.hour.has(when.getHours()) || !spec.month.has(when.getMonth() + 1)) return false
  const domOk = spec.dayOfMonth.has(when.getDate())
  const dowOk = spec.dayOfWeek.has(when.getDay())
  if (spec.dayOfMonthAny && spec.dayOfWeekAny) return true
  if (spec.dayOfMonthAny) return dowOk
  if (spec.dayOfWeekAny) return domOk
  return domOk || dowOk
}
