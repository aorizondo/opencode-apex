/** The words of the workbench Proposals tab, in the interface language: Spanish for `es*`, English for everything else. */
import { makeSay } from "./i18n"

export const EN = {
  "tab.title": "Proposals",

  // Filters
  "filter.all": "All",
  "filter.pending": "Pending",
  "filter.applied": "Applied",
  "filter.rejected": "Rejected",
  "filter.reverted": "Reverted",
  "filter.allKinds": "All kinds",
  "filter.statusLabel": "Filter by status",
  "filter.kindLabel": "Filter by kind",

  // Kinds and statuses
  "kind.memory": "Memory",
  "kind.route": "Model route",
  "kind.prompt": "Prompt",
  "kind.userFile": "Your file",
  "kind.maintenance": "Maintenance",
  "kind.hex": "Dictation vocabulary",
  "status.pending": "pending",
  "status.applied": "applied",
  "status.rejected": "rejected",
  "status.reverted": "reverted",

  // Card
  "card.badge": "apex",
  "card.title": "{kind} · {status}",
  "card.autonomy": "Autonomy: {level}",
  "card.autonomyUnknown": "Autonomy: unknown",
  "card.ceiling": "Limit: {ceiling}",
  "card.ceilingNow": "Limit: {ceiling} · now: {effective}",
  "card.mode": "Applied: {mode}",
  "card.moreEvidence.one": "… {count} more line of evidence",
  "card.moreEvidence.other": "… {count} more lines of evidence",
  "card.moreDiff.one": "… {count} more line of changes",
  "card.moreDiff.other": "… {count} more lines of changes",
  "level.manual": "view only",
  "level.supervised": "needs your approval",
  "level.unattended": "can apply on its own",
  "level.none": "none (view only)",
  "mode.supervised": "with your approval",
  "mode.unattended": "on its own",

  // Watch and pending
  "watch.regressed": "It got worse while being watched: undoing it is suggested.",
  "watch.closed": "Watching has ended: the change stays.",
  "watch.until": "Being watched until {time}.",
  "pending.userFile": "apex never changes your own files (such as AGENTS.md or skills). Apply this one yourself, following the changes shown.",
  "pending.manual": "Autonomy is set to view only, so nothing is applied.",
  "pending.ceiling": "This kind of change always waits for your approval.",
  "pending.default": "Waits for your approval.",

  // Actions
  "action.reject": "Reject",
  "action.approve": "Approve",
  "action.revert": "Revert",
  "action.cancel": "Cancel",
  "action.confirm": "Confirm",
  "confirm.approve": "Apply this change now? apex watches it afterwards and suggests undoing it if things get worse.",
  "confirm.revert": "Undo this change and go back to how things were before?",

  // States and replies
  "loading": "Loading the proposals…",
  "working": "Working…",
  "empty": "No proposals yet.",
  "emptyFiltered": "No proposals match these filters.",
  "error": "Could not load the proposals: {error}",
  "retry": "Try again",
  "reply.noAnswer": "apex did not answer. Try again.",
  "reply.status": "Status: {status}",
  "reply.done": "Done.",
}

export const ES: Record<keyof typeof EN, string> = {
  "tab.title": "Propuestas",

  "filter.all": "Todas",
  "filter.pending": "Pendientes",
  "filter.applied": "Aplicadas",
  "filter.rejected": "Rechazadas",
  "filter.reverted": "Revertidas",
  "filter.allKinds": "Todos los tipos",
  "filter.statusLabel": "Filtrar por estado",
  "filter.kindLabel": "Filtrar por tipo",

  "kind.memory": "Memoria",
  "kind.route": "Ruta de modelo",
  "kind.prompt": "Instrucción",
  "kind.userFile": "Archivo tuyo",
  "kind.maintenance": "Mantenimiento",
  "kind.hex": "Vocabulario de dictado",
  "status.pending": "pendiente",
  "status.applied": "aplicada",
  "status.rejected": "rechazada",
  "status.reverted": "revertida",

  "card.badge": "apex",
  "card.title": "{kind} · {status}",
  "card.autonomy": "Autonomía: {level}",
  "card.autonomyUnknown": "Autonomía: desconocida",
  "card.ceiling": "Límite: {ceiling}",
  "card.ceilingNow": "Límite: {ceiling} · ahora: {effective}",
  "card.mode": "Aplicada: {mode}",
  "card.moreEvidence.one": "… {count} línea más de evidencia",
  "card.moreEvidence.other": "… {count} líneas más de evidencia",
  "card.moreDiff.one": "… {count} línea más de cambios",
  "card.moreDiff.other": "… {count} líneas más de cambios",
  "level.manual": "solo ver",
  "level.supervised": "necesita tu aprobación",
  "level.unattended": "puede aplicarse sola",
  "level.none": "ninguno (solo ver)",
  "mode.supervised": "con tu aprobación",
  "mode.unattended": "por sí sola",

  "watch.regressed": "Empeoró mientras se vigilaba: se sugiere deshacerla.",
  "watch.closed": "La vigilancia terminó: el cambio se queda.",
  "watch.until": "Vigilada hasta {time}.",
  "pending.userFile": "apex nunca cambia tus propios archivos (como AGENTS.md o las skills). Aplícala tú, siguiendo los cambios que se muestran.",
  "pending.manual": "La autonomía está en solo ver, así que no se aplica nada.",
  "pending.ceiling": "Este tipo de cambio siempre espera tu aprobación.",
  "pending.default": "Espera tu aprobación.",

  "action.reject": "Rechazar",
  "action.approve": "Aprobar",
  "action.revert": "Revertir",
  "action.cancel": "Cancelar",
  "action.confirm": "Confirmar",
  "confirm.approve": "¿Aplicar este cambio ahora? apex lo vigila después y sugiere deshacerlo si las cosas empeoran.",
  "confirm.revert": "¿Deshacer este cambio y volver a como estaba antes?",

  "loading": "Cargando las propuestas…",
  "working": "Trabajando…",
  "empty": "Aún no hay propuestas.",
  "emptyFiltered": "Ninguna propuesta coincide con estos filtros.",
  "error": "No se pudieron cargar las propuestas: {error}",
  "retry": "Reintentar",
  "reply.noAnswer": "apex no respondió. Inténtalo de nuevo.",
  "reply.status": "Estado: {status}",
  "reply.done": "Hecho.",
}

export const say = makeSay(EN, ES)
export type ProposalsKey = keyof typeof EN
