/**
 * Contrato del RPC de solo lectura `apex-ui` (namespace de la interfaz).
 *
 * Sin imports a propósito: lo comparten el servidor (ui.ts), la TUI (dist/tui.js, fuente en
 * client/tui.tsx) y la GUI experimental, y ninguna de las tres debe arrastrar código de servidor.
 * Los tipos de salida van aquí por la misma razón; plan.ts los usa para `planView`.
 */

const OBJECT = "object" as const
const STRING = "string" as const
const INTEGER = "integer" as const

const ANY = { type: OBJECT, additionalProperties: true }

const SESSION_INPUT = {
  type: OBJECT,
  properties: { sessionID: { type: STRING } },
  required: ["sessionID"],
  additionalProperties: true,
}

/** `plan.stopProcess`: la sesión de la tarea y el PID que la persona quiere parar. */
const STOP_PROCESS_INPUT = {
  type: OBJECT,
  properties: { sessionID: { type: STRING }, pid: { type: INTEGER } },
  required: ["sessionID", "pid"],
  additionalProperties: true,
}

/** `shell.list`: the session the person looks at (the tree is its root's). */
const SHELL_LIST_INPUT = SESSION_INPUT

/** `shell.read`: one command of that tree and where to continue (no offset: near the end of its output). */
const SHELL_READ_INPUT = {
  type: OBJECT,
  properties: { sessionID: { type: STRING }, id: { type: STRING }, offset: { type: INTEGER } },
  required: ["sessionID", "id"],
  additionalProperties: true,
}

/** Body of `shell.live`: a command of a session tree started or ended. Ids only: never the command or its output. */
const SHELL_LIVE = {
  type: OBJECT,
  properties: {
    rootID: { type: STRING },
    sessionID: { type: STRING },
    id: { type: STRING },
    change: { type: STRING, enum: ["started", "ended"] },
    autoOpen: { type: "boolean" },
    follow: { type: "boolean" },
  },
  required: ["rootID", "sessionID", "id", "change", "autoOpen", "follow"],
  additionalProperties: false,
}

/** Cuerpo de `plan.updated`: la raíz cuyo plan cambió y su versión nueva. */
/** `learn.pending`: counts only (never a title or a body), one per learning pass that left new pending proposals. */
const LEARN_PENDING = {
  type: OBJECT,
  properties: { added: { type: INTEGER }, skills: { type: INTEGER }, pending: { type: INTEGER }, id: { type: STRING } },
  required: ["added", "skills", "pending", "id"],
  additionalProperties: false,
}

const PLAN_UPDATED = {
  type: OBJECT,
  properties: { rootID: { type: STRING }, version: { type: INTEGER } },
  required: ["rootID", "version"],
  additionalProperties: true,
}

/**
 * `cred.claim`: la UI que reclama la petición. Solo esa respuesta lleva el token (y los valores a mostrar).
 * `instance` (opcional): la instancia de presencia de la UI (`ui.presence`); sin ella, la reclamación es anónima.
 */
const CRED_CLAIM_INPUT = {
  type: OBJECT,
  // No `pattern` here: OpenCode's RPC validator refuses schemas with patterns (rpc.invalid_input "Patterns may block
  // validation and are disabled"). core/cred-ui.ts `validInstance` checks the shape instead.
  properties: { requestID: { type: STRING }, instance: { type: STRING } },
  required: ["requestID"],
  additionalProperties: true,
}

/** `cred.submit`: el token de la reclamación más los valores (campos sin restricciones: M4, validados en el servidor). */
const CRED_SUBMIT_INPUT = {
  type: OBJECT,
  properties: {
    requestID: { type: STRING },
    token: { type: STRING },
    fields: { type: OBJECT, additionalProperties: true },
  },
  required: ["requestID", "token"],
  additionalProperties: true,
}

/** `cred.cancel`: como submit, sin valores. Consume el token. */
const CRED_CANCEL_INPUT = {
  type: OBJECT,
  properties: { requestID: { type: STRING }, token: { type: STRING } },
  required: ["requestID", "token"],
  additionalProperties: true,
}

/** `cred.release`: como cancel, con la instancia de la UI que devuelve su reclamación (opcional). */
const CRED_RELEASE_INPUT = {
  type: OBJECT,
  properties: { requestID: { type: STRING }, token: { type: STRING }, instance: { type: STRING } },
  required: ["requestID", "token"],
  additionalProperties: true,
}

/** `cred.pending`: la carpeta (y la sesión, si se da) de la ventana que se abre o se recarga. */
const CRED_PENDING_INPUT = {
  type: OBJECT,
  properties: { directory: { type: STRING }, sessionID: { type: STRING } },
  required: ["directory"],
  additionalProperties: true,
}

/**
 * Evento `cred.request`: llega a TODOS los suscriptores del servidor (OpenCode no filtra los `rpc.*`).
 * Solo metadatos públicos: nunca valores ni token. El valor llega por la respuesta de `cred.claim`.
 */
const CRED_REQUEST = {
  type: OBJECT,
  properties: {
    requestID: { type: STRING },
    sessionID: { type: STRING },
    /** Carpeta de la sesión: la UI la pasa al reclamar, enviar o cancelar (apex solo acepta la misma). */
    directory: { type: STRING },
    kind: { type: STRING, enum: ["entry", "show", "approve"] },
    mode: { type: STRING, enum: ["add", "edit"] },
    name: { type: STRING },
    title: { type: STRING },
    description: { type: STRING },
    reason: { type: STRING },
    fields: { type: "array", items: { type: OBJECT, additionalProperties: true } },
    items: { type: "array", items: { type: OBJECT, additionalProperties: true } },
    options: { type: "array", items: { type: OBJECT, additionalProperties: true } },
    writesCheckbox: { type: "boolean" },
  },
  required: ["requestID", "sessionID", "kind", "name"],
  additionalProperties: false,
}

