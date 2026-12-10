# Hoja de ruta 2.0.0: fase 0 común y orden de fases

Estado: **diseño, sin código** (2026-12-08). Consolida las fases 0 que estaban repetidas
en `LEARN.md`, `PLAN.md`, `TOUR.md` y `UI.md`, y fija el orden entre fases. Los cuatro
documentos remiten aquí.

## Entregado en 1.6.0 (2026-12-10)

Se publica ya como 1.x, con lo que está implementado en esta versión:

- `LEARN.md` fases 1–3 (base, pistas, consulta, sesiones relacionadas, choques, fork, aprendizaje y bibliotecario).
- `PLAN.md` fase 1 (lista, `[step N]`, `/apex-plan`).
- `UI.md` fases 1–2 parciales: `/apex-plan-approve`, RPC `apex-ui` y formulario de `/learn-pending`.
- `TOUR.md`: tour, demostraciones, aviso y contadores de redact, cred, idle-compact, guard y events.
- Defaults: `modules.swarm: true` y `advisor.decisive: true` (entregados en 1.6.0, no en 2.0.0).

## 2.0.0 (entrega completa)

Lo que falta para que 2.0.0 sea una entrega completa y limpia. Nada de ello está en 1.6.0:

- `PLAN.md` fase 2 (`plan.recite` y medición) y fase 3 (el advisor usa el plan).
- `TOUR.md`: contadores de advisor y swarm, y el formulario del paso 8.
- `UI.md` fase 2: formularios de cortacircuitos y choque, y notas de una línea por paso.
- Veredictos de fase 0 pendientes: ⏳ 12, 13, 16, 21 y 22.

## Alcance de la 2.0.0 (provisional, revisión 2026-12-10)

Reparto de lo que queda, pendiente de que Antonio lo confirme:

| Pendiente para 2.0.0 (entrega completa) | Puede esperar a una 2.x |
|---|---|
| `PLAN.md` fases 2 (recitado y medición) y 3 (el advisor usa el plan) | `LEARN.md` fase 4 (pasada nocturna, `/learn promote`) |
| `TOUR.md`: contadores de advisor y swarm, formulario del paso 8 | `UI.md` fases 3–4 (parte TUI y parte de la app de escritorio) |
| `UI.md` fase 2: formularios de cortacircuitos y choque, notas de una línea por paso | — |
| Veredictos de fase 0 ⏳ 12, 13, 16, 21, 22 | — |

Lo de la columna derecha no rompe ni cambia defaults: puede publicarse después sin
mayor de versión.

## Dependencias entre fases

```
LEARN 1 (registro, recolector, model-tiers, defaults) ──► todo lo demás
   ├─► LEARN 2 (pistas, relacionadas, choques, fork)
   │      └─► LEARN 3 (aprendizaje, bibliotecario) ◄── UI 2 (formulario /learn pending)
   ├─► PLAN 1 (lista, [step N], /apex-plan) ──► PLAN 2 (recitado + medición A/B)
   ├─► UI 1 (RPC + eventos) ──► UI 2 (formularios) ──► UI 3 (TUI) ──► UI 4 (GUI)
   └─► TOUR 1 (contadores apex_stats) ──► TOUR 2 (tour; usa decisive=true, formulario
          de UI 2 en el paso 8 y /apex-plan si existe) ──► TOUR 3 (README)
```

- El paso 3 del tour necesita `advisor.decisive: true` (LEARN 1).
- El formulario de aprobación del plan (UI 2) necesita PLAN 1; el de `/learn pending`,
  LEARN 3; el del paso 8 del tour, TOUR 2. UI 2 se puede entregar por partes.
- Las cifras del tour sobre el advisor ampliado solo aparecen cuando LEARN 2–3 están;
  el tour es honesto y omite la fila si no hay datos.

## Fase 0: comprobaciones y medida, sin tocar producción

Cada punto termina con un veredicto escrito aquí (✅ comprobado / ◐ parcial / ⏳
pendiente) y, si es durable, una nota en Hindsight.

