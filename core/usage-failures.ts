/**
 * `usage.failures` (WORKBENCH §2, W8): failure clusters of tool calls, grouped by instruction hash, agent or tool.
 * Read straight from the OpenCode DB (read-only, `openSource`) in the daemon worker, not from the rollup: the
 * rollup keeps no per-session instruction data. Policy refusals (apex guard, swarm, grants) are their own class
 * and never count in a rate; neither do user cancellations (`aborted`). Messages: 60 chars, digits masked,
 * secret-looking pairs redacted (risk 7).
 *
 * Instruction hash: the session's `instruction_state.initial_values` (instruction key → blob hash, verified in
 * OpenCode v2.6.6 packages/core/src/session/instruction-state.ts; `instructionDelta` values are blob hashes too),
 * hashed as one value. `rateBefore` is the rate of the previous hash the same agent ran with; `rateAfter` the rate
 * of this hash. Both are over the window only; a hash seen first before the window has its rate from the window
 * calls only.
 */

import { createHash } from "node:crypto"
import { Database } from "bun:sqlite"
import { classifyToolState, type ErrorClass } from "./usage-errors.js"
import { openSource } from "./usage-rollup.js"
import { DEFAULT_BUNDLES, compilePatterns } from "./patterns.js"
import { DAY_MS, UsageError } from "./usage-query.js"

export const FAILURE_GROUPS = ["instruction", "agent", "tool"] as const
export type FailureGroup = (typeof FAILURE_GROUPS)[number]

export interface FailuresOptions {
  readonly sourceDb: string
  readonly days: number
  readonly by: FailureGroup
  /** Epoch ms; default Date.now(). Tests pass a fixed value. */
  readonly now?: number
}

export interface InstructionRef {
  /** Instruction keys whose blob differs from the previous hash of the same agent (`(initial)` when none). */
  readonly key: string
  readonly hash: string
  /** First session time (epoch ms) with this hash. */
  readonly changedAt: number
  /** Rate of the previous hash, or null when it has no calls in the window. */
  readonly rateBefore: number | null
  /** Rate of this hash, or null when it has no calls in the window. */
  readonly rateAfter: number | null
}

export interface FailureSample {
  readonly sessionID: string
  readonly at: number
  readonly msg60: string
}

export interface FailureCluster {
  /** Hash, agent or tool name, depending on `by`. */
  readonly key: string
  /** Error class; never `ok`. `policy` clusters are kept apart from every other class. */
  readonly cls: ErrorClass
  readonly n: number
  readonly agents: string[]
  readonly tools: string[]
  readonly instruction?: InstructionRef
  readonly sample: FailureSample
}

export interface FailuresResult {
  readonly by: FailureGroup
  readonly days: number
  readonly from: number
  readonly to: number
  /** Finished tool calls in the window (completed or errored). */
  readonly calls: number
  /** Calls that failed for a reason other than policy or cancellation (the rate's numerator). */
  readonly failures: number
  readonly policy: number
  readonly aborted: number
  readonly clusters: FailureCluster[]
  readonly ms: number
}

/** Classes that count in a failure rate. `policy` and `aborted` are reported apart. */
const RATE_CLASSES: ReadonlySet<ErrorClass> = new Set<ErrorClass>(["tool-misuse", "env", "provider", "other"])
/**
 * Pairs whose value is a secret (keyword kept, value replaced by `<redacted>`). Runs after the token patterns.
 * Keys: token, secret, password, passwd, pwd, pass, key, api_key, apikey, authorization, cookie, credential(s), with
 * any prefix made of words and `-`/`_` (access_token, refresh_token, client_secret, x-api-key), and their camelCase
 * forms (SECRET_CAMEL). The keyword must be followed by the separator, so `keyboard=` or `passage` stay as they are. The `=` or `:` form also takes a quoted JSON
 * value ("password": "…", either quote style, escaped quotes inside included) and a `Bearer`/`Basic` scheme before an Authorization value.
 * A bare "Missing key foo" stays as it is; `api key` and `authorization` also count with whitespace (SECRET_SPACE).
 * Matching is case-insensitive.
 */
