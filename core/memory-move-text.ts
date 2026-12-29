/**
 * Texts of `/apex-memory-store` for the person, in English and Spanish (2.4.42). The command names are not translated.
 * They follow the language of the person who ran the command (core/speaking.ts).
 */

import { spoken } from "./speaking.js"

export type MemoryLang = "en" | "es"

export interface MoveNumbers {
  readonly copied: number
  readonly updated: number
  readonly removed: number
  readonly merged: number
  readonly conflicts: number
  readonly identical: number
}

export interface MemoryText {
  readonly head: string
  readonly where: (store: string, dir: string, source: string) => string
  readonly sourceWord: (source: "pointer" | "config" | "serial" | "kept") => string
  readonly side: (name: string, n: { entities: number; logs: number; orders: number; history: number; skills: number; kb: number; conflicts: number }, dir: string) => string
  readonly lastMove: (when: string, direction: string, conflicts: number) => string
  readonly plan: (target: string, c: MoveNumbers) => string
  readonly none: string
  readonly blocked: (why: string) => string
  readonly interrupted: (from: string, to: string) => string
  readonly mismatch: (wanted: string, actual: string) => string
  readonly flagOn: string
  readonly commands: string
  readonly already: (store: string) => string
  readonly dryRun: (direction: string, c: MoveNumbers & { contained: number }, kb: number) => string
  readonly done: (direction: string, c: MoveNumbers & { contained: number }, ms: number) => string
  readonly reload: string
  readonly backup: (dir: string) => string
  readonly conflictList: (n: number) => string
  readonly skillsLeft: (ids: readonly string[]) => string
  readonly failed: (direction: string) => string
  readonly untouched: string
  readonly undoNone: string
  readonly undone: (removed: number) => string
  readonly usage: string
}

const kb = (n: number): string => (n >= 1024 ? `${(n / 1024).toFixed(1)} MB` : `${n} KB`)

/** What a move back does with files the old folder already had; nothing when there are none. */
const enOld = (c: MoveNumbers): string => `${c.updated > 0 ? `, ${c.updated} old copies to replace` : ""}${c.removed > 0 ? `, ${c.removed} deleted since to remove` : ""}`
const esOld = (c: MoveNumbers): string => `${c.updated > 0 ? `, ${c.updated} copias viejas por sustituir` : ""}${c.removed > 0 ? `, ${c.removed} borrados desde entonces por quitar` : ""}`

const en: MemoryText = {
  head: "[apex · memory store]",
  where: (store, dir, source) => `memory is in: ${store} (${dir}) — ${source}`,
  sourceWord: (s) => (s === "pointer" ? "set by the last move" : s === "config" ? "from your config" : s === "kept" ? "kept: you chose its folder or sync your memory" : "the default"),
  side: (name, n, dir) => `${name}: ${n.entities} entities, ${n.logs} log files, ${n.orders} orders, ${n.history} history copies, ${n.skills} skills, ${kb(n.kb)}${n.conflicts > 0 ? `, ${n.conflicts} conflict copies` : ""} (${dir})`,
  lastMove: (when, direction, conflicts) => `last move: ${when}, ${direction}${conflicts > 0 ? `; ${conflicts} conflict(s) kept in .conflicts/ of the destination` : ""}`,
  plan: (target, c) => `to move to ${target}: ${c.copied} to copy${enOld(c)}, ${c.merged} to merge, ${c.conflicts} conflict(s) (both versions kept), ${c.identical} already there`,
  none: "nothing to move",
  blocked: (why) => `cannot move now: ${why}`,
  interrupted: (from, to) => `an interrupted move ${from} → ${to} was found: run the move again, it continues without duplicates`,
  mismatch: (wanted, actual) => `your config asks for memory.store "${wanted}" but the memory is in "${actual}": apex uses where the memory is. Run /apex-memory-store move ${wanted}, or set memory.store to "${actual}".`,
  flagOn: "OpenCode's home_memory is on: while it is on and the store is opencode, apex stops its automatic writing and its recall injection (OpenCode does that job).",
  commands: "commands: /apex-memory-store status | move opencode|apex [--dry-run] | back [--dry-run] | undo",
  already: (store) => `memory is already in ${store}: nothing to do`,
  dryRun: (d, c, size) => `${d} · dry run, nothing written: ${c.copied} to copy${enOld(c)}, ${c.merged} to merge, ${c.conflicts} conflict(s), ${c.identical + c.contained} already there, ${kb(size)}`,
  done: (d, c, ms) => `${d} · done in ${ms} ms: ${c.copied} copied${c.updated > 0 ? `, ${c.updated} old copies replaced` : ""}${c.removed > 0 ? `, ${c.removed} deleted since removed` : ""}, ${c.merged} merged, ${c.conflicts} conflict(s) kept, ${c.identical + c.contained} already there. Every file was checked (count and sha256).`,
  reload: "Other OpenCode windows follow by themselves; reload them (opencode reload) to be sure.",
  backup: (dir) => `The old folder stays as a backup and takes no more writes: ${dir}`,
  conflictList: (n) => `${n} file(s) differed and could not be merged: one version is in use (yours of now when the other is an old copy, else the destination's) and the other is kept in .conflicts/`,
  skillsLeft: (ids) => `Still in OpenCode's skills folder too, because you had put them there or they differ: ${ids.join(", ")}`,
  failed: (d) => `${d} · NOT switched: the check failed. Nothing was deleted and the memory is where it was`,
  untouched: "Nothing was changed in the place memory is in.",
  undoNone: "nothing to undo: no move recorded (or a later move was made: use back)",
  undone: (removed) => `undone: memory is back in the old place (what was written meanwhile came with it); ${removed} unedited copy file(s) removed from the other folder`,
  usage: "usage: /apex-memory-store [status] | move opencode|apex [--dry-run] | back [--dry-run] | undo | migrate opencode|apex [--dry-run] (copy only)",
}

