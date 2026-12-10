# Diseño: advisor ampliado — permisos, pistas, consulta, aprendizaje y sesiones relacionadas

Estado: **diseño, sin código** (2026-12-08). Nada de esto está implementado.

Sustituye al diseño anterior de este fichero: un módulo `learn` aparte, con su agente
`apex-learner`, que llevaba lo aprendido a Hindsight. Ver «Historia» al final.

## Objetivo

Que el advisor de apex, que hoy solo decide permisos, acompañe cada tarea:

- **Permisos**: lo de ahora, pero viendo qué está haciendo la sesión.
- **Pistas**: qué camino tomar, dónde buscar información, qué trampa se conoce ya.
- **Consulta**: los agentes de trabajo le preguntan y responde.
- **Aprendizaje**: convierte la experiencia de las sesiones en conocimiento aplicable
  (lecciones, procedimientos, preferencias) y lo deja en la biblioteca.
- **Sesiones relacionadas**: avisa de que un tema ya se trató en otra sesión hace un
  tiempo, o de que otra sesión lo está tratando ahora mismo, y frena los choques cuando
  dos sesiones modifican el mismo recurso a la vez.

Todo ello **sin depender de ningún backend de memoria**, con un consumo de tokens bajo y
sin perder calidad en lo que recuerda, aunque las sesiones duren días.

## Decisiones (Antonio, 2026-12-08)

| Tema | Decisión |
|---|---|
| Base | El advisor actual, no un módulo aparte. Mismo agente, más papeles. |
| Backend de memoria | Ninguno fijo. La biblioteca son las herramientas que se le permitan al agente en su configuración de opencode: embeddings locales, ficheros `.md` de notas, `MEMORY.md`, localmem, Hindsight… por API, MCP o tool. apex no sabe cuál hay. Prompt + permisos. |
| Topología | Un advisor por árbol de sesiones (como hoy) y **un único escritor común** (bibliotecario). |
| Coste | Activación por eventos, sin sondeo periódico. La actividad del árbol, ya filtrada, va adjunta a cada activación. Contexto con techo. |
| Modelo | Uno flash (rápido y barato), configurable, cubierto por el mantenimiento de modelos de apex. |
| Identidad del árbol | Todo lo de un árbol (advisor, cola, cursor, ficha) va ligado al **ID de la sesión raíz**, nunca al directorio, y se guarda en un registro de la máquina en `stateDirectory`. El proyecto es un atributo con historial. Así mover una sesión de proyecto no rompe nada. |
| Sesiones relacionadas | Registro de sesiones de apex con una ficha por árbol: huella de recursos calculada por código + resumen corto escrito por el advisor. Detección por código; el advisor solo decide si da la pista. Los choques sobre un recurso modificable se frenan sin LLM. |
| Valores por defecto | `modules.swarm` pasa a `true` (hoy `false`), con `swarm.autoAllow` en `true` también para quien recibe el swarm sin haberlo pedido. `advisor.decisive` pasa a `true` (decisión del 2026-12-08, revisión). Ver «Valores por defecto». |
| Plan y lista de tareas | Lista adjunta opcionalmente a un plan, mantenida por apex a partir de las delegaciones del swarm y compartida con el advisor: `docs/design/PLAN.md`. |
| Interfaz | Texto en la sesión, formularios de OpenCode para decisiones, RPC como fuente única y partes gráficas opcionales: `docs/design/UI.md`. |
| Versión | Se publica como **2.0.0** si incluye todo lo de este diseño (advisor ampliado, sesiones relacionadas, fallos de modelo, swarm por defecto) y el tour de bienvenida (`docs/design/TOUR.md`). |
| Alcance ahora | Solo diseño. |

## Punto de partida: lo que ya hace el advisor

- Una sesión lateral **por árbol**: la sesión raíz y sus subagentes comparten un advisor
  (`resolveRootSessionID`, `getOrCreateAdvisorSession` en `core/advisor-session.ts`).
- Título que sigue al de la raíz; la sesión queda entera como registro; se marca leída al
  responder (`markRead`).
- Ida y vuelta con herramienta: apex manda la petición con un `requestID` aleatorio
  (`req_<uuid>`), deja una promesa pendiente y el advisor responde llamando a
  `apex_advisor_decide`. Plazo de 10 s; sin respuesta, el permiso se queda como venía.
- Se activa en `ctx.permission.hook("evaluate")`, por defecto solo con efecto `ask`.
- Contexto: procesos afectados (`buildProcessContext`) y los últimos 10 mensajes del
  usuario pasados por redact (`buildConversationContext`).
- Agente oculto, modo subagent, modelo configurable, todo denegado salvo `execute` y su
  herramienta (`core/advisor-agent.ts`).
- Las sesiones advisor viven fuera del proyecto (`DEFAULT_ADVISOR_LOCATION`, en el
  directorio temporal) para que no se les inyecte el `AGENTS.md` del repositorio.
- Estado del proceso compartido entre instancias con `Symbol.for("apex.advisor.state.v2")`.
- Caché de veredictos (10 min) y registro de auditoría (100 entradas).

De la API de OpenCode (`@opencode/client`, comprobado en los tipos):

- `session.move` conserva el ID de la sesión y emite `session.moved` con el directorio,
  el `projectID` y la subruta nuevos.
- `session.list` admite `search`, `directory`, `project`, `parentID` y `archived`.

## Arquitectura

```
árbol A: raíz + subagentes             árbol B: raíz + subagentes
   │  actividad filtrada (cola)            │
   ▼                                       ▼
advisor A ── propuestas ──►  bibliotecario  ◄── propuestas ── advisor B
   │   ▲                        │  único que escribe
   │   └──── lee ──── biblioteca ◄┘
   └─► permisos · pistas · respuestas → sesiones del árbol A

registro de sesiones (por máquina): ficha por árbol → choques, paralelos, antecedentes
```

- Cada **advisor de árbol** ve solo su tarea, lee la biblioteca y nunca escribe en ella.
- El **bibliotecario** (`apex-librarian`) recibe propuestas ya resumidas, comprueba si la
  biblioteca ya lo sabe y escribe. Una sesión por servidor de OpenCode, con el mismo
  patrón de estado de proceso que el advisor.
- Por qué no una sola sesión para todo:
  1. La caché de prompt va por **prefijo**, no por sesión: si todos los advisors tienen el
     mismo prompt de sistema y las mismas herramientas, comparten esa parte en caché. La
     actividad de cada árbol no se comparte de ninguna forma; en una sesión única habría
     que releer la de todos en cada turno.
  2. Una sesión atiende sus mensajes de uno en uno: el permiso de un árbol esperaría a que
     acabe el trabajo de otro, y el plazo es de 10 s.
  3. Con varias tareas en el mismo contexto, el modelo las mezcla y recuerda peor.