**Banco de pruebas (2026-12-08)**: OpenCode 2.4.5 aislado (`opencode serve`, HOME y
`OPENCODE_CONFIG` propios en `/tmp/apex-f0`), plugin sonda local que registra hooks,
transforms, eventos del bus, storage y `session.list`; dos proyectos (projA/projB) y
sesiones con el modelo gratuito `opencode/big-pickle`. Nada tocó producción.

### Permisos y agentes

1. ✅ **Reglas del usuario para el agente del advisor.** La forma V2 es
   `agents.<id>.permissions` (**array** de reglas `{action, resource, effect}`), no el
   mapa `agent.<id>.permission` del ejemplo de `LEARN.md` (que es sintaxis V1 y no creó
   el agente). Composición observada sobre un agente creado por transform (upsert) y
   configurado por el usuario: **reglas del transform primero, las del usuario del
   config añadidas después** (y al final las extra de serie, como `deny browser`); con
   «última coincidencia gana», el usuario puede abrir la biblioteca… y también romper el
   advisor (`apex_advisor_decide: deny`): documentarlo. `ensureAdvisorAgent` NO necesita
   leer las reglas del usuario: OpenCode ya las compone detrás. Ojo: `ctx.agent.transform`
   **no ve** los agentes definidos en el config del usuario (`editor.get` los devuelve
   undefined incluso tras recarga); solo ve los de serie y los creados por transforms.
2. ✅ **Freno de choques: los dos mecanismos caracterizados.**
   - (a) Correlación verificada: `tool.hook("execute.before")` corre **antes** que
     `permission.hook("evaluate")` para la misma llamada, y el `source.id` del permiso
     **es** el `Tool.CallID` de `execute.before`. El freno puede hacerse en `evaluate`
     (efecto → `ask`) con los argumentos cacheados por call id, registrando el hook
     después de los de swarm/guard.
   - (b) `ctx.permission.assert` probado: con el ruleset por defecto (`allow *`) la
     acción `apex_conflict` **pasa sola, sin preguntar** — hace falta inyectar antes una
     regla `{action: "apex_conflict", effect: "ask"}` (por `agent.transform` o en las
     reglas de la sesión). Con la regla: queda pendiente con `metadata.reason` visible,
     y la respuesta decide: `once` → el assert vuelve bien; `reject` con mensaje → falla
     con `Tool.Error` y el mensaje («no toques pgsql»), capturable; `reject` sin mensaje
     → **interrumpe la fibra** («ends the current step»): si apex lo llama desde un
     watcher propio, debe correr en una fibra aparte o el watcher muere (le pasó a la
     sonda). Respuesta por API: `{"decision": "once"|"always"|"reject", "message"?}`.
3. ✅ **`external_directory`**: una escritura fuera del proyecto emite DOS evaluaciones
   para la misma llamada (mismo `source.id`): `external_directory` con recurso
   `<dir>/*` y `edit` con el fichero. La base del bibliotecario debe permitir
   `external_directory` para las rutas de la biblioteca, además de la herramienta.

### Sesiones y eventos

4. ✅ **`session.moved` llega a TODAS las instancias** (el bus es global; el evento trae
   la location nueva y el `projectID` nuevo, sin `location` propio del evento). Los
   subagentes **se mueven con la raíz** (hijo con `parentID` intacto y directorio nuevo
   tras mover solo la raíz). Refuerza el dueño único por proceso.
5. ✅ **`ctx.storage` es global al servidor, no por directorio**: la instancia de projB
   lee las claves escritas por la de projA y `scan` las lista todas. Vale para la
   relación raíz → advisor dentro de un servidor; el registro en `stateDirectory` sigue
   haciendo falta para compartir entre servidores.
6. ✅ **`session.list` desde el plugin ve sesiones de todos los proyectos**, con su
   directorio (forma: `{ data, cursor }`).
