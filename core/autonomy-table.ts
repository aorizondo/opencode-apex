/**
 * What each level of the general `autonomy` setting means for every function that decides how much apex does on its own
 * (docs/AUTONOMY.md). Data only: the rules are in core/autonomy.ts, and test/autonomy.test.ts reads the whole table.
 *
 *   manual      only shows; nothing is applied
 *   supervised  prepares and waits for the person's yes
 *   unattended  does it, and it can be undone
 *
 * `ownKey` lists the levels the general setting does NOT hand to that function: it stays as it is without `autonomy`
 * until the person writes the function's own key. `values` still says which value is the equivalent.
 */

export const AUTONOMY_LEVELS = ["manual", "supervised", "unattended"] as const
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number]

export interface AutonomyRow {
  /** The function's own key. Written by the person, it wins over `autonomy`. */
  readonly path: string
  readonly values: Readonly<Record<AutonomyLevel, string>>
  readonly ownKey: readonly AutonomyLevel[]
  /** Shown to the person next to the value, in the page's language. */
  readonly reason: { readonly en: string; readonly es: string }
}

export const AUTONOMY_TABLE: readonly AutonomyRow[] = [
  {
    path: "workbench.autonomy",
    values: { manual: "manual", supervised: "supervised", unattended: "unattended" },
    ownKey: [],
    reason: {
      en: "Same three levels. The daily cap, the ceiling of each kind of change and the watch that proposes an undo stay as they are.",
      es: "Los mismos tres niveles. El tope diario, el techo de cada tipo de cambio y la vigilancia que propone deshacer siguen igual.",
    },
  },
  {
    path: "maintenance.stuck.mode",
    values: { manual: "shadow", supervised: "supervised", unattended: "unattended" },
    ownKey: [],
    reason: {
      en: "Shadow is the watcher that only records. Off is not a level: only the function's own key switches it off.",
      es: "Shadow es el vigilante que solo anota. Off no es un nivel: solo lo apaga la clave propia de la función.",
    },
  },
  {
    path: "maintenance.stuck.gate",
    values: { manual: "earned", supervised: "earned", unattended: "earned" },
    ownKey: [],
    reason: {
      en: "The gate is a safety of the unattended watcher, not a level: the general setting never opens it. Acting from day one needs `open` in its own key.",
      es: "La puerta es una protección del vigilante que actúa solo, no un nivel: el ajuste general nunca la abre. Para que actúe desde el primer día hace falta `open` en su propia clave.",
    },
  },
  {
    path: "advisor.learn.autoApply",
    values: { manual: "off", supervised: "off", unattended: "wiki" },
    ownKey: [],
    reason: {
      en: "Off leaves every lesson waiting in /learn-pending. Wiki writes the clean ones, also what agents and tools showed, with a daily cap, and /learn-rollback undoes them. Quoted sits between two levels, so only its own key gives it.",
      es: "Off deja cada lección esperando en /learn-pending. Wiki escribe las limpias, también lo que mostraron agentes y herramientas, con un tope diario, y /learn-rollback las deshace. Quoted queda entre dos niveles, así que solo lo da su propia clave.",
    },
  },
  {
    path: "hostFlags.mode",
    values: { manual: "suggest", supervised: "suggest", unattended: "manage" },
    ownKey: ["manual", "supervised", "unattended"],
    reason: {
      en: "It writes your opencode.json, and its own key is also its switch (off by default): the general setting would turn it on.",
      es: "Escribe tu opencode.json, y su clave propia es también su interruptor (apagado de serie): el ajuste general lo encendería.",
    },
  },
]

/** Settings that look like autonomy and are left out on purpose, with why. */
export const AUTONOMY_NOT_COVERED: Readonly<Record<string, string>> = {
  "advisor.decisive": "decides permissions of the agent, not what apex does on its own",
  "advisor.evaluate": "decides permissions of the agent",
  "guard.mode": "a protection: recording instead of enforcing would raise the agent's permissions",
  "grants.enabled": "remembers permissions of the agent",
  "swarm.autoAllow": "permissions of the agent",
  "swarm.fallbackProviders": "spends on other providers: it is a list you write, not a level",
  "projectConfig.trust": "decides whether a repository's settings count",
  "plan.checks": "a switch: it runs shell commands",
  "advisor.learn.wiki.apply": "says where an approved lesson goes, not whether it asks",
  "advisor.learn.consolidate.enabled": "a switch of a tidy-up pass, with no mode that asks",
  "memorySync.repo": "sends the memory to a repository: always its own decision",
}