- Lo que sí aporta una vista común (no escribir dos veces la misma lección desde dos
  sesiones, ver patrones entre sesiones) lo cubre el bibliotecario.
- Mismo patrón que ya se usó con Hindsight en agosto de 2026: `hindsight_save` y
  `hindsight_retain` denegados a todos los agentes salvo `librarian`.

## Papeles

| Papel | Se activa con | Hace | Herramienta | Plazo |
|---|---|---|---|---|
| Permisos | Permiso en `ask` (o todos con `evaluate: "all"`) | allow/deny con motivo, y con `decisive: true` (nuevo defecto en 2.0.0) la decisión se aplica | `apex_advisor_decide` (existe) | 10 s |
| Pistas | Tarea nueva, señal o sesión relacionada (abajo) | Busca en la biblioteca; solo si hay algo útil con fuente, deja una nota en la sesión de trabajo | `apex_advisor_hint` | Sin prisa |
| Consulta | Un agente de trabajo pregunta | Responde con su contexto y la biblioteca | `apex_advisor_ask` (la usan los agentes de trabajo) + `apex_advisor_answer` | 60 s |
| Aprendizaje | Inactividad del árbol, antes de `idle-compact` (si está activo; viene apagado) | Saca propuestas con evidencia y las manda al bibliotecario | `apex_advisor_propose` | Sin prisa |

**Prioridad dentro de la sesión del advisor.** Las peticiones entran por `steer` al turno
en curso, y un turno de fondo (pistas, aprendizaje) puede durar más que el plazo de 10 s
de un permiso. Regla: con un permiso pendiente no arranca trabajo de fondo; y un permiso
que llega en mitad de un turno de fondo lo corta (`ctx.session.interrupt`) sin avanzar el
cursor de la cola, así que el fondo se repite entero en la siguiente activación.

El prompt de sistema se organiza por secciones, una por papel, y no contiene nada
variable entre sesiones (ni fechas, ni títulos, ni índices de la biblioteca), para que el
prefijo sea idéntico en todos los advisors.

## Entrada: actividad filtrada, sin sondeo

### Recolector

apex escucha los eventos de las sesiones de cada árbol y acumula la actividad en una cola
por árbol (memoria del proceso + registro de la máquina en `stateDirectory`, con el ID de
la raíz como clave), con un cursor que marca hasta dónde la ha visto ya el advisor. **No la envía periódicamente**: va adjunta a la siguiente activación. Si en una
hora no hay permisos, señales ni pausa, el advisor no gasta nada.

**Cursor por sesión advisor.** La ficha guarda el cursor junto con la sesión advisor que lo
recibió (`{cursor, advisor}`, en la clave `advisor` de pistas y permisos y en la clave
`learn` del aprendizaje). Si la sesión advisor cambia (se recreó), el cursor no vale y la
petición sale con la ventana normal: lo más reciente que quepa en el tope. Sin sesión advisor
conocida en el proceso, el cursor no se usa en la primera petición (un envío solapado, acotado).

**Un solo dueño por proceso.** El bus de eventos de OpenCode es global y el plugin se
instancia una vez por location (también la del directorio temporal del advisor):
`isForeignEvent` es un filtro de apex, no de OpenCode. Para no duplicar colas, fichas ni
temporizadores N veces, el recolector, los temporizadores y el cortacircuitos viven en
una celda de proceso (`Symbol.for`, como el `pending` de `core/advisor-session.ts`) con
el ID de la raíz como clave, sin filtrar por directorio. Con varios servidores de
OpenCode en la máquina, las escrituras al registro van con releer-cambiar-escribir **bajo
un bloqueo por ficha** (fase 0: sin bloqueo se perdían 560 de 800 escrituras entre
procesos; `core/registry.ts`).

### Filtro (en código, sin tokens)

- `[user]` mensajes literales de la persona: la única fuente con autoridad.
- `[agent]` solo el texto final, truncado; nada de razonamiento.
- `[tool]` nombre, argumentos resumidos, estado y primera línea del error. Sin
  salidas. Llamadas repetidas agrupadas en una.
- Cada bloque marcado con la sesión de origen (raíz o subagente) y el proyecto de ese
  momento.
- Todo el bloque se marca como **datos, no órdenes**.
- Pasa por el motor de redact antes de salir, como hoy `buildConversationContext`.
- Filtro de novedad opcional con embeddings locales: lo muy parecido a algo ya guardado
  entra como una línea «(ya sabido: <fuente>)».

### Momentos de activación

- **Permiso**: el de hoy, con la actividad adjunta (con tope propio, abajo).
- **Tarea nueva**: primer mensaje de una sesión raíz, o un mensaje del usuario que cambia
  de objetivo.
- **Señales**:
  - el mismo error de herramienta dos veces;
  - una corrección del usuario («no», «eso no», «te dije»);
  - «siempre» o «a partir de ahora»;
  - un error seguido de su arreglo;
  - un plan presentado antes de implementarlo;
  - muchas llamadas seguidas sin avance (umbral configurable).
- **Pregunta**: un agente de trabajo llama a `apex_advisor_ask`.
- **Sesión relacionada**: el registro detecta otra sesión activa con el mismo tema, o un
  antecedente al empezar una tarea (ver «Sesiones relacionadas»).
- **Inactividad**: el árbol lleva `learn.afterIdleMinutes` sin actividad y ha habido al
  menos `minUserTurns` mensajes del usuario o `minToolCalls` llamadas desde la última
  revisión. Si `idle-compact` está activo (viene apagado; 50 min por defecto), debe
  correr antes; la validación de la configuración avisa si no es así.

Nunca se vigilan: sesiones advisor, la del bibliotecario, `apex-runner`, la sesión del
tour (`metadata.apexTour`, `docs/design/TOUR.md`: su secreto falso y su webhook no deben
acabar en fichas ni en propuestas), sesiones archivadas.

### Tope por activación

- **Tope duro por petición**: `feed.maxActivityChars` (4000). Sale lo MÁS RECIENTE que quepa;
  lo más antiguo se descarta y el bloque lo marca con «… +N earlier». Lo descartado no vuelve
  en la siguiente activación: el cursor queda en el último mensaje.
- `feed.maxChars` (12000) para pistas, consulta y aprendizaje, y `feed.maxPermissionChars`
  (3000) para permisos. Si un tope anterior es menor que `feed.maxActivityChars`, manda el menor.
- **Señales y tarea nueva** se calculan sobre lo nuevo desde el cursor (hasta `feed.maxChars`),
  igual que antes del tope: no se calculan sobre la ventana ya enviada. Una señal ya enviada en
  una petición no vuelve a disparar.
