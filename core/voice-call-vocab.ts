/**
 * The cold vocabulary of a call (2.4.42), found by code with no model: the terms of the session and its project (mode session) or of the
 * recent projects and sessions (mode butler): project and remote names, dependencies, branches, file names, identifiers and rare words of
 * the conversation. Reuses core/voice/known-terms.ts. Ranked by closeness and rarity, capped (core/voice/vocab.ts),
 * and every term passes `safeTerm`: no secret, token, path, email, phone or address, and the redaction engine has the last word.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { helpersDirectory } from "./helper-dir.js"
import { serverJson } from "./ui-server.js"
import { projectLines } from "./voice-call-butler.js"
import { messagesOf } from "./voice/call.js"
import { recentOf } from "./voice/butler.js"
import { knownTerms } from "./voice/known-terms.js"
import { rankTerms, safeTerm, termsInText, VOCAB_MAX, type Candidate } from "./voice/vocab.js"

/** Names every project has, tools everybody uses: not what a person would say to be understood. Only for the cold list. */
const GENERIC = new Set("index utils util config types readme src lib app package packages main test tests spec mod init setup build dist docs doc typescript javascript vitest jest eslint prettier lodash react vue webpack vite tsconfig license changelog makefile dockerfile node".split(" "))
/** Text without what must never become a term: addresses, emails, paths, keys. */
const scrub = (text: string): string => text.replace(/\S+@\S+/g, " ").replace(/\S*:\/\/\S*/g, " ").replace(/\S*[\\/]\S+/g, " ").replace(/\b(?:sk|pk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g, " ").replace(/\S{30,}/g, " ")
const compact = (term: string): string => term.toLowerCase().replace(/[^a-z0-9]/g, "")

const SOURCE_DIRS = ["", "src", "lib", "core", "app", "packages", "cmd"]
const SKIP = /^(node_modules|dist|build|target|vendor|coverage|\.|__)/

/** Local branch names of a repository, from `.git` only (no process). */
export function branchNames(directory: string, max = 30): string[] {
  const git = join(directory, ".git")
  const out: string[] = []
  try {
    const head = readFileSync(join(git, "HEAD"), "utf8").trim()
    const m = /^ref: refs\/heads\/(.+)$/.exec(head)
    if (m) out.push(m[1]!)
  } catch {
    return out
  }
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (depth > 2 || out.length >= max) return
    let entries: import("node:fs").Dirent[] = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (out.length >= max) return
      if (e.isDirectory()) walk(join(dir, e.name), `${prefix}${e.name}/`, depth + 1)
      else out.push(`${prefix}${e.name}`)
    }
  }
  walk(join(git, "refs", "heads"), "", 0)
  return out
}

/** File and folder NAMES (never paths) of the project's top levels, without extension. */
export function fileNames(directory: string, max = 80): string[] {
  const out = new Set<string>()
  for (const sub of SOURCE_DIRS) {
    const dir = sub === "" ? directory : join(directory, sub)
    if (!existsSync(dir)) continue
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (out.size >= max) break
        if (SKIP.test(e.name)) continue
        out.add(e.isFile() ? e.name.replace(/\.[A-Za-z0-9]+$/, "").replace(/\.(test|spec|d)$/, "") : e.name)
      }
    } catch {
      // unreadable folder: nothing from it
    }
  }
  return [...out]
}

export interface VocabInput {
  /** The folder of the session on screen, when the call has one. */
  readonly directory?: string
  /** Other project folders, most recent first. */
  readonly projects?: readonly string[]
  /** Text near the call: the end of the conversation of the session on screen. */
  readonly conversation?: readonly string[]
  /** Titles of recent sessions. */
  readonly titles?: readonly string[]
  readonly redact?: (text: string) => string | undefined
  /** At most this many terms. */
  readonly max?: number
}

/** The terms of a call, best first. Without a redaction engine nothing is returned: terms leave for a model. */
export function coldVocabulary(input: VocabInput): string[] {
  if (input.redact && input.redact("") === undefined) return []
  const found: Candidate[] = []
  const add = (term: string, near: number): void => {
    const safe = safeTerm(term, input.redact)
    if (safe && !GENERIC.has(compact(safe))) found.push({ term: safe, near })
  }
  const project = (directory: string, near: number): void => {
    add(basename(directory), near)
    for (const term of knownTerms([directory]).values()) add(term, near)
    for (const branch of branchNames(directory)) add(branch, near - 1)
    for (const name of fileNames(directory)) add(name, near - 1)
  }
  if (input.directory) project(input.directory, 3)
  for (const text of input.conversation ?? []) for (const term of termsInText(scrub(text))) add(term, 3)
  for (const directory of (input.projects ?? []).filter((d) => d !== input.directory).slice(0, 6)) project(directory, 1)
  for (const title of input.titles ?? []) for (const term of termsInText(scrub(title))) add(term, 1)
  return rankTerms(found, input.max ?? VOCAB_MAX)
}

// ---------------------------------------------------------------------------
// The live sources
// ---------------------------------------------------------------------------

/** The cold vocabulary of a call from the live OpenCode server: the session on screen and its project, and in mode butler the recent projects and sessions. */
export function liveVocabulary(redact: (text: string) => string | undefined): (input: { sessionID: string; directory: string; mode: "session" | "butler" | "direct" }) => Promise<string[]> {
  return async ({ sessionID, directory, mode }) => {
    const json = serverJson(directory || helpersDirectory())
    const body = async (route: string): Promise<unknown> => {
      const reply = await json("GET", route).catch(() => null)
      return reply && reply.status < 300 ? reply.body : null
    }
    const conversation = sessionID === "" ? [] : recentOf(messagesOf(await body(`/api/session/${encodeURIComponent(sessionID)}/message?limit=30`)), 12).split("\n")
    const projects = mode === "butler" ? projectLines(await body("/api/project"), "", 6).map((line) => line.split(" | ").slice(1).join(" | ")) : []
    const sessions = mode === "butler" ? await body("/api/session?limit=30&parentID=null&archived=false") : null
    const titles = Array.isArray(sessions) ? sessions.map((s: { title?: unknown }) => (typeof s.title === "string" ? s.title : "")) : []
    return coldVocabulary({ ...(directory ? { directory } : {}), projects, conversation, titles, redact })
  }
}