/**
 * Evento `cred.settled`: la petición ya se resolvió (por el formulario del móvil o por otra UI). Las cajas de
 * escritorio y TUI que la mostraban se cierran. Solo el ID.
 */
const CRED_SETTLED = {
  type: OBJECT,
  properties: { requestID: { type: STRING } },
  required: ["requestID"],
  additionalProperties: false,
}

/** Ámbito de los ajustes: `global` (opencode.json global), `project` (el de este proyecto) o `personal` (tu fichero propio de este proyecto, 2.4.15). */
const SCOPE = { type: STRING, enum: ["global", "project", "personal"] }
/** `settings.migrate`: además de los ámbitos, `project-file` (el fichero obsoleto del repositorio → .opencode/apex.jsonc). */
const MIGRATE_SCOPE = { type: STRING, enum: ["global", "project", "personal", "project-file"] }

/**
 * `settings.set`: cambios por ruta (dotted); `value: null` vuelve al valor por defecto. `key` edita un solo valor de
 * un ajuste tipo registro (una cabecera, una variable de entorno). `createEntry: true` permite crear la primera
 * entrada de apex cuando ninguna config la tiene.
 */
const SETTINGS_SET_INPUT = {
  type: OBJECT,
  properties: {
    scope: SCOPE,
    createEntry: { type: "boolean" },
    changes: {
      type: "array",
      items: {
        type: OBJECT,
        properties: { path: { type: STRING }, key: { type: "array", items: { type: STRING } }, value: {} },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  required: ["scope", "changes"],
  additionalProperties: true,
}

/** `settings.confirm`: el ID del cambio pendiente y el nonce que devolvió `settings.set` (una sola vez). */
const SETTINGS_CONFIRM_INPUT = {
  type: OBJECT,
  properties: { pendingID: { type: STRING }, nonce: { type: STRING } },
  required: ["pendingID", "nonce"],
  additionalProperties: true,
}

/** Evento de ajustes: solo ámbito, rutas y código. Nunca valores, nonces ni IDs pendientes. */
const SETTINGS_EVENT = {
  type: OBJECT,
  properties: {
    scope: SCOPE,
    paths: { type: "array", items: { type: STRING } },
    code: { type: STRING },
  },
  required: ["scope", "paths"],
  additionalProperties: false,
}

/** The operations of a machine (`machines.act`, `machines.updateAll`); the manager's MachineAction. */
export const MACHINES_ACTIONS = ["up", "suspend", "update", "destroy"] as const
/** `machines.door`: the door's status, or start and stop (no rotate: deferred). */
export const MACHINES_DOOR_ACTIONS = ["status", "start", "stop"] as const
/** `machines.config.stage`: the six edits the machines settings take (core/machines-edit.ts). */
export const MACHINES_CONFIG_OPS = [
  "provider.put",
  "provider.remove",
  "environment.put",
  "environment.remove",
  "credMachines.put",
  "credMachines.remove",
] as const

/**
 * A worker version the panel may ask for: three numbers, nothing else. Checked by the handler, not by the schema:
 * OpenCode's RPC validator refuses the `pattern` keyword (test/ui-rpc-register.test.ts).
 */
export const MACHINES_VERSION_RE = /^\d+\.\d+\.\d+$/

/**
 * Closed sets of `code` for the machines methods. `disabled`: no port (module off). `not-implemented`: the contract's
 * stub, answered until its owner lands the body (remove it from the set then).
 */
export const MACHINES_LIST_CODES = ["unavailable"] as const
export const MACHINES_ACT_CODES = [
  "disabled",
  "invalid-name",
  "invalid-action",
  "busy",
  "unavailable",
  "not-found",
  "not-created",
  "unknown-provider",
  "provider-on-existing",
  "invalid-version",
  "bad-option",
] as const
export const MACHINES_UPDATE_ALL_CODES = ["disabled", "none-online", "invalid-version", "bad-option", "unavailable"] as const
export const MACHINES_DOOR_CODES = ["disabled", "bad-option", "door-off", "no-server", "locked", "daemon"] as const
export const MACHINES_CONFIG_GET_CODES = ["disabled", "unavailable"] as const
export const MACHINES_CONFIG_STAGE_CODES = [
  "disabled",
  "invalid",
  "in-use",
  "busy",
  "unknown-provider",
  "unknown-var",
  "literal-secret",
  "conflict",
  "unavailable",
] as const
export const MACHINES_CRED_ASK_CODES = ["disabled", "locked", "exists", "not-found", "open-already", "no-ui"] as const

/** `machines.act`: the machine's name and one action (core/machines-rpc.ts). Options: `provider` (up, configured only), `rejoin` (up, created only), `version` and `force` (update). */
const MACHINES_ACT_INPUT = {
  type: OBJECT,
  properties: {
    name: { type: STRING },
    action: { type: STRING, enum: [...MACHINES_ACTIONS] },
    provider: { type: STRING },
    rejoin: { type: "boolean" },
    version: { type: STRING },
    force: { type: "boolean" },
  },
  required: ["name", "action"],
  additionalProperties: true,
}

/** `machines.updateAll`: the version to move to (default: the one OpenCode recommends) and whether to force it. */
const MACHINES_UPDATE_ALL_INPUT = {
  type: OBJECT,
  properties: { version: { type: STRING }, force: { type: "boolean" } },
  additionalProperties: true,
}

/** `machines.door`: one action on the door. */
const MACHINES_DOOR_INPUT = {
  type: OBJECT,
  properties: { action: { type: STRING, enum: [...MACHINES_DOOR_ACTIONS] } },
  required: ["action"],
  additionalProperties: true,
}

/** `machines.config.stage`: one edit of the machines settings, staged for the person's review (settings.confirm). */
const MACHINES_CONFIG_STAGE_INPUT = {
  type: OBJECT,
  properties: { op: { type: STRING, enum: [...MACHINES_CONFIG_OPS] }, name: { type: STRING }, value: {} },
  required: ["op", "name"],
  additionalProperties: true,
}

/** `machines.cred.ask`: the entry dialog of a credential (add, or edit one) for the session's window. */
const MACHINES_CRED_ASK_INPUT = {
  type: OBJECT,
  properties: {
    mode: { type: STRING, enum: ["add", "edit"] },
    name: { type: STRING },
    sessionID: { type: STRING },
    directory: { type: STRING },
  },
  required: ["mode", "sessionID", "directory"],
  additionalProperties: true,
}

/** Output of a machines method that answers a `code`: its closed set (a success answer has none). */
const machinesCoded = (codes: readonly string[]) => ({
  type: OBJECT,
  properties: { code: { type: STRING, enum: [...codes] }, error: { type: STRING } },
  additionalProperties: true,
})

/** `machines.confirm` and `machines.cancel`: the id of a pending destroy. */
const MACHINES_PENDING_INPUT = {
  type: OBJECT,
  properties: { pendingID: { type: STRING } },
  required: ["pendingID"],
  additionalProperties: true,
}

/** Event `machines.changed`: a counter only. The window reads `machines.list` again. */
const MACHINES_CHANGED = {
  type: OBJECT,
  properties: { revision: { type: INTEGER } },
  required: ["revision"],
  additionalProperties: false,
}

/** Presencia de una UI (core/ui-presence.ts): cliente, instancia, sesión que muestra y si está en primer plano. Sin valores. */
const PRESENCE_INPUT = {
  type: OBJECT,
  properties: {
    client: { type: STRING, enum: ["desktop", "web", "tui"] },
    instance: { type: STRING },
    sessionID: { type: STRING },
    directory: { type: STRING },
    focused: { type: "boolean" },
    activeAt: { type: "number" },
  },
  required: ["client", "instance", "focused", "activeAt"],
  additionalProperties: false,
}

/** `typed.attest` (core/typed-ledger.ts): a window says that it can, or that the person just sent a text of this length and fingerprint. */
const TYPED_INPUT = {
  type: OBJECT,
  properties: {
    instance: { type: STRING },
    sessionID: { type: STRING },
    length: { type: INTEGER },
    hash: { type: STRING },
  },
  required: ["instance"],
  additionalProperties: false,
}

/** `ui.language`: the interface language of a window or terminal (core/language.ts). */
export const LANGUAGE_INPUT = {
  type: OBJECT,
  properties: {
    client: { type: STRING, enum: ["desktop", "web", "tui"] },
    instance: { type: STRING },
    locale: { type: STRING },
    sessionID: { type: STRING },
    activeAt: { type: "number" },
  },
  required: ["client", "instance", "locale", "activeAt"],
  additionalProperties: false,
} as const

/** The part of the `apex` namespace (core/rpc.ts) the terminal calls. That namespace is always there; `apex-ui` needs `modules.ui`. */
export const LANGUAGE_RPC_DEFINITION = {
  id: "apex",
  /** `{ client, instance, locale, sessionID?, activeAt }` → `{ status: "ok", language? }` (`language`: fixed in the config) or `{ error }`. */
  methods: { "ui.language": { input: LANGUAGE_INPUT, output: ANY } },
  events: {},
} as const

/** Definición del namespace `apex-ui` (la registra ui.ts y la consumen las partes gráficas). */
export const UI_RPC_DEFINITION = {
  id: "apex-ui",
  methods: {
    /** `{ sessionID }` → `{ rootID, plan }` (plan null si la raíz no tiene lista). */
    "plan.get": { input: SESSION_INPUT, output: ANY },
    /** `{ sessionID }` → `{ rootID, plan: PlanView | null }`: la lista lista para pintar (ver PlanView). */
    "plan.view": { input: SESSION_INPUT, output: ANY },
    /** `{ sessionID }` → `{ path, markdown, updatedAt }` (el detalle del plan) o `{ error }`. Tope 200 KB. */
    "plan.detail": { input: SESSION_INPUT, output: ANY },
    /** `{ sessionID, pid }` → `{ status: "stopped" }` o `{ error }`. Solo PIDs de procesos de la tarea; sin modelo. */
    "plan.stopProcess": { input: STOP_PROCESS_INPUT, output: ANY },
    /**
     * `{ sessionID }` → `{ rootID, commands, now }`: the shell commands running or just ended in the session's tree
     * (id, command, sessionID, agent, own, status, started, ended?, exit?, bytes). Commands and output are redacted.
     */
    "shell.list": { input: SHELL_LIST_INPUT, output: ANY },
    /**
     * `{ sessionID, id, offset? }` → `{ text, partial, next, size, from, skipped, done, status, exit? }`: the command's
     * output from a byte offset (no offset: near the end). `text` is complete lines to append; `partial` replaces the
     * line being written; continue from `next`. At most 64 KiB read per call. Redacted, no terminal escapes.
     */
    "shell.read": { input: SHELL_READ_INPUT, output: ANY },
    /** `{ sessionID }` → `{ rootID, forms }`: formularios de apex sin contestar. */
    "forms.pending": { input: SESSION_INPUT, output: ANY },
    /** `{ requestID }` → `{ status: granted, token, ... }` to each of up to 4 UIs (same token); `claimed` after that, `fallback` or `gone`. */
    "cred.claim": { input: CRED_CLAIM_INPUT, output: ANY },
    /** `{ requestID, token, fields? }` → `{ status: accepted }` o `{ error }` (sin valores). */
    "cred.submit": { input: CRED_SUBMIT_INPUT, output: ANY },
    /** `{ requestID, token }` → `{ status: cancelled }` o `{ error }`. */
    "cred.cancel": { input: CRED_CANCEL_INPUT, output: ANY },
    /** `{ requestID, token }` → `{ status: released }` o `{ error }`. Devuelve la reclamación: no cierra la petición. */
    "cred.release": { input: CRED_RELEASE_INPUT, output: ANY },
    /** `{ directory, sessionID? }` → `{ requests }`: peticiones abiertas (formato de `cred.request`). Sin valores, token, enlace ni código. */
    "cred.pending": { input: CRED_PENDING_INPUT, output: ANY },
    /** `{ client, instance, sessionID?, directory?, focused, activeAt }` → `{ status: ok }` o `{ error }`. Presencia de la UI (core/ui-presence.ts): sin valores. */
    "ui.presence": { input: PRESENCE_INPUT, output: ANY },
    /** `{ instance, sessionID?, length?, hash? }` → `{ status: ok | typed | waiting }` o `{ error }`. Lo que la persona escribió en esta ventana (core/typed-ledger.ts): sin el texto. */
    "typed.attest": { input: TYPED_INPUT, output: ANY },
    /** `{}` → `{ entries, sections, watcher, files }` (ajustes sin valores; docs/SETTINGS.md). */
    "settings.schema": { input: ANY, output: ANY },
    /** `{ scope? }` → `{ scope, target, entries }`: valor efectivo, origen y solo lectura por ajuste (texto crudo). */
    "settings.get": { input: { type: OBJECT, properties: { scope: SCOPE }, additionalProperties: true }, output: ANY },
    /** `{ scope, changes }` → `{ status: accepted | pending, accepted, pending? }`. Sensibles: `pending` con nonce. */
    "settings.set": { input: SETTINGS_SET_INPUT, output: ANY },
    /** `{ pendingID, nonce }` → `{ status: accepted }` o `{ error, code }`. El nonce vale una vez. */
    "settings.confirm": { input: SETTINGS_CONFIRM_INPUT, output: ANY },
    /** `{ pendingID }` → `{ status: cancelled }` o `{ error }`. */
    "settings.cancel": { input: { type: OBJECT, properties: { pendingID: { type: STRING } }, required: ["pendingID"], additionalProperties: true }, output: ANY },
    /** `{ scope }` → `{ status, moved, dropped, pending? }`: migra el opencode-apex.jsonc del ámbito. */
    "settings.migrate": { input: { type: OBJECT, properties: { scope: MIGRATE_SCOPE, createEntry: { type: "boolean" } }, required: ["scope"], additionalProperties: true }, output: ANY },
    /** `{}` → `{ project, layers, settings, ignored, changedSinceLoad?, changed }`: cada ajuste no por defecto con su valor (los sensibles, ocultos) y la capa de la que viene; lo que se ignoró y por qué. Solo lectura. */
    "settings.explain": { input: ANY, output: ANY },
    /** `{}` → `{ callbacks }`: callbacks del proyecto (sin secretos). */
    "callbacks.list": { input: ANY, output: ANY },
    /** `{ name, verify?, header?, encoding?, tokenIn?, public?, ttlDays? }` → datos del callback (sin secreto; `secret` se rechaza). */
    "callbacks.create": { input: { type: OBJECT, properties: { name: { type: STRING } }, required: ["name"], additionalProperties: true }, output: ANY },
    /** `{ idOrName }` → `{ deleted }`. */
    "callbacks.delete": { input: { type: OBJECT, properties: { idOrName: { type: STRING } }, required: ["idOrName"], additionalProperties: true }, output: ANY },
    /** `{}` → `{ entries }`: metadatos de las credenciales (sin valores). Alta, edición y baja van por cred.request. */
    "cred.list": { input: ANY, output: ANY },
    // --- Machines (core/machines-rpc.ts). `enabled: false` when the machines module is off or not ready; nothing secret.
    /** `{}` → `{ enabled, confirmDestroy?, providers?, machines?: MachinesListRow[] }`; rows carry `lastOutcome?` and `receives?` (variable names). */
    "machines.list": { input: ANY, output: machinesCoded(MACHINES_LIST_CODES) },
    /** `{ name, action, provider?, rejoin?, version?, force? }` → `{ ok: true }` (started), `{ ok: true, pending }` (destroy waits for machines.confirm) or `{ ok: false, code }`. Returns at once. */
    "machines.act": { input: MACHINES_ACT_INPUT, output: machinesCoded(MACHINES_ACT_CODES) },
    /** `{ pendingID }` → `{ ok: true, name, action: "destroy" }` or `{ ok: false, code: "not-confirmed" | "busy" }`. Single use, 2 minutes. */
    "machines.confirm": { input: MACHINES_PENDING_INPUT, output: ANY },
    /** `{ pendingID }` → `{ ok }`: drops a pending destroy. */
    "machines.cancel": { input: MACHINES_PENDING_INPUT, output: ANY },
    /** `{ version?, force? }` → `{ ok, started: [name], skipped: [{ name, code }] }`; each outcome lands in its row's `lastOutcome`. */
    "machines.updateAll": { input: MACHINES_UPDATE_ALL_INPUT, output: machinesCoded(MACHINES_UPDATE_ALL_CODES) },
    /** `{ action: status | start | stop }` → `{ ok, enabled, state, port?, publicUrl? (redacted), restarts?, lastError?, open?, fixed? }`. Never the token or a join string. */
    "machines.door": { input: MACHINES_DOOR_INPUT, output: machinesCoded(MACHINES_DOOR_CODES) },
    /** `{}` → `MachinesConfigView`: the machines settings, with secret-looking header or body values masked. */
    "machines.config.get": { input: ANY, output: machinesCoded(MACHINES_CONFIG_GET_CODES) },
    /** `{ op, name, value? }` → `MachinesConfigStageOutput`: the settings reply `{ status: "pending", accepted, applies, pending: { pendingID, nonce, expiresAt, changes } }` (+ `warnings`), confirmed with `settings.confirm`. Global scope; refused while busy. */
    "machines.config.stage": { input: MACHINES_CONFIG_STAGE_INPUT, output: machinesCoded(MACHINES_CONFIG_STAGE_CODES) },
    /** `{ mode, name?, sessionID, directory }` → `{ ok, requestID }` at once; the dialog runs through cred.request / cred.claim / cred.submit. Never a value. */
    "machines.cred.ask": { input: MACHINES_CRED_ASK_INPUT, output: machinesCoded(MACHINES_CRED_ASK_CODES) },
    // --- Workbench (docs/design/WORKBENCH.md §2). Phase 0: every method except plan.gantt answers
    // `{ error: "not implemented", code: "not-implemented" }` (core/wb-*-rpc.ts). Input shapes are in those files.
    // While `workbench.enabled` is off, every method below answers `{ error, code: "disabled" }` (core/workbench-gate.ts).
    /** `{}` → `{ enabled }`: the workbench switch. Always answers; the GUI and TUI read it to decide what to show. */
    "workbench.status": { input: ANY, output: ANY },
    /** `{ sessionID }` → `{ rootID, t0, t1, ticks, rows }`: Gantt layout of the plan (core/plan-gantt.ts), or `{ error, code: "no-plan" }`. */
    "plan.gantt": { input: SESSION_INPUT, output: ANY },
    /** `{ days, projectID? }` → `{ window, freshness, totals }` (usage store, W1). */
    "usage.summary": { input: ANY, output: ANY },
    /** `{ days, projectID?, by }` → `{ rows }` (W1). */
    "usage.models": { input: ANY, output: ANY },
    /** `{ days, projectID?, agent? }` → `{ rows }` (W1). */
    "usage.tools": { input: ANY, output: ANY },
    /** `{ days, by }` → `{ clusters }` (W8). */
    "usage.failures": { input: ANY, output: ANY },
    /** `{ metric, days, bucket, by? }` → `{ series }` (W1). */
    "usage.timeseries": { input: ANY, output: ANY },
    /** `{ days }` → `{ ledgerAttempts, linkedChildren, orphans, dupes }` (W1). */
    "usage.audit": { input: ANY, output: ANY },
    /** `{}` → `{ sessions }`: stuck sessions and their next rung (W5). */
    "maint.stuck": { input: ANY, output: ANY },
    /** `{ sessionID, action }` (w) → `{ status }`; ladder actions only (W5). */
    "maint.act": { input: ANY, output: ANY },
    /** `{ days }` → `{ rows, shadow }` (W5). */
    "maint.history": { input: ANY, output: ANY },
    /** `{ sessionID, verdict, ... }` (w) → `{ status, verdict, reviewOf }`: the person's verdict on a shadow detection (W5). */
    "maint.review": { input: ANY, output: ANY },
    /** `{}` (w) → `{ status, wasClosed }`: reopens the unattended gate after it closed itself (gate "open", 2.4.7). */
    "maint.gate": { input: ANY, output: ANY },
    /** `{ scope, q?, state?, sort?, limit? }` → `{ entries, total, scopeApplied }` (W10; limit 1..1000, default 100). */
    "memory.list": { input: ANY, output: ANY },
    /** `{ id }` → one memory entry (W10). */
    "memory.get": { input: ANY, output: ANY },
    /** `{ id, text }` (w) → `{ status, version }` (W10). */
    "memory.update": { input: ANY, output: ANY },
    /** `{ id, by? }` (w) → `{ status, version }` (W10). */
    "memory.supersede": { input: ANY, output: ANY },
    /** `{ id, version }` (w) → `{ status, version }` (W10). */
    "memory.restore": { input: ANY, output: ANY },
    /** `{ days }` → `{ arms, ci, perEntry }`: recall effect with holdout arm (W10). */
    "memory.effect": { input: ANY, output: ANY },
    /** `{ deliveryAt, sessionID, id, relevant }` (w) → `{ status }` (W11). */
    "memory.label": { input: ANY, output: ANY },
    /** `{}` → `{ mode, model, indexed, stale }` (W14). */
    "memory.embeddings.status": { input: ANY, output: ANY },
    /** `{}` → `{ lexical, hybrid, p95Ms, gate }` (W14). */
    "memory.embeddings.eval": { input: ANY, output: ANY },
    /** `{}` → `{ removed, runtime }`: deletes the local embeddings runtime; recall stays lexical (W14). */
    "memory.embeddings.remove": { input: ANY, output: ANY },
    /** `{ status?, kind? }` → `{ items }` (W12). */
    "proposals.list": { input: ANY, output: ANY },
    /** `{ id, decision }` (w) → `{ status }` (W12). */
    "proposals.decide": { input: ANY, output: ANY },
    /** `{ id }` (w) → `{ status }`: restores the snapshot (W12). */
    "proposals.revert": { input: ANY, output: ANY },
    /** `{}` → `{ items, total }`: the pending learn proposals (`staged`), ranked as `/learn-pending` ranks them (core/wb-learn-rpc.ts). */
    "learn.list": { input: ANY, output: ANY },
    /** `{ id, decision: "approve" | "reject", sessionID? }` (w) → `{ status, id, text }`: through the learn controller, or `{ error, code }`. */
    "learn.decide": { input: ANY, output: ANY },
    /** `{}` → `{ enabled, stt, tts, ready, maxSeconds, lang }`: `tts` is the model ref or "none"; `stt` is always "none" (dictation moved to Hex in 2.4.42; the field stays for windows that already read it). */
    "voice.status": { input: ANY, output: ANY },
    /** `{ text, lang?, voice?, sessionID?, directory? }` → `{ engine: "model", readID, parts, lang }` (parts are fetched with voice.part), `{ audio: null, engine: "none" }` without voice.tts.model, or `{ error, code }`. */
    "voice.speak": { input: ANY, output: ANY },
    /** `{ readID, index }` → `{ audio, mime }` (base64, one part of a model read), or `{ error, code }`. The last part ends the read. */
    "voice.part": { input: ANY, output: ANY },
    /** `{ readID }` → `{ url }`: the read as one live WAV at a one-time loopback URL for the window's player (voice.speak offers it as `stream`), or `{ error, code }` (the window then goes part by part). */
    "voice.stream": { input: ANY, output: ANY },
    /** `{ readID, played?, end? }` → `{ state, part, frac, started, contacted, resume: { part, offset }, error?, code? }`: where the stream's sound is, and where part-by-part goes on if it stopped. */
    "voice.streamState": { input: ANY, output: ANY },
    /** `{ readID }` → `{ stopped }`: ends a model read and aborts its requests. */
    "voice.stop": { input: ANY, output: ANY },
    /** `{ directory? }` → `{ models: [{ ref: "providerID/modelID", name, kind: "speech" }] }`: the voice models OpenCode lists (for voice.tts.model). */
    "voice.models": { input: ANY, output: ANY },
    /** Voice call (core/wb-voice-call-rpc.ts). `{}` → `{ enabled, available, name?, protocol?, code?, error? }`. */
    "call.status": { input: ANY, output: ANY },
    /** `{ sessionID, directory, lang }` → `{ ok }` or `{ error, code }`. */
    "call.start": { input: ANY, output: ANY },
    /** `{}` → `{ active, snapshot, sessionID, scope? }`. */
    "call.state": { input: ANY, output: ANY },
    /** `{ muted }` → `{ ok }`. */
    "call.mute": { input: ANY, output: ANY },
    "call.keep": { input: ANY, output: ANY },
    /** `{ call?, scope: "session" | "global", sessionID?, originServer? }` → `{ ok }` or `{ error, code }`: what the butler of the running call looks after; it says so aloud, and `call.state` or the sync tells when it changed. */
    "call.scope": { input: ANY, output: ANY },
    /** `{}` → `{ ok }`. */
    "call.stop": { input: ANY, output: ANY },
    /** `{ sessionID?, directory?, lang, mode?, sameMachine?, pump?, servers? }` → `{ ok, helper: { lang, config, target, credential, context } }` or `{ error, code }`: a call the Desktop app makes (the helper runs on its computer; `target` carries a temporary credential unless the policy allows the key). */
    "call.remote.start": { input: ANY, output: ANY },
    /** `{ state?, answers?, servers? }` → `{ commands, relays, active }`: the app reports its helper and takes what the server tells it (core/voice-call-remote.ts). */
    "call.remote.sync": { input: ANY, output: ANY },
    /** `{ window, route?, ack?, closed? }` → `{ ok }`: a window of the Desktop app says where it is looking, so the shortcut can ask the app (core/voice-call-route.ts). */
    "call.route": { input: ANY, output: ANY },
    /** `{ lang? }` → `{ ok, action: "started" | "stopped", sessionID?, title? }` or `{ error, code }`: the keyboard shortcut (`apex-call`); starts for the last active session with no window, or hangs up. */
    "call.toggle": { input: ANY, output: ANY },
  },
  events: {
    /** Tras cada commit correcto del plan de una raíz: `{ rootID, version }`. Solo en vivo (no se repite). */
    "plan.updated": { schema: PLAN_UPDATED },
    /** A shell command of a session tree started or ended (ids only; `shell.list` and `shell.read` give the rest). */
    "shell.live": { schema: SHELL_LIVE },
    /** Petición de entrada, confirmación o aprobación de credenciales (solo metadatos; ver CRED_REQUEST). */
    "cred.request": { schema: CRED_REQUEST },
    /** A machine started, ended or failed an operation, or a tool acted on one: `{ revision }`. Live only; read `machines.list`. */
    "machines.changed": { schema: MACHINES_CHANGED },
    /** Petición de credenciales ya resuelta (cualquier vía): las cajas abiertas se cierran. Solo `requestID`. */
    "cred.settled": { schema: CRED_SETTLED },
    /** Ajustes escritos (`settings.changed`), conflicto de escritura (`settings.conflict`) o fallo (`settings.failed`). */
    "settings.changed": { schema: SETTINGS_EVENT },
    "settings.conflict": { schema: SETTINGS_EVENT },
    "settings.failed": { schema: SETTINGS_EVENT },
    /** Workbench events (docs/design/WORKBENCH.md §2). Declared in phase 0; the lanes that emit them come later. */
    "usage.updated": { schema: ANY },
    "maint.alert": { schema: ANY },
    "memory.updated": { schema: ANY },
    "proposals.updated": { schema: ANY },
    /** A learning pass left new pending learn proposals: `{ added, skills, pending, id }`, counts only. Live only. */
    "learn.pending": { schema: LEARN_PENDING },
    /** A voice call started (the shortcut, or another window): open windows pick it up (gui/call.ts). Live only. */
    "call.changed": { schema: ANY },
    /** The keyboard shortcut asks the app that holds the call: `{ nonce, window }`; the window answers with `call.route { ack }` (core/voice-call-route.ts). */
    "call.shortcut": { schema: ANY },
    /** A session the call's butler made has ended: `{ sessionID, title, directory, lang }` (core/voice-call-created.ts). */
    "call.session-done": { schema: ANY },
  },
}

/** Machines wire types. This file is the only shared copy: gui/ copies what it needs (as gui/cred-types.ts does). */
export type MachinesAction = (typeof MACHINES_ACTIONS)[number]
export type MachinesDoorAction = (typeof MACHINES_DOOR_ACTIONS)[number]
export type MachinesConfigOp = (typeof MACHINES_CONFIG_OPS)[number]

/** A machine's last operation: what it was, how it ended, and the worker version it reached (when there is one). */
export interface MachineOutcome {
  action: MachinesAction
  state: "ok" | "failed"
  version?: string
}

/** One row of `machines.list`. Never a binding value, join string, token or password. */
export interface MachinesListRow {
  name: string
  provider: string
  phase: string
  online?: boolean
  workerVersion?: string
  busy?: MachinesAction
  lastError?: string
  lastOutcome?: MachineOutcome
  /** Variable names the machine receives (`cred.env.machines`). */
  receives?: string[]
}

/** `machines.list` answer. `providers` and `machines` come when `enabled` is true. */
export interface MachinesListOutput {
  enabled: boolean
  confirmDestroy?: boolean
  providers?: string[]
  machines?: MachinesListRow[]
  code?: (typeof MACHINES_LIST_CODES)[number]
  error?: string
}

/** `machines.act` input. */
export interface MachinesActInput {
  name: string
  action: MachinesAction
  provider?: string
  rejoin?: boolean
  version?: string
  force?: boolean
}

/** `machines.updateAll` input and answer. */
export interface MachinesUpdateAllInput {
  version?: string
  force?: boolean
}
export interface MachinesUpdateAllOutput {
  ok: boolean
  started?: string[]
  skipped?: { name: string; code: string }[]
  code?: string
  error?: string
}

/** `machines.door` answer. `fixed` is the door's fixed-name mode (core/config.ts door.fixed). */
export interface MachinesDoorOutput {
  ok: boolean
  enabled: boolean
  state: string
  port?: number
  publicUrl?: string
  restarts?: number
  lastError?: string
  open?: boolean
  fixed?: "names" | "any" | "off"
  code?: string
  error?: string
}

/** `machines.config.get` answer. `providers` and `environments` are the raw config entries (typed by the config step). */
export interface MachinesConfigView {
  providers: Record<string, unknown>
  environments: Record<string, unknown>
  /** Variable names per machine, or `"*"` for every variable (cred.env.machines). */
  credMachines: Record<string, string[] | "*">
  credVars: string[]
  credNames: string[]
  recorded: string[]
  busy: boolean
  personal: string[]
}

/**
 * `machines.config.stage` answer when the change is staged: the settings service's reply as it is (core/settings.ts set),
 * with the person's confirmation still to come (settings.confirm). The nonce is in `pending`, only in this reply.
 * `warnings` (core/machines-edit.ts) come with it when there are any.
 */
export interface MachinesConfigStageOutput {
  status: "pending"
  accepted: string[]
  applies: "reload" | "command" | "restart"
  pending: { pendingID: string; nonce: string; expiresAt: number; changes: Record<string, unknown>[]; note?: string }
  warnings?: { code: string; subject?: string }[]
}

/** `machines.config.stage` input. */
export interface MachinesConfigStageInput {
  op: MachinesConfigOp
  name: string
  value?: unknown
}

/** `machines.cred.ask` input and answer. */
export interface MachinesCredAskInput {
  mode: "add" | "edit"
  name?: string
  sessionID: string
  directory: string
}
export interface MachinesCredAskOutput {
  ok: boolean
  requestID?: string
  code?: string
  error?: string
}

/** Campo de una petición de entrada, sin valor (el valor prellenado viaja solo en `cred.claim`). */
export interface CredRequestField {
  key: string
  title: string
  secret: boolean
  required?: boolean
  /** Campo de elección: solo estos valores (la UI muestra un select, sin texto libre). */
  oneOf?: string[]
}

/** Metadatos públicos de `cred.request`. Sin valores ni token. */
export interface CredRequestEvent {
  requestID: string
  sessionID: string
  /** Carpeta de la sesión (metadato público). */
  directory?: string
  kind: "entry" | "show" | "approve"
  mode?: "add" | "edit"
  name: string
  title?: string
  description?: string
  reason?: string
  fields?: CredRequestField[]
  items?: { name: string; field: string }[]
  options?: { id: string; label: string }[]
  writesCheckbox?: boolean
}

/** Respuesta de `cred.claim` con éxito: solo para la UI que reclamó. Los valores van aquí y en ningún evento. */
export interface CredClaimGranted {
  status: "granted"
  token: string
  kind: "entry" | "show" | "approve"
  mode?: "add" | "edit"
  name: string
  title?: string
  description?: string
  reason?: string
  /** Campos de entrada; `value` solo si el agente propuso un valor (prellenado para confirmar). */
  fields?: (CredRequestField & { value?: string })[]
  /** Show: qué se pide mostrar (nombres y campos). Nunca valores: el valor llega en la respuesta de `cred.submit` que aprueba. */
  items?: { name: string; field: string }[]
  options?: { id: string; label: string }[]
  writesCheckbox?: boolean
  /** Una página o un formulario del móvil sigue abierto: contestar aquí lo cierra («A phone page is also open»). */
  phoneOpen?: boolean
}

/** Respuesta de `cred.claim`: `claimed` (already 4 UIs hold it), `fallback` (no emitido desde 2.4: se concede siempre), `gone`. */
export type CredClaimOutput = CredClaimGranted | { status: "claimed" | "fallback" | "gone" } | { error: string }

export type PlanStepStatus = "pending" | "in-progress" | "delivered" | "blocked" | "failed" | "skipped"

/** Quién tiene el paso: la persona (pregunta), build (lo hace él) o un subagente. */
export type PlanStepOwner = "person" | "build" | "subagent"

/** Estado real del dueño: subagente generando, ocioso, NEEDS o terminado. */
export type PlanOwnerState = "generating" | "idle" | "needs" | "done"

/** Proceso de fondo de la tarea (lo registra apex al terminar un `shell`): se lista y se puede parar. */
export interface PlanViewProcess {
  pid: number
  /** Cabeza del comando, ya redactada. */
  head: string
  /** Puertos que el comando menciona. */
  ports: number[]
  /** Paso cuya sesión hija lo arrancó. Ausente si lo arrancó Build. */
  stepID?: number
}

/** Un paso en orden de vista: los hijos siguen a su padre y `depth` es la sangría (0 = raíz). */
export interface PlanViewStep {
  id: number
  title: string
  status: PlanStepStatus
  depth: number
  /** Dueño del paso (cambio 5 de 2.1): la persona, build o un subagente. */
  owner: PlanStepOwner
  /** Estado real cuando el dueño es un subagente. */
  ownerState?: PlanOwnerState
  specialist?: string
  /** Pregunta a la persona que tiene el paso bloqueado. */
  question?: string
  /** Paso que Build cerró sin prueba (done-when sin verificar). */
  unverified?: boolean
  /** plan.checks (2.4.12): resultado del `check` del paso. Ausente si no tiene check o aún no corrió. */
  check?: "pass" | "fail" | "timeout" | "not-run"
  /** Padre (árbol de subpasos), si lo tiene. */
  parent?: number
  /** Todas sus dependencias, terminadas o no. Ausente si no depende de nadie. */
  dependsOn?: number[]
  /** Pasos que lo tienen en `dependsOn` (todos, terminados o no). Los hijos no: los muestra el árbol. */
  dependents?: number[]
  /** Pasos abiertos que lo bloquean (dependencias sin terminar y hijos abiertos). Ausente si no espera a nadie. */
  waitingOn?: number[]
  note?: string
  /** Hora (ms) en que el paso pasó a en curso por primera vez. Ausente si nunca empezó. */
  startedAt?: number
  /** Hora (ms) en que el paso se cerró por última vez (entregado, saltado o fallido). */
  finishedAt?: number
  /** (finishedAt ?? now) - startedAt. Solo si hay startedAt. */
  durationMs?: number
  /** Tiempo bloqueado ya cerrado (ms): suma de las esperas a la persona que terminaron. Ausente si nunca estuvo bloqueado. */
  blockedMs?: number
  /** Hora (ms) en que empezó la espera abierta (el paso está bloqueado ahora). Ausente si no está bloqueado. */
  blockedAt?: number
}

/** Fichero de detalle del plan: ruta y hora de su última escritura. */
export interface PlanViewDetail {
  path: string
  updatedAt: number
}

/** Lo que pinta la TUI. `done` cuenta solo los entregados (como «Entregados» del Markdown). */
export interface PlanView {
  version: number
  goal: string
  /** Lo que el plan espera, en una línea («waiting: you (2) · fixer (step 13)»). Vacía si no espera a nadie. */
  header: string
  /** Procesos de fondo vivos de la tarea. */
  processes: PlanViewProcess[]
  /** renderPlanMarkdown: el mismo Markdown que ve la persona en el fichero del plan. */
  markdown: string
  progress: {
    done: number
    total: number
    /** Primer paso en curso, en orden de vista. */
    current?: { id: number; title: string }
  }
  steps: PlanViewStep[]
  /** Hora de creación del plan (ms). */
  createdAt: number
  /** Hora de cierre (ms), si el plan está cerrado. */
  closedAt?: number
  /** (closedAt ?? now) - createdAt. */
  elapsedMs: number
  /** Hora del servidor al calcular la vista: el cliente la usa para corregir el desfase al contar en vivo. */
  now: number
  /** Fichero de detalle, si el plan tiene uno que existe. */
  detail?: PlanViewDetail
}

/** Respuesta de `plan.detail` con éxito: el Markdown del detalle. */
export interface PlanDetail {
  path: string
  markdown: string
  updatedAt: number
}

/** Respuesta de `plan.view`. Sin `sessionID` responde `{ error }`, como el resto de métodos. */
export interface PlanViewOutput {
  /** plan.bar (2.4.12): el servidor dice si la barra del plan está encendida; los clientes no la leen de otro sitio. */
  bar?: boolean
  rootID?: string
  plan?: PlanView | null
  error?: string
}

/** Cuerpo del evento `plan.updated`. */
export interface PlanUpdatedEvent {
  rootID: string
  version: number
}

/**
 * Búfer de la TUI para valores secretos (client/tui.tsx). Funciones puras aquí, en rpc-ui.ts, porque
 * client/build.mjs solo transforma este fichero y tui.tsx: un import desde core/ quedaría sin compilar.
 */

export const MASK_CHAR = "•"

/** Subconjunto de KeyEvent de @opentui/core que usa el búfer. */
export interface MaskKey {
  readonly name: string
  readonly sequence?: string
  readonly ctrl?: boolean
  readonly meta?: boolean
  readonly shift?: boolean
}

export type MaskAction = "edit" | "next" | "prev" | "submit" | "cancel" | "none"

export interface MaskStep {
  readonly action: MaskAction
  readonly text: string
}

/** Lo que se pinta en lugar del valor: un `•` por carácter (código de punto, no bytes). */
export function maskText(text: string): string {
  return MASK_CHAR.repeat([...text].length)
}

const printable = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0
  return code >= 0x20 && code !== 0x7f
}

/**
 * Un paso de edición. Devuelve el texto nuevo y la acción: `submit`/`cancel`/`next`/`prev` no cambian
 * el texto. Teclas con Ctrl/Meta no editan. Un pegado de texto imprimible entra entero.
 */
export function stepMask(text: string, key: MaskKey): MaskStep {
  if (key.ctrl || key.meta) return { action: "none", text }
  switch (key.name) {
    case "return":
    case "enter":
      return { action: "submit", text }
    case "escape":
      return { action: "cancel", text }
    case "tab":
      return { action: key.shift ? "prev" : "next", text }
    case "up":
      return { action: "prev", text }
    case "down":
      return { action: "next", text }
    case "backspace":
      return { action: "edit", text: [...text].slice(0, -1).join("") }
  }
  const sequence = key.sequence ?? ""
  if (sequence.length > 0 && [...sequence].every(printable)) return { action: "edit", text: text + sequence }
  return { action: "none", text }
}