- **Aprendizaje**: el bloque lleva solo lo que la sesión advisor aún no vio, es decir, lo
  posterior al más reciente entre el cursor del aprendizaje y el de pistas/permisos de ese
  advisor. Sus conteos (`minUserTurns`, `minToolCalls`) siguen con el cursor del aprendizaje.
  Si no queda nada sin ver, el bloque dice «(activity already sent in earlier requests)».
- Sin actividad nueva en pistas o permisos, el bloque dice «(no new activity)».

### Contexto de conversación del permiso

- Los últimos `advisor.conversationMessages` mensajes del USUARIO, de la más reciente a la más
  antigua, mientras quepan. Sin prioridades especiales: un mensaje antiguo se trata igual que
  uno reciente.
- Bloque ≤ 2000 caracteres, cabecera incluida; cada mensaje ≤ 400. Lo que no cabe se descarta
  y se marca «… +N earlier». Lo mostrado sale en orden cronológico.
- Se redacta antes de recortar.

## Contexto y coste

- **Prefijo idéntico**: prompt de sistema y herramientas iguales en todos los advisors;
  siempre se lee de la caché.
- **Cola que solo crece**: lo ya enviado no se edita, así que cada turno paga a precio
  completo solo lo nuevo y el resto son lecturas de caché.
- **Techo** (`context.maxTokens`, 60k orientativo). Al llegar, apex compacta la sesión
  advisor con la compactación nativa: `ctx.session.compact` + `ctx.session.hook("compaction")`
  entregando en `result.summary` la nota de traspaso (≤ `context.carryOverTokens`), sin
  llamada extra al modelo. El corte queda en el historial de la sesión: sobrevive a
  reinicios y a descargas del plugin, cosa que un recorte hecho solo en el hook `context`
  no garantiza (el historial guardado seguiría creciendo y tras un reinicio se enviaría
  entero). La mayoría de los árboles terminan antes de llegar.
- **Inactividad**: el recorte se hace justo antes de que caduque la caché, como
  `idle-compact` (50 min con caché de 1 h): ese turno lee de la caché casi gratis y al
  volver solo hay que escribir una base pequeña. Nunca se manda nada solo para mantener
  la caché caliente.
- **Lo antiguo se recuerda por la biblioteca**: regla del prompt — lo anterior al último
  recorte solo se conoce buscando en la biblioteca; buscar antes de afirmar.

Modelo de coste, por activación:

```
contexto_medio × precio_lectura_caché
+ entrada_nueva × precio_escritura_caché
+ salida × precio_salida
```

multiplicado por (1 + idas y vueltas de herramientas). Por día, la suma de activaciones.
Los topes se fijan con datos de la fase 0, no a ojo. Referencia: el 2026-12-07 Hindsight
procesó unos 73 M tokens.

Aviso: por el gateway `acp` cada llamada abre una sesión de Claude Code, así que el prefijo
que llega a Anthropic no es solo el nuestro. Hay que comprobar que hay lecturas de caché
por esa ruta antes de fiarse del modelo de coste.

### Medición

`/advisor-stats`: activaciones por tipo, tokens por activación, lecturas de caché,
recortes, pistas dadas, consultas, propuestas enviadas y aceptadas por el bibliotecario,
y el estado de los modelos (ver «Fallos de modelo»).

## Pistas

- Lo normal es no decir nada. Una pista solo si tiene una fuente concreta que el agente
  de trabajo pueda comprobar (nota, skill, recuerdo).
- Formato corto: qué hacer o dónde mirar, por qué y la fuente.
- Límites: `hints.minIntervalMinutes` por sesión, `hints.maxPerSession`, y nunca la misma
  pista dos veces (hash).
- Entrega: mensaje sintético al final de la sesión de trabajo, como ya hacen `swarm.ts` y
  `events.ts`. Va al final, así que no rompe la caché de esa sesión.
- Los agentes de trabajo ya tratan lo que viene de la memoria como pista y no como prueba
  (`KNOWLEDGE_RULES` en `swarm-prompts.ts`).

## Consulta

- `apex_advisor_ask(question)`: herramienta para los agentes de trabajo. apex resuelve la
  raíz de la sesión que pregunta y manda la pregunta a **su** advisor.
- Mismo patrón que los permisos: `requestID` aleatorio, promesa pendiente, respuesta con
  `apex_advisor_answer(requestID, text, sources)`, plazo `ask.timeoutMs`.
- Útil para «¿dónde está documentado X?», «¿qué se decidió sobre Y?», «¿qué camino tomo?».

## Sesiones relacionadas

Caso real que lo motiva (2026-12-08): una conversación se bifurcó y las dos copias iban
a hacer la misma migración sobre `solverius/pgsql`. La copia tuvo que comprobar a mano
que el Postgres ya se había reiniciado a las 02:46 y que la otra estaba exportando. Este
mecanismo lo habría avisado antes de tocar nada.

### Registro de sesiones

Una ficha por árbol en `<stateDirectory>/sessions/`, con el ID de la raíz como clave.

- **Lo que pone apex por código, sin tokens**:
  - ID de la raíz, título, agente, inicio, última actividad, estado (activa, inactiva,
    archivada);
  - proyectos y directorios por los que ha pasado, con fecha de cada cambio;
  - **huella**: los recursos que ha tocado, separando lectura y modificación:
    - ficheros leídos y editados;
    - servicios, bases de datos y otros objetos que aparecen en los argumentos de las
      herramientas (por ejemplo `projectName`/`serviceName` de Easypanel, IDs de bases
      de datos, IDs de flujos de n8n, zonas y dominios);
    - rama de git;
    - firmas de los errores que han salido.
- **Lo que pone el advisor, sin llamada extra**: un resumen de 3 a 5 líneas (objetivo,
  decisiones, lo pendiente) que actualiza en las activaciones que ya hace
  (`apex_advisor_card`).
- **Opcional**: embedding local del resumen, para encontrar temas parecidos aunque se
  nombren distinto.

Extracción de recursos:

- Ficheros: de los `resources` del evento de permiso y de las entradas de las
  herramientas de edición.
- Herramientas MCP y de plugin: por defecto, los argumentos de tipo texto con nombres
  como `*id`, `*Id`, `*Name`, `name`, `path`, `url`, `domain`, `host`.
- Extractores por herramienta en la config (`related.extractors`) para lo que el defecto
  no cubra, y para marcar qué herramientas modifican (`mutates`).
- Shell: solo lo que se pueda sacar con seguridad (rutas, hosts); el resto no cuenta.

### Detección (por código)

