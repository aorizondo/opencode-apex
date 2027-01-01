/**
 * What each slash command does, as OpenCode's list shows it. The key is the command's name, which is never translated, and neither are the
 * words typed after it. OpenCode keeps one list for every window: it follows the language of the one used last (core/language.ts).
 */
export const EN = {
  "advisor-stats": "Show the permission advisor's figures: decisions, model in use, pauses and quota limits",
  "apex-call-shortcut": "Set a global keyboard shortcut for the voice call [install [keys] | remove | status] (default Meta+Shift+L)",
  "apex-config": "Show where each apex setting comes from, and what is ignored and why",
  "apex-config-migrate": "Move the old opencode-apex.jsonc files to their new places [global|project|project-file|personal]",
  "apex-flags": "Show, apply or undo the OpenCode flags apex recommends [view|apply|undo]",
  "apex-grants": "List or revoke the permissions apex remembers [revoke <id> | clear | stats]",
  "apex-guard": "Show what the guard decided [allow|deny|ask] [agent] [count]",
  "apex-memory-import": "Import Claude Code memories into apex memory [claude [--project <dir>] [--dry-run] | claude --undo]",
  "apex-memory-store": "Where apex memory lives: status, move to OpenCode's folder or back [status | move opencode|apex [--dry-run] | back | undo]",
  "apex-plan": "Show this task's plan [list | <id>] (list shows every plan on this machine)",
  "apex-plan-approve": "Approve the plan's pending steps in a form (uncheck any you do not want)",
  "apex-risk": "Show what the risk classes in report mode would have asked [<class>]",
  "apex-swarm": "Show swarm figures, or what each agent may do [permissions | baseline <member> | canary <models…>]",
  "apex-tour": "Take a tour of apex: what it did for you, live demos, what is new [redact]",
  "browser-target":
    "Choose the browser that serves browser.*: external (CDP), in-app (desktop app), or auto [external|in-app|auto] [port, ws:// address or profile folder]",
  "learn-approve": "Approve a learning proposal [<id>|all] (/learn-pending lists them)",
  "learn-consolidate": "Tidy apex memory now (uses a model only when there is something to tidy)",
  "learn-pending": "Approve queued learning proposals in a form",
  "learn-pin": "Keep a learned skill: the nightly tidy-up never archives it [<id>]",
  "learn-promote": "Copy a learned skill to your skills folder [<id>] [--force]",
  "learn-reject": "Reject a learning proposal [<id>|all]",
  "learn-rollback": "Undo the last write of a learned skill or of memory [<id>|wiki|last]",
  "learn-show": "Show a whole learning proposal [<id>]",
  "learn-unpin": "Stop keeping a learned skill: the nightly tidy-up may archive it again [<id>]",
  "memory-sync": "Sync apex memory with its git repository [now|status|force]",
}

export type CommandName = keyof typeof EN

export const ES: Record<CommandName, string> = {
  "advisor-stats": "Muestra las cifras del asesor de permisos: decisiones, modelo en uso, pausas y límites de cuota",
  "apex-call-shortcut": "Configura un atajo de teclado global para la llamada de voz [install [teclas] | remove | status] (de serie, Meta+Shift+L)",
  "apex-config": "Muestra de dónde sale cada ajuste de apex, qué se ignora y por qué",
  "apex-config-migrate": "Lleva los archivos antiguos opencode-apex.jsonc a su sitio nuevo [global|project|project-file|personal]",
  "apex-flags": "Muestra, aplica o deshace las opciones experimentales de OpenCode que apex recomienda [view|apply|undo]",
  "apex-grants": "Lista o retira los permisos que apex recuerda [revoke <id> | clear | stats]",
  "apex-guard": "Muestra lo que decidió la guardia [allow|deny|ask] [agente] [cantidad]",
  "apex-memory-import": "Importa los recuerdos de Claude Code a la memoria de apex [claude [--project <carpeta>] [--dry-run] | claude --undo]",
  "apex-memory-store": "Dónde está la memoria de apex: verlo, llevarla a la carpeta de OpenCode o traerla de vuelta [status | move opencode|apex [--dry-run] | back | undo]",
  "apex-plan": "Muestra el plan de esta tarea [list | <id>] (list enseña todos los planes de este equipo)",
  "apex-plan-approve": "Aprueba en un formulario los pasos pendientes del plan (desmarca los que no quieras)",
  "apex-risk": "Muestra lo que habrían preguntado las clases de riesgo en modo informe [<clase>]",
  "apex-swarm": "Muestra las cifras del enjambre o lo que puede hacer cada agente [permissions | baseline <miembro> | canary <modelos…>]",
  "apex-tour": "Recorre apex: lo que ha hecho por ti, demostraciones en vivo y novedades [redact]",
  "browser-target":
    "Elige el navegador de browser.*: external (CDP), in-app (la aplicación de escritorio) o auto [external|in-app|auto] [puerto, dirección ws:// o carpeta de perfil]",
  "learn-approve": "Aprueba una propuesta de aprendizaje [<id>|all] (/learn-pending las lista)",
  "learn-consolidate": "Ordena ahora la memoria de apex (usa un modelo solo si hay algo que ordenar)",
  "learn-pending": "Aprueba en un formulario las propuestas de aprendizaje en espera",
  "learn-pin": "Conserva una habilidad aprendida: la limpieza nocturna no la archiva nunca [<id>]",
  "learn-promote": "Copia una habilidad aprendida a tu carpeta de habilidades [<id>] [--force]",
  "learn-reject": "Rechaza una propuesta de aprendizaje [<id>|all]",
  "learn-rollback": "Deshace el último cambio de una habilidad aprendida o de la memoria [<id>|wiki|last]",
  "learn-show": "Muestra entera una propuesta de aprendizaje [<id>]",
  "learn-unpin": "Deja de conservar una habilidad aprendida: la limpieza nocturna puede volver a archivarla [<id>]",
  "memory-sync": "Sincroniza la memoria de apex con su repositorio git [now|status|force]",
}
