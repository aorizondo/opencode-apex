// A small runner for the machines suites. Each test file is a script, run with `bun test/<name>.test.ts`: it prints one
// line per check and exits non-zero on failure. The vocabulary (describe, test, beforeAll, afterAll, expect) is the one of
// bun:test, so the suites read the same as their upstream. Unofficial: not affiliated with or supported by OpenCode.
// Tests only.

type Body = () => unknown

interface Group {
  readonly name: string
  readonly before: Body[]
  readonly after: Body[]
  readonly tests: Array<{ readonly name: string; readonly body: Body; readonly timeoutMs: number }>
  readonly groups: Group[]
}

const root: Group = { name: "", before: [], after: [], tests: [], groups: [] }
let current: Group = root
let passed = 0
let failed = 0

export const describe = (name: string, body: () => void) => {
  const group: Group = { name, before: [], after: [], tests: [], groups: [] }
  const parent = current
  parent.groups.push(group)
  current = group
  body()
  current = parent
}

export const test = (name: string, body: Body, timeoutMs = 60_000) => {
  current.tests.push({ name, body, timeoutMs })
}

export const beforeAll = (body: Body, _timeoutMs?: number) => {
  current.before.push(body)
}

export const afterAll = (body: Body, _timeoutMs?: number) => {
  current.after.push(body)
}

const show = (value: unknown) => {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

const messageOf = (value: unknown) => (value instanceof Error ? value.message : String(value))

class Failure extends Error {}

const check = (ok: boolean, message: string) => {
  if (!ok) throw new Failure(message)
}

const matchesError = (thrown: unknown, match?: unknown) => {
  if (match === undefined) return true
  if (typeof match === "function") return thrown instanceof (match as new (...args: any[]) => unknown)
  if (match instanceof RegExp) return match.test(messageOf(thrown))
  return messageOf(thrown).includes(String(match))
}

const matchers = (actual: any, negate: boolean) => {
  const verdict = (ok: boolean, message: string) => check(negate ? !ok : ok, (negate ? "not: " : "") + message)
  return {
    toBe: (expected: unknown) => verdict(Object.is(actual, expected), `expected ${show(actual)} to be ${show(expected)}`),
    toEqual: (expected: unknown) => verdict(Bun.deepEquals(actual, expected, true), `expected ${show(actual)} to equal ${show(expected)}`),
    toMatchObject: (partial: Record<string, unknown>) =>
      verdict(
        Object.entries(partial).every(([key, value]) => Bun.deepEquals(actual?.[key], value, true)),
        `expected ${show(actual)} to match ${show(partial)}`,
      ),
    toContain: (part: unknown) =>
      verdict(
        typeof actual === "string" ? actual.includes(String(part)) : Array.isArray(actual) && actual.includes(part),
        `expected ${show(actual)} to contain ${show(part)}`,
      ),
    toMatch: (pattern: RegExp) => verdict(pattern.test(String(actual)), `expected ${show(actual)} to match ${pattern}`),
    toBeInstanceOf: (kind: new (...args: any[]) => unknown) => verdict(actual instanceof kind, `expected an instance of ${kind.name}`),
    toBeLessThan: (limit: number) => verdict(actual < limit, `expected ${actual} to be less than ${limit}`),
    toBeGreaterThan: (limit: number) => verdict(actual > limit, `expected ${actual} to be greater than ${limit}`),
    toHaveLength: (length: number) => verdict(actual?.length === length, `expected length ${length}, got ${actual?.length}`),
    toBeUndefined: () => verdict(actual === undefined, `expected ${show(actual)} to be undefined`),
    toThrow: (match?: unknown) => {
      let threw = false
      let thrown: unknown
      try {
        actual()
      } catch (cause) {
        threw = true
        thrown = cause
      }
      verdict(threw && matchesError(thrown, match), `expected a throw matching ${String(match)}, got ${threw ? messageOf(thrown) : "none"}`)
    },
  }
}

export const expect = (actual: any) => ({
  ...matchers(actual, false),
  not: matchers(actual, true),
  rejects: {
    toThrow: async (match?: unknown) => {
      let threw = false
      let thrown: unknown
      try {
        await actual
      } catch (cause) {
        threw = true
        thrown = cause
      }
      check(threw && matchesError(thrown, match), `expected a rejection matching ${String(match)}, got ${threw ? messageOf(thrown) : "none"}`)
    },
  },
})

/** A check that does not finish in time fails, so a hung suite ends with a line that names it. */
const withTimeout = <T>(work: unknown, ms: number, name: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Failure(`timed out after ${ms} ms: ${name}`)), ms)
  })
  return Promise.race([Promise.resolve(work) as Promise<T>, limit]).finally(() => clearTimeout(timer)) as Promise<T>
}

const runGroup = async (group: Group, depth: number): Promise<void> => {
  const pad = "  ".repeat(depth)
  if (group.name) console.log(`${pad}## ${group.name}`)
  for (const hook of group.before)
    try {
      await hook()
    } catch (cause) {
      failed++
      console.log(`${pad}  ✗ beforeAll — ${messageOf(cause)}`)
    }
  for (const entry of group.tests) {
    try {
      await withTimeout(entry.body(), entry.timeoutMs, entry.name)
      passed++
      console.log(`${pad}  ✓ ${entry.name}`)
    } catch (cause) {
      failed++
      console.log(`${pad}  ✗ ${entry.name} — ${messageOf(cause)}`)
    }
  }
  for (const child of group.groups) await runGroup(child, depth + 1)
  for (const hook of group.after)
    try {
      await hook()
    } catch (cause) {
      failed++
      console.log(`${pad}  ✗ afterAll — ${messageOf(cause)}`)
    }
}

/** Runs every registered test, prints the totals and exits: 0 when every check passed, 1 otherwise. */
export const runAll = async () => {
  await runGroup(root, 0)
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}