| Caso | Cómo se detecta | Qué pasa |
|---|---|---|
| **Choque en paralelo** | Dos árboles activos **modifican** el mismo recurso dentro de `related.conflictWindowMinutes` (fichero, despliegue, cambio de esquema, cambio de configuración de un servicio) | Al momento y sin LLM: pregunta directa a la persona con el motivo («la sesión X cambió solverius/pgsql hace 2 min»), y las dos sesiones reciben un aviso. El advisor lo recibe solo como nota en su actividad: **nunca re-decide un choque**, ni con `decisive`. No cuenta para los límites de pistas. |
| **Mismo tema en paralelo** | Recursos o nombres en común con otro árbol activo, o resúmenes parecidos por encima de `related.similarity` | Se adjunta a la siguiente activación del advisor, que decide si da la pista |
| **Antecedente** | Al empezar una tarea o cambiar de objetivo: búsqueda en el registro por recursos y nombres, por embeddings si los hay, y por título con `session.list({ search })` de OpenCode | Los `related.maxResults` más parecidos, con su antigüedad, van adjuntos a esa activación; el advisor da la pista si vienen al caso |

Mecanismo del freno de choques (provisional, revisión 2026-12-08): el evento de
`permission.evaluate` no trae los argumentos de la herramienta, solo `resources`; el
único punto con los argumentos es `tool.hook("execute.before")`. Dos opciones, ambas
viables tras el banco de fase 0:

- **(a) En `evaluate`, con argumentos correlacionados** (verificado 2026-12-08):
  `execute.before` corre **antes** que `evaluate` para la misma llamada y el
  `source.id` del permiso es el mismo `Tool.CallID`, así que apex guarda los argumentos
  por call id en `execute.before` y en `evaluate` pasa el efecto a `ask` con el motivo.
  Requiere registrar este hook después de los del swarm y el guard (el host los recorre
  en orden de registro), para que `autoAllow` no lo vuelva a subir a `allow`.
- **(b) `ctx.permission.assert`** desde `execute.before`, con la acción
  **`apex_conflict`** y el recurso: OpenCode evalúa las reglas y pregunta. No depende del
  orden de los hooks y ni `swarm.autoAllow` ni los defaults del guard la tocan porque es
  una acción propia. Probado (fase 0, 2026-12-08), con tres matices: con el ruleset por
  defecto (`allow *`) pasa **sin preguntar**, así que apex debe inyectar antes una regla
  `apex_conflict: ask` por `agent.transform`; un rechazo con mensaje falla con
  `Tool.Error` (capturable, con el motivo de la persona); un rechazo sin mensaje
  **interrumpe la fibra** que llamó, así que el assert corre en una fibra aparte.

En ambos, quien quiera silenciar o endurecer el freno pone una regla para la acción del
freno en su configuración.

### Bifurcaciones

El caso que motiva el diseño es un fork: OpenCode emite `session.forked` y el plugin
tiene el hook `fork`. Al bifurcar, apex copia la huella y el resumen de la ficha original
a la nueva y enlaza las dos, así el aviso de paralelo llega desde el primer turno, sin
esperar a que la copia vuelva a tocar los recursos. Entra en la fase 2.

Formato de las pistas en la sesión de trabajo:

```
[apex · en paralelo] «Migrar Hindsight a solverius_pgsql» (otra sesión, activa hace 2 min)
está cambiando solverius/pgsql: cambió su imagen a las 02:46. Coordina antes de tocarlo.

[apex · antecedente] Hace 3 días, «…» (proyecto X). Se decidió: … Quedó pendiente: …
Ficha: apex_session_card ses_…
```

Para saber más, el agente de trabajo usa `apex_session_card(id)` (devuelve la ficha) o
`apex_advisor_ask`. Nunca se inyecta la conversación entera de otra sesión.

### Límites

- **Entre proyectos de clientes distintos** la pista solo lleva título, proyecto y fecha.
  El resumen y los recursos solo se comparten entre proyectos del mismo grupo
  (`related.groups`), para no pasar datos de un cliente a otro. Los choques sí se avisan
  siempre, porque el recurso es el mismo.
- **El registro es de una máquina**: no ve sesiones de otras (Hermes, el portátil). Para
  eso habría que publicar las fichas en una biblioteca compartida (fase posterior).
- **Sesiones anteriores al registro**: sin ficha. Se pueden rellenar con una pasada única
  o quedarse solo con el título, que `session.list` ya permite buscar.
- **Falsos choques**: dos sesiones que editan el mismo fichero a propósito (una revisa lo
  de la otra). El choque es un `ask` que `considerRelated` (advisor.ts) deja a la persona
  al momento, sin consultar al advisor; la ventana es corta (`related.conflictWindowMinutes`).

## Sesiones movidas de proyecto

`session.move` conserva el ID; por eso todo va ligado al ID de la raíz y no al directorio.
Al llegar `session.moved`:

| Pieza | Qué pasa | Qué hace apex |
|---|---|---|
| Recolector y temporizadores | Nada cambia de instancia: el bus es global y el recolector tiene un único dueño por proceso, ligado al ID de la raíz (ver «Recolector») | Solo se anota el cambio de proyecto en la cola y en la ficha |
| Advisor del árbol | Vive fuera del proyecto (directorio temporal): no se mueve | La relación raíz → advisor pasa al registro de la máquina, en vez de `ctx.storage` (fase 0: es global al servidor, no por directorio, pero no lo comparten varios servidores), así que sobrevive a reinicios y a cambios de directorio |
| Contexto del advisor | Su prompt de sistema no se toca (rompería la caché) | Se añade una línea a la actividad: «movida de A a B a las HH:MM» |
| Ficha del registro | Cambian directorio y proyecto | Se añade el nuevo al historial; las búsquedas de antecedentes y de biblioteca miran todos los proyectos por los que pasó |
| Lo aprendido | Lo anterior al cambio pertenece al proyecto viejo | Cada bloque de actividad lleva el proyecto de su momento; las propuestas usan ese |

## Aprendizaje y bibliotecario

### Propuestas

El advisor del árbol, al activarse por inactividad, revisa la actividad nueva y manda
propuestas con `apex_advisor_propose`. Responder «nada» es lo normal.

| Tipo | Qué es |
|---|---|
| `skill` | Procedimiento reutilizable: crear uno nuevo o parchear uno aprendido |
| `skill.suggest` | Cambio sugerido a una skill curada por personas; nunca se edita sola |
| `lesson` | Regla del entorno o del proyecto + su porqué |
| `preference` | Preferencia de la persona, con su cita literal |
| `correction` | Lo que la biblioteca daba por cierto, lo que es verdad ahora y la evidencia |

Cada propuesta lleva evidencia (cita del usuario o paso concreto, sesión de origen),
proyecto, persona si aplica, y una confianza.

### Reglas de calidad (tomadas de Hermes Agent)