const SECRET_PAIR =
  /\b(?:[a-z0-9]+[-_])*(token|secret|password|passwd|pwd|pass|key|api[-_ ]?key|apikey|authorization|cookie|credentials?)["']?\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',;]+)/gi
/** camelCase keys (accessToken, refreshToken, clientSecret, privateKey, sessionToken): case-sensitive, so the keyword
 *  must start with a capital after a lower-case prefix and `monkey=` stays as it is. */
const SECRET_CAMEL =
  /\b[a-z][a-zA-Z0-9]*(Token|Secret|Password|Passwd|Pwd|Pass|Key|ApiKey|Apikey|Authorization|Cookie|Credentials?)["']?\s*[:=]\s*(?:(?:[Bb]earer|[Bb]asic)\s+)?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',;]+)/g
/** A Cookie or Set-Cookie header: every cookie after it is a secret, so the whole rest of the line goes. */
const COOKIE_HEADER = /\b(set-cookie|cookie)\s*[:=]\s*[^\r\n]*/gi
const SECRET_SPACE = /\b(api[-_ ]?key|authorization)\s+\S+/gi
/** Userinfo password of a URL (`https://user:pass@host`): the password only, user and host stay. */
const URL_PASSWORD = /(?<=\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s:/@]+:)[^\s/@]+(?=@)/.source
/**
 * Token patterns of apex redact (the default bundles: github, openai, jwt, bearer, env, database…), applied as
 * plain masking. Pure data, so it runs here in the worker; the redact engine itself needs the key and the
 * encrypted markers, which the worker does not have.
 */
const TOKEN_PATTERNS = compilePatterns([...DEFAULT_BUNDLES], [URL_PASSWORD], "medium")

/** Replaces every token-looking value with `<redacted>`, the way redact does before a text leaves a worker. */
function maskTokens(text: string): string {
  let out = text
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern.regex, (match) => (pattern.validate && !pattern.validate(match) ? match : "<redacted>"))
  }
  return out
}

/**
 * Error text as the store keeps it: tokens and secret pairs redacted, digits masked as `#`, at most 60 chars.
 * Masking runs before the cut, so a token is never shown half-cut. Input is capped first (the cut keeps 60 chars).
 */
export function msg60(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return maskTokens(raw.slice(0, 1000))
    .replace(COOKIE_HEADER, (_match, key: string) => `${key}=<redacted>`)
    .replace(SECRET_PAIR, (_match, key: string) => `${key}=<redacted>`)
    .replace(SECRET_CAMEL, (_match, key: string) => `${key}=<redacted>`)
    .replace(SECRET_SPACE, (_match, key: string) => `${key}=<redacted>`)
    .replace(/\d/g, "#")
    .slice(0, 60)
}