const es: MemoryText = {
  head: "[apex · almacén de memoria]",
  where: (store, dir, source) => `la memoria está en: ${store} (${dir}) — ${source}`,
  sourceWord: (s) => (s === "pointer" ? "decidido por la última mudanza" : s === "config" ? "según tu configuración" : s === "kept" ? "se mantiene: elegiste su carpeta o sincronizas la memoria" : "valor de serie"),
  side: (name, n, dir) => `${name}: ${n.entities} entidades, ${n.logs} bitácoras, ${n.orders} órdenes, ${n.history} copias de historial, ${n.skills} skills, ${kb(n.kb)}${n.conflicts > 0 ? `, ${n.conflicts} copias en conflicto` : ""} (${dir})`,
  lastMove: (when, direction, conflicts) => `última mudanza: ${when}, ${direction}${conflicts > 0 ? `; ${conflicts} conflicto(s) guardados en .conflicts/ del destino` : ""}`,
  plan: (target, c) => `para mudar a ${target}: ${c.copied} por copiar${esOld(c)}, ${c.merged} por fusionar, ${c.conflicts} conflicto(s) (se guardan las dos versiones), ${c.identical} ya están`,
  none: "no hay nada que mudar",
  blocked: (why) => `ahora no se puede mudar: ${why}`,
  interrupted: (from, to) => `hay una mudanza interrumpida ${from} → ${to}: repite la mudanza, continúa sin duplicar`,
  mismatch: (wanted, actual) => `tu configuración pide memory.store "${wanted}" pero la memoria está en "${actual}": apex usa donde está la memoria. Ejecuta /apex-memory-store move ${wanted}, o pon memory.store en "${actual}".`,
  flagOn: "El home_memory de OpenCode está activado: mientras lo esté y el almacén sea opencode, apex deja de escribir por su cuenta y de inyectar recuerdos (lo hace OpenCode).",
  commands: "comandos: /apex-memory-store status | move opencode|apex [--dry-run] | back [--dry-run] | undo",
  already: (store) => `la memoria ya está en ${store}: no hay nada que hacer`,
  dryRun: (d, c, size) => `${d} · ensayo, no se escribió nada: ${c.copied} por copiar${esOld(c)}, ${c.merged} por fusionar, ${c.conflicts} conflicto(s), ${c.identical + c.contained} ya están, ${kb(size)}`,
  done: (d, c, ms) => `${d} · hecho en ${ms} ms: ${c.copied} copiados${c.updated > 0 ? `, ${c.updated} copias viejas sustituidas` : ""}${c.removed > 0 ? `, ${c.removed} borrados desde entonces quitados` : ""}, ${c.merged} fusionados, ${c.conflicts} conflicto(s) guardados, ${c.identical + c.contained} ya estaban. Cada fichero se comprobó (recuento y sha256).`,
  reload: "Las demás ventanas de OpenCode lo siguen solas; recárgalas (opencode reload) para estar seguro.",
  backup: (dir) => `La carpeta anterior queda como copia de seguridad y no recibe más escrituras: ${dir}`,
  conflictList: (n) => `${n} fichero(s) eran distintos y no se pudieron fusionar: se usa una versión (la tuya de ahora si la otra es una copia vieja; si no, la del destino) y la otra queda en .conflicts/`,
  skillsLeft: (ids) => `Siguen también en la carpeta de skills de OpenCode, porque las habías puesto tú o son distintas: ${ids.join(", ")}`,
  failed: (d) => `${d} · NO se cambió: falló la comprobación. No se borró nada y la memoria sigue donde estaba`,
  untouched: "No se cambió nada en el sitio donde está la memoria.",
  undoNone: "nada que deshacer: no hay mudanza registrada (o hubo otra después: usa back)",
  undone: (removed) => `deshecho: la memoria vuelve al sitio anterior (lo escrito mientras tanto viene con ella); ${removed} copia(s) sin editar quitadas de la otra carpeta`,
  usage: "uso: /apex-memory-store [status] | move opencode|apex [--dry-run] | back [--dry-run] | undo | migrate opencode|apex [--dry-run] (solo copia)",
}

export const memoryText = (lang: MemoryLang = spoken()): MemoryText => (lang === "es" ? es : en)