- Solo lo que está fundamentado en la conversación.
- Lecciones, no registros: regla generalizable + porqué, sin fechas ni números de PR.
- Preferir skills de clase y parchear antes que crear.
- Una preferencia solo es permanente si la persona dice «siempre» o «a partir de ahora».
- No se captura: fallos de entorno, errores pasajeros, «X no funciona», tareas puntuales,
  intentos fallidos presentados como buena práctica.

### Bibliotecario (`apex-librarian`)

- Agente oculto, definido como el advisor. Una sesión por servidor de OpenCode.
- Por cada propuesta: busca en la biblioteca, decide crear, actualizar o descartar, y
  escribe con las herramientas que tenga permitidas.
- Su entrada son propuestas ya resumidas: sesión pequeña y barata.
- La aprobación se expresa con permisos, pero **en su sesión oculta nadie contestaría un
  `ask`**: las herramientas de escritura en `allow` entran solas, y las que el usuario
  tenga en `ask` apex las trata como `deny` dentro de esa sesión; la propuesta queda en la
  cola de `/learn pending`, donde la persona la aprueba o rechaza (con formulario de
  OpenCode: `docs/design/UI.md`). Decisión de Antonio, 2026-12-08.

### Skills aprendidas

- El bibliotecario las escribe en `<stateDirectory>/learn/skills/<id>/SKILL.md` (prefijo
  `learned-`). Es lo único que escribe en disco de apex, y el guard de apex le limita la
  escritura a ese directorio.
- apex las carga con `ctx.skill.transform` y las recarga con `ctx.skill.reload()` sin
  reiniciar.
- Choque de id con una skill que no es aprendida: se convierte en `skill.suggest`.

### Registro y vuelta atrás

- `ctx.tool.hook("execute.after")` sobre la sesión del bibliotecario: cada escritura queda en
  `<stateDirectory>/learn/ledger.jsonl` (herramienta, entrada resumida, resultado,
  propuesta de origen, hash antes/después si es un fichero).
- Skills: copia antes de cada escritura y `/learn rollback <id|last>`.
- Backends externos: no siempre se puede borrar; la vuelta atrás es una `correction`.

### Escáner y entradas no fiables

- Antes de llegar al bibliotecario: `curl … | sh` y similares, envío de datos a hosts
  externos, marcadores `[SECRET:…]` y patrones de secretos del redact,
  Unicode invisible, tamaño máximo.
- Lo marcado por el escáner y lo que viene de sesiones con entrada no fiable (despertadas
  por eventos de apex: Beeper, webhooks, correo; o con mucho contenido web) queda siempre
  pendiente de la persona.

### Pasada nocturna

En una sesión aparte (contexto limpio, sin caché que cuidar), programada:

- fusiona notas y skills duplicadas;
- cuenta usos de las skills aprendidas (`ctx.tool.hook("execute.after")` sobre la herramienta `skill`):
  sin uso 14 días → `stale`; 30 días → archivada (sale de la carga, sigue en disco).
  Nunca borra; las fijadas (`pin`) se saltan.

## apexlearn: memoria administrada por el agente (Antonio, 2026-12-09)

Objetivo: memoria eficaz y barata que el propio agente administra y que aprende cómo es la persona
(cómo trabaja, habla, qué persigue, qué le gusta y qué no). No todos los modelos obedecen «anota
esto», así que apex lo **induce** y lo **fuerza**.

**Dos modelos de memoria.** Una bitácora cronológica (estilo Hindsight: secuencia de hechos) es
pobre para relaciones; un grafo de entidades (estilo Honcho) las modela bien. Por eso la wiki de
apex (`advisor.learn.wiki.dir`, por defecto `<state>/opencode/apex/wiki`) tiene las dos:
`entities/<Nombre>.md` (secciones facts / prefers / avoid / links, relaciones `[[Entidad]]`, tope de
25 líneas) y `log/YYYY-MM.md` (lecciones fechadas con evidencia, solo se añade). Otros backends
(Hindsight por MCP, etc.) siguen valiendo: apex no los sustituye.

| Pieza | Qué hace |
|---|---|
| `apex_memory_save` / `apex_memory_search` | El agente de trabajo guarda y busca en la wiki sin permisos de ficheros, con cualquier modelo. Todo pasa por redact. |
| `apex_memory_order` | Órdenes permanentes («cuando encuentres algo de X, grábatelo»), por sesión, proyecto o globales, en `orders.json`. |
| Detección (`core/memory-track.ts`) | Por árbol: turnos y llamadas desde la última escritura en memoria (`memoryTools` por nombre; `memoryPaths` y la wiki por ruta con write/edit/patch). Sin LLM. |
| Inducción (codazo) | Al pasar `nudge.maxTurns` o `nudge.maxToolCalls`: copia en español para la persona (salvo `nudge.hidden`) y `[apex·memory] N turns, M tools since last memory write…` + órdenes activas al agente con `resume: true`: lo atiende en su turno, en silencio. Ese turno no abre otro codazo (marca `wakePending` por raíz, se consume al cierre del turno, con éxito o con fallo). Al terminar, la sesión queda no leída por sí sola. |
| Forzado antes de dormir | idle-compact: turno forzado de volcado antes de compactar (`beforeCompact`, espera ≤ 3 min). Compactación nativa o manual: el resumen añade «Pending memory» y después se despierta al agente para guardarla (`afterCompact`, `resume: true`, mismo guard que el codazo). |
| Aprobado → wiki | Lo nuevo que propone el advisor sigue pasando por el formulario. Lo aprobado lo escribe apex en la wiki por código (copia previa, `/learn-rollback wiki`). `wiki.apply: false` vuelve a entregarlo a la sesión de origen. |
| Bibliotecario | Solo lee la wiki y decide. No escribe salvo en la consolidación. |
| Consolidación | Cada `consolidate.everyHours`, y solo si la wiki cambió: duplicados y páginas largas al bibliotecario, que reescribe con `apex_librarian_rewrite` (solo durante el pase, con copia, reversible) y mantiene `entities/User.md` como perfil. `/learn-consolidate` lo fuerza. |

**Entrega de las notas de memoria (`advisor.learn.deliver`).** Con `"session"` (por defecto) las
notas del codazo y los volcados antes y después de compactar despiertan a la raíz. Con `"fork"` van
a una copia desechable de la raíz (`core/memory-fork.ts`): `POST /api/session/{id}/fork` → `PATCH`
(archivada, `metadata.apexMemoryFork` = raíz) → nota con `resume: true` → espera `succeeded|failed`
de la copia, como mucho 3 min → `DELETE`, también si falla. La raíz no recibe turno. Las escrituras
de memoria de la copia reinician los contadores de la raíz; su resto de trabajo no se vigila (ni
aprendizaje, ni codazo, ni pistas, ni plan). Permiso dentro de la copia: memoria (`learn.memoryTools`),
lectura (`read`, `glob`, `grep`, `list`) y el sandbox `execute`; lo demás se deniega sin `ask`. La
copia no cambia de agente, modelo ni herramientas (prefijo de caché). idle-compact espera la copia
antes de compactar y no despierta la raíz. Pendiente de prueba en vivo.