7. ◐ **El bus entrega todos los eventos a todas las instancias** (comprobado con
   `execution.succeeded/started`, `inbox.*`, `form.*`, `compaction.*` de sesiones de otro
   directorio). Tipos de error de `execution.failed` reales: pendiente. OJO: en el banco
   **no se observó ningún `session.created` en el bus** (ni al crear por API ni al crear
   el hijo el subagent); el enlace raíz→hija se hace con `parentID`
   (`session.get`/`list`), no esperando ese evento. OJO 2: pedir un **modelo
   inexistente** (`opencode/no-existe-123`) no falla: OpenCode usa otro modelo en
   silencio (respondió `big-pickle`). Para «modelo fuera del catálogo» el mantenimiento
   no puede esperar un error: tiene que comparar el modelo pedido con el usado
   (`message.model`) o vigilar el catálogo (`model.updated`).
8. ✅ **Escrituras concurrentes: releer-cambiar-escribir NO basta.** Medido con 4
   procesos × 200 escrituras al mismo árbol: sin bloqueo se perdieron **560 de 800**
   actualizaciones (quedaron 240). Con un bloqueo por ficha (`mkdir` atómico, caducidad
   de 10 s para procesos muertos, espera de 5 s y aviso si no lo consigue) quedan
   **800 de 800**. Implementado en `core/registry.ts` y cubierto en `test/plan.test.ts`.
   Consecuencia para el diseño: `commitState` del swarm (`apex-swarm.json`) tiene el mismo
   riesgo con varios servidores; al sacar `core/model-tiers.ts` (LEARN fase 1) debe usar
   este mismo bloqueo.
9. ✅ **Compactación nativa sin modelo**: `session.hook("compaction")` +
   `result = { summary }` se usa tal cual (el `ended` llevó el texto de la sonda, al
   instante y sin llamada al modelo). Matiz importante: **los hooks de sesión corren solo
   en la instancia de la location de la sesión** (tras mover la sesión a projB, el hook
   saltó solo en projB), a diferencia del bus. Y los hooks/transforms del plugin son
   Effect: hay que `yield*`-los (sin eso no quedan registrados y no hay error).
10. ◐ **Sintético**: con `resume: false` va al inbox y se entrega al siguiente turno; el
    modelo **sí lo recibe** (respondió citándolo), así que cuesta tokens. `description`
    existe para mostrar una etiqueta en vez del texto completo (tipos). Cómo se ve en
    TUI/app: pendiente visual. Extra: un `compact` manual con inbox pendiente despierta
    la sesión y consume lo encolado.
11. ◐ Crear sesión desde el plugin ya lo hace apex (advisor). **Ojo**: crear una sesión
    por API en otro directorio **no arranca la location** (los plugins de ese directorio
    no se instancian hasta la primera llamada con esa location); la llegada de la persona
    a la sesión del tour queda pendiente de probar en la TUI/app.

