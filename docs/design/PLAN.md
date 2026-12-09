# Diseño: plan y lista de tareas para el swarm y el advisor

Estado: **diseño, sin código** (2026-12-08). Nada de esto está implementado. Relacionado
con `docs/design/LEARN.md` (advisor ampliado) y `docs/design/TOUR.md`.

## Objetivo

Que una tarea de varios pasos tenga una lista de tareas, adjunta opcionalmente a un plan,
que:

- no se olvide a mitad de una sesión larga ni después de compactar;
- deje ver a la persona en qué punto está la tarea;
- sirva de estado común entre `build`, sus subagentes y el advisor;
- **no gaste turnos del modelo en mantenerla**.

## Antecedentes

### OpenCode

- Julio de 2026: la v2 quita `todowrite`/`todoread` (PR #35989).
- Motivo, de rekram1-node en el issue #42421: *«it slows agent down and we haven't
  noticed significant performance improvements from its existence»*.
- El issue se llena de quejas: no se ve el progreso en sesiones largas, y tras compactar
  el modelo olvida la lista.
- Octubre: vuelve en v2.2 detrás de `experimental.todo: true`, apagado por defecto (PR
  #56947 y #56948; app de escritorio y web desde v2.2.0). Vuelve sin sus instrucciones en
  el prompt, así que los modelos casi no la usan (#59259, abierto).
- 13 de noviembre: thdxr abre un PR para quitarla otra vez, herramienta y flag (#63800), y
  lo cierra sin fusionar.
- Los tipos de `@opencode/schema` que usa apex todavía traen el flag `todo` («Off by
  default in every build»).

Conclusión: es una pieza en el aire; apex no debe depender de ella.

### Manus

- Usaba un `todo.md` que el agente reescribía en cada paso para repetir el objetivo al
  final del contexto, donde el modelo atiende más («Context Engineering for AI Agents:
  Lessons from Building Manus», julio de 2025).
- Después midió que cerca de un tercio de las acciones se iba en actualizar esa lista, y
  pasó a un agente planificador que reparte tareas a subagentes ejecutores (webinar con
  LangChain, octubre de 2025).
- Lección: la lista no sobra; sobra que la mantenga quien ejecuta.

## Postura

- Lo que miden los de OpenCode es creíble: si el agente que ejecuta mantiene la lista,
  gasta turnos, y cada turno vuelve a leer todo el contexto. En tareas cortas con un
  modelo fuerte, que no mejore el éxito es creíble.
- Pero la lista sirve para tres cosas que esa medida no recoge: no olvidar pasos en
  tareas largas y tras compactar, que la persona vea el progreso, y coordinar a varios
  agentes.
- El swarm ya tiene la forma que Manus encontró: `plan`/`build` planifican y los
  subagentes ejecutan. La lista se monta sobre eso y **la mantiene apex por código**.
- No se da por bueno sin medir: ver «Medición».

## Diseño

### De dónde sale la lista

- El agente `plan` ya escribe pasos en orden, con el especialista de cada uno y cuáles
  pueden ir en paralelo (`PLAN_PROMPT` en `swarm-prompts.ts`).
- Cuando la persona aprueba un plan de `plan.minSteps` pasos o más, el agente primario que
  lo va a ejecutar lo registra **una vez** con `apex_plan_set`.
- Sin plan escrito también vale: `build` puede registrar una lista corta al empezar una
  tarea de varios pasos. «Adjunta opcionalmente a un plan»: si el plan está en un fichero
  (solo cuando la persona lo pide), la lista guarda su ruta.

Contenido:

| Campo | Qué es |
|---|---|
| `goal` | El objetivo en una frase, en imperativo, con lo que no se debe cambiar. Va delante de la lista: repetir el objetivo con fuerza reduce la deriva más que la lista sola. |
| `steps[]` | `id`, título corto, especialista, ficheros (opcional), grupo paralelo (opcional), estado, sesión hija, nota (tipo de `NEEDS` o primera línea del fallo), fechas |
| `source` | Ruta del plan si es un fichero, o el mensaje donde se aprobó |
| `version` | Sube con cada cambio del plan |

### Quién la mantiene: apex, por código

`build` marca el paso al delegar: la primera línea del encargo al subagente es
`[step N]`. apex la lee en `tool.hook("execute.before")` sobre la herramienta `subagent`
y enlaza la sesión hija con el paso.

Comprobado en el banco de fase 0 (2026-12-08): `execute.before` sobre `subagent` ve el
encargo entero (`{ agent, description, prompt }` con el `[step N]`); la salida de
`execute.after` llega vacía, **sin el ID de la hija**, así que el enlace paso → sesión
hija se hace buscando la hija recién creada por `parentID` (`session.list({ parentID })`).
En ese banco el bus no emitió `session.created`, así que no se depende de ese evento.

| Pasa esto | El paso queda | Cómo lo sabe apex |
|---|---|---|
| `build` lo delega | En curso | `[step N]` en el encargo de `subagent` |
| El subagente termina sin `NEEDS` | Entregado | `session.execution.succeeded` de la sesión hija |
| El subagente termina con `NEEDS` | Bloqueado (con el tipo) | Bloque `NEEDS` al final de su informe |
| El subagente falla | Fallido | `session.execution.failed` de la sesión hija |
| `build` responde al `NEEDS` y continúa la hija | En curso | `subagent` con el `sessionID` de esa hija |

- El modelo solo toca la lista con `apex_plan_update` cuando cambia el plan (añadir,
  quitar, reordenar, dar un paso por saltado) o en lo excepcional: un paso que hizo `build`
  directamente, o uno entregado que no superó su verificación.
- «Entregado» no es «verificado»: `build` ya verifica por su prompt; solo avisa si la
  verificación falla.

### Repetir el objetivo sin romper la caché

- apex añade la lista, en 5 a 10 líneas (**techo: 10 líneas**; con más pasos, se resumen
  los terminados en una línea), al final de lo que va al modelo con
  `ctx.session.hook("context")`, el mismo punto que usa `redact.ts`. El bloque se añade
  **después** de redact y pasa también por él (títulos de pasos y notas pueden traer
  secretos). **No se guarda en la conversación**: lo anterior no cambia y solo se pagan
  esas líneas.
- Solo en sesiones primarias con una lista activa; los subagentes ya llevan su encargo.
- Formato:

```
[apex · plan v2] Objetivo: migrar la base sin cambiar la API pública.
✓ 1 Leer la configuración actual (explore)
▶ 2 Migrar el esquema (fixer) · ses_…
⏸ 3 Desplegar (build) · NEEDS user
· 4 Verificar en producción (explore)
```

- Modos (`plan.recite`): `always` (cada llamada), `after-compaction` (solo tras compactar,
  hasta que se cierre la lista) u `off`.
- Comprobar en la fase 0 que el bloque efímero no rompe la caché: dónde pone OpenCode los
  puntos de caché y cuántas lecturas de caché hay con y sin bloque.

### Árbol y dependencias (decisión de Antonio, 2026-12-09)

Los pasos forman un árbol con dependencias:

- `parent`: subpasos. Un padre se marca entregado solo cuando terminan todos sus hijos, y vuelve a
  pendiente si se abre otro hijo. El hijo no espera a su padre.
- `dependsOn`: uno o varios pasos que deben estar terminados antes. Terminado = `delivered` o `skipped`.
- Validación al guardar: IDs existentes, sin autorreferencias ni ciclos (dependencias + padre→hijo).
  Entrada inválida: no se guarda nada y la tool explica por qué.
- «Espera» se calcula, no se guarda: dependencias o hijos sin terminar. «Listos» = pendientes sin espera.
- Referencias: en `apex_plan_set`, por posición 1..n; en `apex_plan_update.add`, IDs existentes o los
  nuevos (que reciben `lastID+1…`, devueltos en `added`). En `set`, `parent: 0` quita el padre.
- Freno al delegar `[step N]` con espera abierta: `plan.dependencies` = `warn` (por defecto: aviso al
  agente y delega), `block` (la llamada falla con `step N waits on: …`) u `off`.
- Vistas: sangría por nivel, «espera a: 3, 5» y una línea «Listos: …»; un plan sin `parent` ni
  `dependsOn` se ve exactamente igual que antes.
- Quitar un paso deja a sus hijos en la raíz y lo borra de las dependencias de los demás.

### Tiempos, dependientes y detalle (segunda fase, 2026-12-09)

Datos para el seguimiento en vivo; los planes viejos siguen funcionando sin estos campos.

- Tiempos por paso: `startedAt` la primera vez que pasa a en curso (no se pisa); `finishedAt` al cerrarse
  (`delivered`, `skipped` o `failed`). Reabrir borra `finishedAt` y conserva `startedAt`. Entregar sin
  pasar por en curso deja `startedAt` vacío. El padre sella igual que cualquier paso (`settleParents`).
  Se sella en `patchStep`/`applyUpdate` (`timed`), y `commitPlan` sella lo que cambió sin pasar por ellos
  (`stampTransitions`: p. ej. el `skipped` de un formulario de aprobación).
- Tiempos del plan: `createdAt`, `closedAt`, y en la vista `elapsedMs` = (cierre o ahora) − creación.
- `plan.view` (RPC `apex-ui`) añade por paso `parent`, `dependsOn` (todas), `dependents` (los que
  dependen de él o son sus hijos), `startedAt`, `finishedAt` y `durationMs` (= (fin o ahora) − inicio, solo
  si hay `startedAt`). Del plan: `createdAt`, `closedAt?`, `elapsedMs`, `now` (hora del servidor, para
  corregir el desfase al contar en vivo) y `detail?` ({`path`, `updatedAt`}).
- Detalle: `apex_plan_set` y `apex_plan_update` aceptan `detail` (Markdown con diseño, porqué y notas por
  paso). Se escribe en `.opencode/apex/plans/plan-<raíz corta>-detail.md`, con escritura atómica, y se guarda
  su ruta en `detailPath`. En update, `detail` sustituye el contenido, pero nunca toca el `source` del usuario.
  Sin `detail`, si `source` es un fichero legible, ese es el detalle (`detailPath` = su ruta).
- RPC nuevo `plan.detail` `{ sessionID }` → `{ path, markdown, updatedAt }`, o `{ error }` si no hay plan,
  no hay detalle, el fichero falta o pasa de 200 KB (el mismo tope al escribir).

### Dónde vive

En el registro de apex de la máquina, ligada al ID de la sesión raíz, como el resto de
`LEARN.md`. Sobrevive a compactar, a reiniciar y a mover la sesión de proyecto.

### Verla

- `/apex-plan`: muestra la lista en la sesión, por steer con `resume: false` (convención
  de las respuestas de comandos de apex).
- Aprobar el plan con un formulario de OpenCode, y estado en vivo con las partes TUI y de
  la app de escritorio: ver `docs/design/UI.md`.
- El tour la enseña en el paso del swarm cuando hay una activa.

### Al cerrar

Cuando el turno de la sesión raíz termina con pasos pendientes, en curso o bloqueados y
sin ninguna hija trabajando, apex añade **una** nota: «pasos sin terminar: 3 (bloqueado:
user), 4». El modelo decide si sigue o explica por qué para. Por código, sin llamada extra.

### Para el advisor

- **Permisos**: sabe en qué paso está la tarea y si la acción encaja con el plan aprobado.
  Es un indicio, no un permiso automático: lo destructivo sigue preguntando.
- **Pistas**: «te saltaste el paso 2», «el paso 4 ya lo hizo la sesión X».
- **Sesiones relacionadas**: el objetivo y los títulos de los pasos entran en la huella de
  la ficha.
- **Aprendizaje**: las diferencias entre plan y realidad (pasos fallidos, repetidos o que
  aparecieron sin estar) son buenas candidatas a lección.

### Cambios en los prompts del swarm

- `build`: con un plan de `plan.minSteps` pasos o más, `apex_plan_set` una vez; `[step N]`
  en la primera línea de cada encargo; `apex_plan_update` solo cuando cambie el plan; no
  dar la tarea por terminada con pasos pendientes sin decirlo.
- `plan`: numerar los pasos de forma estable, con el especialista y el grupo paralelo,
  para que `apex_plan_set` los tome tal cual.

## Medición

Antes de fijar el valor por defecto, con el swarm encendido:

- Conjunto fijo de tareas de 5 pasos o más, algunas largas con compactación forzada.
- Dos brazos: `plan.enabled` en `true` y en `false`, mismos modelos.
- Métricas:
  - pasos pedidos que se quedaron sin hacer (con una rúbrica por tarea);
  - tokens y turnos del modelo;
  - veces que la persona tuvo que recordar algo;
  - comportamiento tras compactar;
  - coste del bloque de `plan.recite`.

Es lo que OpenCode no publicó cuando quitó la lista.

## Configuración prevista

```jsonc
{
  "plan": {
    "enabled": true,
    "minSteps": 3,
    "recite": "always",          // "always" | "after-compaction" | "off"
    "closeCheck": true
  }
}
```

## Fases

0. **Comprobaciones**: consolidadas con las de los otros documentos en
   `docs/design/ROADMAP.md` (fase 0 común).
1. **Base**: almacén en el registro, `apex_plan_set`/`update`/`get`, marcas `[step N]`,
   estados automáticos, `/apex-plan`, nota al cerrar, cambios en los prompts de `build` y
   `plan`. Tests con dependencias inyectadas.
2. **Recitado y medición**: `plan.recite` con medida de caché; las dos tandas de la
   medición; valor por defecto según los datos.
3. **Advisor**: permisos, pistas, sesiones relacionadas y aprendizaje con la lista (junto
   con las fases 2 y 3 de `LEARN.md`).

## Preguntas abiertas

- Entra en la 2.0.0 junto con `LEARN.md` y el tour (provisional, revisión 2026-12-08:
  es la decisión de alcance registrada; el reparto por fases está en
  `docs/design/ROADMAP.md`).
- Sin swarm: si la lista se ofrece al `build` normal (las actualizaciones serían turnos del
  modelo, justo el coste que midió Manus) o solo existe con el swarm.
- Convivencia con `experimental.todo` de OpenCode: ignorarlo, desaconsejarlo o reflejar la
  lista en `todowrite` para que la interfaz la dibuje. (Fase 0: con el flag activo la
  herramienta `todowrite` existe, entrada `todos`, y el modelo la usa si se lo piden;
  apex la detecta por el hook de herramientas.)
- Si «verificado» merece ser un estado propio que `build` marque.

## Fuentes

- OpenCode: PR #35989, issue #42421, PR #56947, PR #56948, issue #59259, PR #63800
  (github.com/anomalyco/opencode).
- Manus: https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus
  y notas del webinar en https://rlancemartin.github.io/2025/10/15/manus/

## Historia

- **2026-12-08**: primera versión. Antonio duda de que quitar la lista de tareas no
  aporte; se diseña una lista adjunta al plan que mantiene apex por código, compartida por
  swarm y advisor, con medición antes de fijar el valor por defecto.
- **2026-12-08 (revisión)**: techo de 10 líneas para el bloque recitado y orden fijado
  con redact (el bloque también se redacta); fase 0 común en `docs/design/ROADMAP.md`;
  alcance 2.0.0 marcado provisional según la decisión registrada.