**Idioma y notas en la sombra (Antonio, 2026-12-09).** Lo que lee el modelo (descripciones de
herramientas, prompts de los agentes de apex, avisos, resultados) va en inglés escueto: cuesta
menos tokens. Lo que solo lee la persona sigue en español. Un texto que ven los dos se separa en
dos: copia en español para la persona (`sayHidden`) y versión inglesa para el modelo. Los avisos
automáticos de apex al modelo son **notas en la sombra** (`core/shadow.ts`): el modelo puede razonar,
usar herramientas o seguir con su tarea, pero no las contesta ni las menciona. OpenCode 2.4 no deja
a un plugin ocultar ni borrar la respuesta del modelo, así que se evita que la genere: regla en el
system de Build y Plan, sufijo corto en cada nota, y solo abren turno las que lo necesitan (el
volcado previo a idle-compact, las aprobaciones de formularios, el codazo de memoria y el volcado
tras compactar, Antonio 2026-12-09); las pistas y el aviso de paralelo esperan al siguiente turno.
Las notas que despiertan al agente son las de memoria; la copia para la persona va antes, con
`sayHidden`. Si la sesión está ociosa al despertarla, la nota lleva `WAKE_SUFFIX` (termina sin texto y
no repite la respuesta anterior: en vivo, 2026-12-09, el agente la repitió con el sufijo general); en
marcha o sin datos, lleva el sufijo general (`noteForWake`, `core/shadow.ts`). POST /view es monótono (`viewed = max(viewed, idle)`): una sesión ya vista no se puede
volver a marcar no leída desde fuera; solo un turno nuevo que termine la deja no leída.

Una nota **nunca corta el trabajo ni la respuesta final**: el modelo la atiende en silencio y sigue
donde estaba. Otro input del mismo turno se atiende; trabajo pendiente se termina y luego viene la
respuesta final de siempre; si la última respuesta ya cerró la tarea, termina el turno sin texto.
Un aviso de plan con pasos sin terminar despierta al modelo, que los continúa o los marca con
`apex_plan_update`; si para a propósito, lo dice en una línea. El volcado tras compactar manda
retomar la tarea después de guardar. Sufijo vigente: `SHADOW_SUFFIX` (2026-12-09); el de la versión
anterior («…end turn with no text…») lo sustituye `shadow()` sin duplicarlo.

Live-only: el texto del resumen nativo, el despertar tras compactar y las claves reales de las
herramientas de ficheros se comprueban en vivo, no en tests.

## Biblioteca y permisos

- La biblioteca es lo que el agente tenga permitido: no hay código de ningún backend en
  apex.
- Advisor: solo herramientas de lectura de la biblioteca, más las suyas.
- Bibliotecario: lectura y escritura de la biblioteca, más escritura en el directorio de
  skills aprendidas.
- Comprobado en la fase 0 (2026-12-08): **OpenCode ya compone** las reglas — primero las
  del transform del plugin (la base fija de `ensureAdvisorAgent`), después las de
  `agents.<id>.permissions` del usuario, y la última coincidencia gana. Así que
  `ensureAdvisorAgent` se queda como está y las reglas del usuario abren la biblioteca
  sin cambio de código. Dos matices: `ctx.agent.transform` **no ve** los agentes ni las
  reglas definidos en el config del usuario (no se puede «leerlas y recolocarlas»), y el
  usuario puede romper el advisor con `apex_advisor_decide: deny` (documentarlo; apex
  avisa si detecta timeouts sistemáticos).
- Cambio necesario en el **guard**: sus defaults dan a `apex-advisor` `deny *` salvo
  `execute` y `apex_advisor_decide` (`guard.ts`), así que con el guard en `enforce` la
  biblioteca quedaría denegada aunque `ensureAdvisorAgent` la permita. Hay que sumar a los
  defaults las herramientas de lectura permitidas al advisor y añadir las reglas de
  `apex-librarian` (escritura solo en la biblioteca y en `<stateDirectory>/learn/skills/`).
  Las escrituras en disco fuera del proyecto emiten además `external_directory` con el
  directorio como recurso (`<dir>/*`, comprobado en la fase 0): la base del bibliotecario
  lo permite solo para esas rutas.
- En las sesiones del advisor y del bibliotecario ningún `ask` tiene quien lo conteste:
  la base fija convierte `ask` en `deny` (la del bibliotecario deja la propuesta en
  `/learn pending`, ver arriba).
- Las sesiones advisor viven en el directorio temporal: las notas del proyecto se le dan
  con rutas absolutas.

Forma en la configuración de opencode (V2, **comprobada en el banco de fase 0 el
2026-12-08**: la clave es `agents` y `permissions` es un array de reglas; el mapa
`agent.<id>.permission` es sintaxis V1 y no crea el agente):

```jsonc
{
  "agents": {
    "apex-advisor": {
      "permissions": [
        { "action": "localmem_search", "resource": "*", "effect": "allow" },
        { "action": "hindsight_search_pages", "resource": "*", "effect": "allow" },
        { "action": "read", "resource": "*", "effect": "allow" }
      ]
    },
    "apex-librarian": {
      "permissions": [
        { "action": "localmem_*", "resource": "*", "effect": "allow" },
        { "action": "hindsight_ingest_document", "resource": "*", "effect": "ask" },
        { "action": "read", "resource": "*", "effect": "allow" }
      ]
    }
  }
}
```

## Configuración prevista (apex)

```jsonc
{
  "advisor": {
    "enabled": true,
    "model": "tier:fast",               // nivel, "proveedor/modelo#variante" o lista de candidatos
    "decisive": true,                   // nuevo defecto en 2.0.0 (hoy false): el advisor resuelve
    "roles": { "permissions": true, "hints": true, "ask": true, "learn": true },
    "feed": { "maxChars": 12000, "maxPermissionChars": 3000 },
    "context": { "maxTokens": 60000, "carryOverTokens": 4000 },
    "hints": { "minIntervalMinutes": 15, "maxPerSession": 5 },
    "ask": { "timeoutMs": 60000 },
    "learn": { "afterIdleMinutes": 10, "minUserTurns": 6, "minToolCalls": 12 },
    "librarian": { "model": "tier:fast", "nightly": "0 4 * * *" },
    "related": {
      "enabled": true,
      "conflictWindowMinutes": 30,
      "similarity": 0.8,                // solo si hay embeddings
      "maxResults": 3,
      "groups": [["solverius", "opencode-apex"]],   // proyectos que comparten resumen
      "extractors": [
        { "tool": "bf-easypanel*", "keys": ["projectName", "serviceName"], "mutates": ["*mutation*", "*destructive*"] }
      ]
    }
  }
}
```

