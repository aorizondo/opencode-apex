/**
 * Apex learn — propuestas y disparador de revisiones (docs/design/LEARN.md, «Aprendizaje»).
 *
 * Funciones puras: validación de lo que manda el advisor con `apex_advisor_propose`, la
 * regla de cuándo toca una revisión por inactividad, identificadores y nombres de skill, y
 * el aviso de orden con `idle-compact`.
 */

import { randomUUID } from "node:crypto"

export const PROPOSAL_TYPES = ["skill", "skill.suggest", "lesson", "preference", "correction"] as const
export type ProposalType = (typeof PROPOSAL_TYPES)[number]
export const CONFIDENCE_LEVELS = ["low", "medium", "high"] as const
export type Confidence = (typeof CONFIDENCE_LEVELS)[number]
/** Propuestas por llamada: más de estas se rechazan (LEARN.md: ruido). */
export const MAX_PROPOSALS_PER_CALL = 5

export const TITLE_MAX = 120
export const BODY_MAX = 1500
export const EVIDENCE_MAX = 400

export interface ProposalInput {
  readonly type: ProposalType
  readonly title: string
  readonly body: string
  readonly evidence: string
  readonly project?: string
  readonly person?: string
  readonly confidence: Confidence
}

export type ValidationResult = { readonly ok: true; readonly value: ProposalInput } | { readonly ok: false; readonly error: string }

/** Una cita literal: texto entre comillas («…», "…", “…”). */
export function citedQuote(evidence: string): boolean {
  return /["«“][^"»”]{2,}["»”]/.test(evidence)
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")

/** Valida una propuesta tal como llega de la herramienta. Sin valores por defecto que oculten errores. */
export function validateProposal(raw: unknown): ValidationResult {
  if (typeof raw !== "object" || raw === null) return { ok: false, error: "the proposal is not an object" }
  const r = raw as Record<string, unknown>
  const type = text(r.type) as ProposalType
  if (!(PROPOSAL_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `type must be one of ${PROPOSAL_TYPES.join(", ")}` }
  }
  const title = text(r.title)
  if (title.length < 3 || title.length > TITLE_MAX) return { ok: false, error: `title must be 3 to ${TITLE_MAX} characters` }
  const body = text(r.body)
  if (body.length === 0 || body.length > BODY_MAX) return { ok: false, error: `body must be 1 to ${BODY_MAX} characters` }
  const evidence = text(r.evidence)
  if (evidence.length === 0 || evidence.length > EVIDENCE_MAX) {
    return { ok: false, error: `evidence is required (quote or concrete step, up to ${EVIDENCE_MAX} characters)` }
  }
  if (type === "preference" && !citedQuote(evidence)) {
    return { ok: false, error: "a preference needs the person's literal quote in quotation marks in evidence" }
  }
  const confidence = (text(r.confidence) || "medium") as Confidence
  if (!(CONFIDENCE_LEVELS as readonly string[]).includes(confidence)) {
    return { ok: false, error: `confidence must be ${CONFIDENCE_LEVELS.join(", ")}` }
  }
  const project = text(r.project)
  const person = text(r.person)
  return {
    ok: true,
    value: {
      type,
      title,
      body,
      evidence,
      confidence,
      ...(project ? { project } : {}),
      ...(person ? { person } : {}),
    },
  }
}

export interface ReviewCounts {
  readonly idleMinutes: number
  readonly userTurns: number
  readonly toolCalls: number
}

export interface ReviewThresholds {
  readonly afterIdleMinutes: number
  readonly minUserTurns: number
  readonly minToolCalls: number
}

/**
 * ¿Toca revisar el árbol? Ociosidad de al menos `afterIdleMinutes`, y desde la última revisión
 * al menos `minUserTurns` mensajes del usuario o `minToolCalls` llamadas (LEARN.md, «Inactividad»).
 */
export function reviewDue(counts: ReviewCounts, thresholds: ReviewThresholds): boolean {
  if (counts.idleMinutes < thresholds.afterIdleMinutes) return false
  return counts.userTurns >= thresholds.minUserTurns || counts.toolCalls >= thresholds.minToolCalls
}

/** Aviso de orden con `idle-compact`: la revisión debe correr antes de la compactación. */
export function idleOrderWarning(learnAfterMinutes: number, idleCompactAfterMinutes?: number): string | undefined {
  if (idleCompactAfterMinutes === undefined || learnAfterMinutes < idleCompactAfterMinutes) return undefined
  return `advisor.learn.afterIdleMinutes (${learnAfterMinutes}) debe ser menor que idleCompact.afterMinutes (${idleCompactAfterMinutes}): la revisión de aprendizaje tiene que correr antes de compactar`
}

/** Id estable y corto de una propuesta. */
export function proposalId(): string {
  return `prop_${randomUUID().replace(/-/g, "").slice(0, 10)}`
}

/** Minúsculas ASCII con guiones; sin acentos ni símbolos. */
export function slugify(title: string): string {
  const slug = title
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
  return slug.length > 0 ? slug : "propuesta"
}

/** Nombre de la skill aprendida para un título: prefijo `learned-` (LEARN.md, «Skills aprendidas»). */
export function learnedSkillId(title: string): string {
  return `learned-${slugify(title)}`
}

const LEARNED_ID = /^learned-[a-z0-9][a-z0-9-]{0,59}$/

/** ¿Es un id de skill aprendida válido? Solo ese se escribe en disco. */
export function isLearnedSkillId(id: string): boolean {
  return LEARNED_ID.test(id)
}