/** Stable hash of one session's instruction set (key-sorted pairs). */
export function instructionHash(values: Record<string, unknown>): string {
  const entries = Object.entries(values)
    .map(([key, hash]) => [key, String(hash)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 12)
}

interface Call {
  readonly session: string
  readonly agent: string
  readonly tool: string
  readonly outcome: ErrorClass | "ok"
  readonly msg: string
  readonly at: number
}

interface SessionInfo {
  readonly id: string
  readonly agent: string
  readonly createdAt: number
  readonly hash: string
  readonly values: Record<string, string>
}

const parse = (text: string): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Finished and failed tool calls since `from`. Only the fields the classes and samples need are read
 * (json_extract), never the whole part data (tool outputs); rows whose data is not JSON are skipped.
 */
function loadCalls(db: Database, from: number): Call[] {
  const rows = db
    .query(
      `SELECT p.session_id AS session, COALESCE(s.agent, '(none)') AS agent, p.time_created AS at,
              json_extract(p.data, '$.name') AS name,
              json_extract(p.data, '$.state.status') AS status,
              json_extract(p.data, '$.state.error.type') AS errorType,
              json_extract(p.data, '$.state.error.message') AS errorMessage
       FROM session_part p LEFT JOIN session_v2 s ON s.id = p.session_id
       WHERE p.type = 'tool' AND p.time_created >= ? AND json_valid(p.data)`,
    )
    .all(from) as {
    session: string
    agent: string
    at: number
    name: unknown
    status: unknown
    errorType: unknown
    errorMessage: unknown
  }[]
  const calls: Call[] = []
  for (const row of rows) {
    const outcome = classifyToolState({ status: row.status, error: { type: row.errorType, message: row.errorMessage } })
    if (outcome === undefined) continue
    calls.push({
      session: String(row.session),
      agent: String(row.agent),
      tool: typeof row.name === "string" ? row.name : "(none)",
      outcome,
      msg: row.status === "error" ? msg60(row.errorMessage) : "",
      at: Number(row.at),
    })
  }
  return calls
}

/**
 * Sessions read for the instruction view: the newest ones, as the usage worker bounds its own queries
 * (daemon/usage-worker.ts SESSIONS_LIMIT). Below the cap the result is the same as reading them all; above it, an
 * instruction set first seen before the newest SESSIONS_CAP sessions dates from the oldest session kept.
 */
export const SESSIONS_CAP = 5000

/** The newest SESSIONS_CAP sessions with their instruction hash; sessions without an instruction row get hash `(none)`. */
function loadSessions(db: Database): SessionInfo[] {
  const sessions = db
    .query("SELECT id, COALESCE(agent, '(none)') AS agent, time_created AS createdAt FROM session_v2 ORDER BY time_created DESC LIMIT ?")
    .all(SESSIONS_CAP) as { id: string; agent: string; createdAt: number }[]
  let states = new Map<string, Record<string, string>>()
  try {
    // Only the instruction rows of the sessions kept, so a large instruction_state is never read whole.
    const rows = db
      .query(
        `SELECT i.session_id AS id, i.initial_values AS values_json FROM instruction_state i
         JOIN (SELECT id FROM session_v2 ORDER BY time_created DESC LIMIT ?) s ON s.id = i.session_id`,
      )
      .all(SESSIONS_CAP) as { id: string; values_json: string }[]
    for (const row of rows) {
      const values = parse(row.values_json)
      if (values) states.set(String(row.id), values as Record<string, string>)
    }
  } catch {
    // No instruction_state table (older OpenCode): every session is `(none)`.
    states = new Map()
  }
  return sessions.map((s) => {
    const values = states.get(s.id)
    return {
      id: s.id,
      agent: s.agent,
      createdAt: Number(s.createdAt),
      hash: values ? instructionHash(values) : "(none)",
      values: values ?? {},
    }
  })
}

interface Acc {
  n: number
  agents: Set<string>
  tools: Set<string>
  sample: { sessionID: string; at: number; msg60: string }
}

/** Keys whose blob differs between two instruction sets (`(initial)` when there is no previous set). */
function changedKeys(previous: Record<string, string> | undefined, next: Record<string, string>): string {
  if (!previous) return "(initial)"
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])].sort()
  const changed = keys.filter((k) => previous[k] !== next[k])
  return changed.length > 0 ? changed.join("+") : "(initial)"
}

/**
 * Failure clusters of the window. Each cluster is one (group key, class) pair; `n` counts the calls of that class.
 * The `sample` is the latest call of the cluster. Clusters are sorted by n (desc), then key.
 */