- `tier:fast` exige sacar la resolución de niveles y el mantenimiento de modelos de
  `swarm.ts` a `core/model-tiers.ts`; ver «Fallos de modelo».

## Fallos de modelo

### Situación actual (revisada en el código el 2026-12-08)

- El único mantenimiento de modelos es el del swarm, que es opcional (`modules.swarm`;
  en la configuración de ejemplo del paquete, `opencode-apex.jsonc`, viene apagado).
- Con el swarm encendido, el advisor queda casi fuera:
  - el swarm escucha `session.execution.failed` de todas las sesiones sin mirar el
    agente, así que un fallo de cuota o saldo (`QUOTA_ERROR_TYPES`, o un 402) en una
    sesión advisor **sí** bloquea ese proveedor; pero el bloqueo solo cambia los modelos
    de los roles del swarm, y el advisor sigue con su modelo fijo (`advisor.model`);
  - efecto lateral: un fallo del advisor puede hacer que los roles del swarm cambien de
    modelo;
  - la reanudación tras un fallo de cuota (`resumeRoot`) solo se aplica a las sesiones
    raíz de `build` y `plan`;
  - otros fallos (5xx, modelo que ya no existe, respuesta sin llamar a la herramienta) no
    los detecta nadie;
  - la revisión del catálogo (`model.updated`) solo mira los candidatos de los niveles del
    swarm: si el modelo del advisor desaparece del catálogo, nadie lo nota;
  - sin comprobar (fase 0, probablemente sin problema porque el bus es global): si el
    `ctx.session.get` del swarm llega a leer las sesiones advisor del directorio
    temporal; si falla, el error solo se registra.
- Cuando el modelo del advisor falla, apex espera los 10 s del plazo, deja el permiso como
  estaba (llega a la persona como pregunta) y lo apunta en la auditoría como «sin decisión
  del advisor (timeout/error)». No recuerda el fallo: con el proveedor caído, cada permiso
  vuelve a esperar 10 s.

### Diseño (fase 1)

1. **Niveles y mantenimiento fuera del swarm** (`core/model-tiers.ts`): resolución de
   `tier:<nivel>`, catálogo (`model.updated`), bloqueos por cuota con enfriamiento y el
   fichero de estado común (hoy `apex-swarm.json`), usados por el swarm, el advisor y el
   bibliotecario. `advisor.model` y `librarian.model` admiten un nivel o una lista de
   candidatos en orden. Un proveedor sin cuota queda fuera para todos: el bloqueo que hoy
   es un efecto lateral pasa a ser intencionado.
2. **El advisor vigila sus propias sesiones** (las reconoce con `isAdvisorSession`, y el
   bibliotecario las suyas), sin filtrar por directorio porque viven en el temporal:
   - fallo de cuota o saldo → bloqueo del proveedor en el estado común y cambio de las
     sesiones advisor al siguiente candidato con `ctx.session.switchModel`, como hace el
     swarm con sus roles;
   - modelo fuera del catálogo → siguiente candidato en la próxima activación. Ojo
     (fase 0): pedir un modelo inexistente **no da error**, OpenCode usa otro en
     silencio; se detecta comparando el modelo pedido con el usado (`message.model`) o
     vigilando `model.updated`, nunca esperando un fallo;
   - otros fallos (5xx, red, respuesta inválida) → se cuentan como fallos seguidos.
3. **Cortacircuitos**: tras `failover.breakerAfterFailures` fallos o plazos agotados
   seguidos, el advisor se salta durante `failover.breakerMinutes`:
   - permisos: llegan a la persona al momento, sin la espera de 10 s;
   - consulta: `apex_advisor_ask` responde al instante «advisor no disponible» en vez de
     agotar su plazo;
   - pistas y aprendizaje: se aplazan; la cola del árbol se conserva;
   - un solo aviso en la sesión raíz por cada corte («el advisor no responde: modelo X,
     error Y; los permisos te llegan directamente durante N min»), como mensaje sintético
     sin reanudar la sesión;
   - al vencer, la siguiente activación hace de prueba: si sale bien, se cierra el corte.
4. **Turno sin respuesta = fallo del protocolo**: si el turno del advisor acaba bien
   (`session.execution.succeeded`) sin haber llamado a su herramienta (hoy
   `takeAdvisorAnswered` ya lo distingue y solo deja la sesión sin leer), cuenta como fallo
   del modelo para el cortacircuitos. Varios seguidos con el mismo modelo → siguiente
   candidato.
5. **Visibilidad**: `/advisor-stats` muestra el modelo en uso por papel, los fallos por
   tipo, los bloqueos activos y si el cortacircuitos está abierto.

Ante un error de cuota, pistas y aprendizaje se aplazan hasta que acabe el enfriamiento en
vez de pasar a un modelo caro: no son urgentes. Los permisos pasan al siguiente candidato,
y si no hay, a la persona.

```jsonc
"advisor": {
  "model": ["tier:fast", "opencode/big-pickle"],   // candidatos en orden
  "failover": { "breakerAfterFailures": 3, "breakerMinutes": 10 }
}
```

## Valores por defecto

Antonio quiere que `modules.swarm` venga activado por defecto (decisión del 2026-12-08).

`advisor.decisive` pasa a **`true`** (entregado en 1.6.0; antes `false` en `core/config.ts`
y `advisor.ts`; decisión del 2026-12-08, en la revisión de este diseño): el advisor resuelve
los `ask` en vez de solo anotar la decisión. Sin esto, el paso 3 del tour y la cifra
«permisos resueltos sin preguntar» no tendrían nada que enseñar. La nota de actualización
de 1.6.0 en CHANGELOG dice cómo volver atrás (`"advisor": { "decisive": false }`).

Dónde está hoy el `false`:

- `index.ts`: `validatedConfig.modules?.swarm ?? false`;
- el comentario de `modules.swarm` en `core/config.ts` («Desactivado por defecto»);
- la tabla de módulos y el ejemplo de `modules` del `README.md`;
- `opencode-apex.jsonc` (`"swarm": false`) y `docs/SWARM.md`.

Qué cambia para quien actualice sin tener `modules.swarm` en su configuración:

- `build` pasa a orquestar y delega en seis subagentes (explore, researcher, fixer, oracle,
  git-ops, observer), con sus prompts y un modelo por nivel.
- `swarm.autoAllow` (por defecto `true`) sube de `ask` a `allow` llamadas inofensivas por
  rol: comandos de inspección, la web para researcher y oracle, ediciones dentro del
  proyecto para fixer, delegación para build. Menos preguntas, pero cambia lo que se
  pregunta sin que la persona lo haya pedido.