**Prueba de extremo a extremo del módulo `plan` (2026-12-08, rama `feat/2.0-fase1`)**: con
`modules.plan` y `modules.swarm` en el banco, el modelo (`build` con modelos gratuitos)
registró la lista con `apex_plan_set`, delegó los pasos 1 y 2 en `explore` con `[step N]`,
y apex los llevó solo `pending → in-progress → delivered` (hija enlazada por `parentID`);
el modelo hizo el 3 y la lista se cerró sola al entregarse todo (`active: false`).
Comprobado además: `apex_plan_update` lo usó el modelo (la lista llegó a la v2) y el
ruta NEEDS: un subagente que termina con el bloque `NEEDS` deja su paso en
`blocked (user)` con la hija enlazada (informe leído del aviso del inbox); la continuación
por `sessionID` (respuesta al NEEDS) no se pudo forzar con el modelo gratuito (creó otra
delegación) y queda sin probar en vivo, solo por lectura de código;
comando `/apex-plan` ejecuta, pero su salida es un sintético con `resume: false`, que
**queda en el inbox hasta el siguiente turno** (no se ve al momento): decidir si el
comando debe despertar la sesión (`resume: true`, cuesta un turno) o aceptar la espera;
cómo lo muestra la TUI está pendiente de ver (#10).

### Coste y medida

12. ⏳ Caché por el gateway `acp`: no se puede medir en el banco (sin credenciales ni
    gateway); pendiente en producción, con gasto mínimo autorizado.
13. ⏳ Volumen de actividad por hora tras el filtro: pendiente de medir en producción.
14. ◐ **Bloque efímero al final de los mensajes**: con `big-pickle` (que sí reporta
    caché), añadir por el hook `context` un mensaje de usuario cambiante al final NO
    redujo las lecturas de caché (3584 leídos en el turno 2 con y sin bloque); solo se
    pagan las líneas añadidas (+23 tokens de entrada). Pendiente repetirlo con el
    proveedor real (`acp`/Anthropic). Extra: las partes de texto de los mensajes admiten
    `cache` (CacheHint): OpenCode marca ahí los puntos de caché.
15. ✅ El catálogo trae `cost` por modelo (`input`, `output`, `cache.read/write`): la
    estimación de ahorro del tour es viable cuando hay precios.
16. ⏳ Tokens de un tour completo con `tier:fast`: necesita el tour (fase 2 de TOUR).

### Swarm y plan

17. ✅ **`execute.before` sobre `subagent` ve el encargo entero**: `input` =
    `{ agent, description, prompt }`, con el `[step N]` en el prompt. El resultado de
    `execute.after` llegó **vacío** (sin `sessionID` de la hija): el enlace paso→hija se
    hace por `parentID` (la hija aparece en `session.list({parentID})` / `session.get`),
    no por la salida de la herramienta. PLAN.md ajustado.
18. ✅ Con `experimental.todo: true` aparece `todowrite` (entrada `todos`) y el modelo la
    usa si se lo piden: con la lista de apex habría dos listas; apex puede detectar su
    uso por el hook de herramientas y avisar o reflejarla (pregunta abierta de PLAN.md).

### Formularios (UI)

19. ◐ **Ciclo completo por HTTP verificado**: `POST /api/session/{id}/form` (campos
    `multiselect` con opciones y descripciones, `string`, `boolean`), `GET` lista y
    detalle con `state: {status: "pending"}`, `reply`, y el detalle pasa a
    `{status: "answered", answer: {...}}` — **el estado respondido persiste**, así que la
    conciliación al arrancar (`list`/`get`) funciona aunque los eventos `form.*` sean
    efímeros. Eventos `form.created`/`form.replied` llegan a todas las instancias.
    Pendiente visual: cómo lo dibujan TUI, app, web y un servidor remoto.
20. ✅ **Un formulario pendiente NO bloquea al agente**: con el formulario en `pending`,
    un prompt a la misma sesión corrió y terminó bien. Si ocupa el cuadro de texto en la
    interfaz: pendiente visual.
21. ⏳ Longitud y Markdown en títulos y descripciones: pendiente visual.
22. ⏳ Convivencia con `question` y con permisos pendientes: pendiente visual.
23. ✅ `events.emit` del RPC hacia las partes TUI/GUI: `plan.updated` `{rootID, version}` sale tras cada commit del plan (`onPlanCommitted`, plan.ts), en vivo. La TUI lo usa para el pie del prompt (UI 3). La GUI queda pendiente (UI 4).

## Historia

- **2026-12-08**: creado en la pasada de revisión, consolidando las cuatro fases 0 y
  añadiendo las comprobaciones nuevas de la revisión (assert del freno de choques,
  escrituras concurrentes, compactación nativa, external_directory del bibliotecario).
- **2026-12-08 (noche)**: banco de pruebas aislado en `/tmp/apex-f0` (OpenCode 2.4.5 +
  plugin sonda) y dos tandas de veredictos: resueltos 1–6, 9, 15, 17, 18 y 20; parciales
  7, 10, 11, 14 y 19; quedan 8, 12, 13, 16 y los visuales 21–23 (los visuales y el gasto
  en `acp` necesitan a Antonio).