export function usageFailures(options: FailuresOptions): FailuresResult {
  const started = performance.now()
  if (!Number.isInteger(options.days) || options.days < 1 || options.days > 365) throw new UsageError("bad-input", "days must be an integer from 1 to 365")
  if (!(FAILURE_GROUPS as readonly string[]).includes(options.by)) throw new UsageError("bad-input", "by must be instruction, agent or tool")
  const now = options.now ?? Date.now()
  const from = now - options.days * DAY_MS

  const db = openSource(options.sourceDb)
  let calls: Call[]
  let sessions: SessionInfo[]
  try {
    calls = loadCalls(db, from)
    sessions = loadSessions(db)
  } finally {
    db.close()
  }

  const hashOfSession = new Map(sessions.map((s) => [s.id, s.hash] as const))
  const groupKey = (c: Call): string => {
    if (options.by === "agent") return c.agent
    if (options.by === "tool") return c.tool
    return hashOfSession.get(c.session) ?? "(none)"
  }

  // Per hash: calls and rate-counted failures in the window.
  const hashTotals = new Map<string, { calls: number; failures: number }>()
  const clusters = new Map<string, Acc & { key: string; cls: ErrorClass }>()
  let policy = 0
  let aborted = 0
  let failures = 0
  for (const c of calls) {
    const hash = hashOfSession.get(c.session) ?? "(none)"
    const totals = hashTotals.get(hash) ?? { calls: 0, failures: 0 }
    totals.calls++
    if (c.outcome !== "ok" && RATE_CLASSES.has(c.outcome)) {
      totals.failures++
      failures++
    }
    hashTotals.set(hash, totals)
    if (c.outcome === "policy") policy++
    if (c.outcome === "aborted") aborted++
    if (c.outcome === "ok") continue

    const key = groupKey(c)
    const id = `${key}\u0000${c.outcome}`
    const acc = clusters.get(id) ?? { key, cls: c.outcome, n: 0, agents: new Set<string>(), tools: new Set<string>(), sample: { sessionID: c.session, at: c.at, msg60: "" } }
    acc.n++
    acc.agents.add(c.agent)
    acc.tools.add(c.tool)
    if (c.at >= acc.sample.at) acc.sample = { sessionID: c.session, at: c.at, msg60: c.msg }
    clusters.set(id, acc)
  }

  const rate = (hash: string): number | null => {
    const t = hashTotals.get(hash)
    return t && t.calls > 0 ? t.failures / t.calls : null
  }

  // Per hash: first session, its agent and values, and the previous hash of that agent.
  const firstOf = new Map<string, SessionInfo>()
  for (const s of [...sessions].sort((a, b) => a.createdAt - b.createdAt)) if (!firstOf.has(s.hash)) firstOf.set(s.hash, s)
  const instructionOf = (hash: string): InstructionRef | undefined => {
    const first = firstOf.get(hash)
    if (!first || hash === "(none)") return undefined
    let previous: SessionInfo | undefined
    for (const s of sessions) {
      if (s.agent === first.agent && s.createdAt < first.createdAt && s.hash !== hash && (!previous || s.createdAt > previous.createdAt)) previous = s
    }
    const before = previous ? rate(previous.hash) : null
    return {
      key: changedKeys(previous?.values, first.values),
      hash,
      changedAt: first.createdAt,
      rateBefore: before,
      rateAfter: rate(hash),
    }
  }

  const out: FailureCluster[] = [...clusters.values()]
    .map((acc) => {
      const base = { key: acc.key, cls: acc.cls, n: acc.n, agents: [...acc.agents].sort(), tools: [...acc.tools].sort(), sample: acc.sample }
      if (options.by !== "instruction") return base
      const instruction = instructionOf(acc.key)
      return instruction ? { ...base, instruction } : base
    })
    .sort((a, b) => b.n - a.n || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || (a.cls < b.cls ? -1 : 1))

  return {
    by: options.by,
    days: options.days,
    from,
    to: now,
    calls: calls.length,
    failures,
    policy,
    aborted,
    clusters: out,
    ms: Math.round(performance.now() - started),
  }
}