- Modelos: los candidatos de cada nivel salen de `DEFAULT_TIERS` (`opencode-go/…` y luego
  los gratuitos). Si ninguno está en el catálogo de la persona, el rol se queda con el
  modelo de la sesión: no rompe, pero no aporta.
- Más sesiones (los subagentes) y, por tanto, otro reparto del consumo.

Encaja con este diseño: con el swarm encendido, el mantenimiento de modelos ya está
activo; y `core/model-tiers.ts` (fase 1) hace que advisor y bibliotecario lo usen aunque
alguien apague el swarm.

Para publicarlo:

- CHANGELOG en «Changed», con cómo volver atrás (`"modules": { "swarm": false }`).
- Aviso al actualizar, una sola vez, en la primera sesión raíz: lo cubre el tour de
  bienvenida (`docs/design/TOUR.md`, paso «Qué ha cambiado»).
- `swarm.autoAllow` se queda en `true` (decisión del 2026-12-08): el aviso y el tour lo
  explican, con cómo ponerlo en `false`.
- Versión **2.0.0**, junto con el resto de este diseño y el tour.

## Fases

0. **Comprobaciones y medida, sin tocar producción**: la fase 0 es **común a los cuatro
   documentos** y está consolidada en `docs/design/ROADMAP.md`, con las dependencias
   entre fases.
1. **Base**: registro de la máquina con el ID de la raíz como clave; recolector, filtro,
   cola y cursor por árbol; manejo de `session.moved`; actividad adjunta a los permisos;
   permisos del agente configurables; `core/model-tiers.ts` y fallos de modelo
   (candidatos, bloqueos, cortacircuitos, turno sin respuesta); `modules.swarm` y
   `advisor.decisive` activados por defecto; techo de contexto (compactación nativa);
   `/advisor-stats`. Tests con dependencias inyectadas, como `test/idle-compact.test.ts`.
2. **Pistas, consulta y sesiones relacionadas**: activación por tarea nueva y señales,
   `apex_advisor_hint`, `apex_advisor_ask`/`answer`, límites anti-ruido; fichas con huella
   y resumen (`apex_advisor_card`, `apex_session_card`), choques en paralelo
   (`ask` desde `considerRelated`, advisor.ts), bifurcaciones (hook `fork`), temas paralelos y
   antecedentes.
3. **Aprendizaje**: activación por inactividad, `apex_advisor_propose`, escáner,
   bibliotecario, skills aprendidas, registro y rollback.
4. **Pasada nocturna** y `/learn promote` (subir una skill aprendida al config server).

## Riesgos

- **Latencia de permisos**: la actividad adjunta alarga el turno. Mitigación: tope propio
  y como mucho una búsqueda en la biblioteca por decisión.
- **Ruido de las pistas**: mitigación con fuente obligatoria, límites y medición de
  cuántas se usan.
- **Coste con muchos árboles a la vez**: cada advisor solo trabaja cuando se activa; los
  topes de `feed` y `context` acotan cada activación.
- **Inyección de instrucciones** desde el contenido de las sesiones: actividad marcada
  como datos, escáner y aprobación obligatoria para entradas no fiables.
- **Caché por el gateway `acp`**: sin comprobar; puede invalidar el modelo de coste.
- **Fuga entre clientes** por las sesiones relacionadas: mitigación con `related.groups`
  (fuera del grupo, solo título, proyecto y fecha).
- **Falsos choques** o choques que no se ven (recursos que solo aparecen dentro de un
  comando de shell): la detección cubre lo que los extractores saben leer, no más.

## Preguntas abiertas

- Si hay varios servidores de OpenCode en la misma máquina, ¿un bibliotecario por
  servidor basta o hace falta uno por máquina?
- Perfil por persona: si basta con notas `preference` en la biblioteca que el advisor usa
  al dar pistas, o si se inyecta un perfil corto al empezar cada sesión.
- Umbrales por defecto (señales, intervalo de pistas, techo de contexto, ventana de
  choque), a fijar con los datos de la fase 0.
- Sesiones de otras máquinas: si las fichas se publican en una biblioteca compartida, y
  cuáles (solo choques sobre recursos de producción, o también resúmenes).

## Historia

- **2026-12-08 (primera versión)**: módulo `learn` con agente `apex-learner` que revisaba
  la sesión al quedar inactiva, almacén propio de skills y lecciones y preferencias en
  Hindsight (banco de perfiles aparte, al estilo de Honcho). La fase 0 era sanear
  Hindsight; se hizo el mismo día (1.3.1, Haiku vía gateway `acp`, sin consolidaciones ni
  páginas fallando) y ya no es requisito de este diseño.
- **2026-12-08 (esta versión)**: Antonio descarta atar el aprendizaje a Hindsight; la
  biblioteca pasa a ser cualquier herramienta permitida al agente. Se toma el advisor como
  base, con un advisor por árbol y un único escritor, y el coste se controla con
  activación por eventos, filtro de entrada y techo de contexto.
- **2026-12-08 (ampliación)**: registro de sesiones de la máquina con ficha por árbol,
  detección de choques, temas paralelos y antecedentes, y la regla de ligar todo al ID de
  la sesión raíz para que mover una sesión de proyecto no rompa nada.
- **2026-12-08 (fallos de modelo)**: se comprueba que el mantenimiento de modelos del
  swarm no cubre al advisor; se añaden candidatos, bloqueos compartidos, cortacircuitos y
  detección de turnos sin respuesta a la fase 1.
- **2026-12-08 (valores por defecto)**: Antonio decide activar `modules.swarm` por
  defecto, con `swarm.autoAllow` en `true`, y publicar como 2.0.0 todo este diseño junto
  con el tour de bienvenida.
- **2026-12-08 (plan)**: se añade la lista de tareas adjunta al plan, en un documento
  aparte (`docs/design/PLAN.md`).
- **2026-12-08 (revisión)**: pasada de revisión contra el código y los tipos de
  OpenCode 2.4.3. Decisiones de Antonio: `advisor.decisive` a `true` por defecto y
  aprobación del bibliotecario por `/learn pending`. Correcciones: recolector con un solo
  dueño por proceso (el bus es global y hay una instancia por location), prioridad de los
  permisos sobre el trabajo de fondo en la sesión advisor, freno de choques como
  `ask` en `considerRelated` (advisor.ts), no como herramienta `apex_conflict` (implementado en 1.6.0), los choques nunca los re-decide el advisor,
  techo de contexto con la compactación nativa (persiste), reglas del guard para la
  biblioteca y el bibliotecario, bifurcaciones a la fase 2 (hook `fork`), sesión del tour
  excluida de la vigilancia, y fase 0 común en `docs/design/ROADMAP.md`.
