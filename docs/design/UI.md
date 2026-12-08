# Diseño: cómo muestra apex la información (texto, formularios, RPC e interfaz)

Estado: **diseño, sin código** (2026-12-08). Nada de esto está implementado. Lo usan
`docs/design/LEARN.md` (advisor ampliado), `docs/design/PLAN.md` (plan y lista de tareas)
y `docs/design/TOUR.md` (tour de bienvenida).

## Objetivo

Que el plan, los avisos del advisor, las sesiones relacionadas, las propuestas de
aprendizaje y el tour se vean **en todos los sitios donde se usa OpenCode**: TUI, app de
escritorio, web, y sesiones de un servidor remoto (como opencode2 desde la app de
escritorio de otra máquina).

## Decisiones (Antonio, 2026-12-08)

| Tema | Decisión |
|---|---|
| Base | Lo importante va siempre como texto en la sesión: se ve en todas partes. |
| Decisiones con información | Formularios de OpenCode (`session.form.*`), que dibuja el propio OpenCode, no el plugin. |
| Fuente de datos | Una sola: métodos RPC de apex, con eventos para los cambios. |
| Estado en vivo | Partes gráficas opcionales: `./tui` (también con servidores remotos) y `./gui-experimental` (app de escritorio, solo su servidor local). |
| Servidores remotos y web | Esperar o contribuir a los issues de OpenCode; sin atajos inseguros ni panel web propio por ahora. |

## Qué ofrece OpenCode (comprobado el 2026-12-08)

En los tipos de `@opencode/plugin` y `@opencode/client` 2.4.3 y en la documentación
(opencode.ai/docs/build/plugins/gui).

### Texto en la sesión

- `ctx.session.synthetic` añade un mensaje a la sesión (ya lo usan `swarm.ts` y
  `events.ts`); con `resume: false` no despierta al agente.
- Las respuestas de los comandos de apex van por steer con `resume: false` (convención
  desde `/cred`).
- Se ve en todos los clientes, porque es contenido de la sesión.

### Formularios

- API del servidor: `session.form.create`, `get`, `reply`, `cancel` y `list`; eventos
  `form.created`, `form.replied` y `form.cancelled` (`@opencode/schema/form`).
- Un formulario pertenece a una sesión: `title`, `metadata` y `fields` (al menos uno).
- Tipos de campo:
  - `string`: con `options` para elegir (y `custom` para escribir otra), `format` (email,
    uri, date, date-time), `placeholder`, `default`, longitud y patrón;
  - `number` e `integer`: con mínimo, máximo y valor por defecto;
  - `boolean`;
  - `multiselect`: opciones con `label` y `description`, mínimo y máximo de elegidas;
  - `external`: un enlace a una URL.
- Todos llevan `title` y `description`, y pueden ser `required`, `hidden` o mostrarse solo
  según otra respuesta (`when`).
- **No hay cuerpo de texto libre**: la información va en el título y en las descripciones.
- apex puede crearlos con una llamada HTTP a su propio servidor, como ya hace el advisor
  (`serverCall` en `advisor.ts`). No necesita MCP.
- La elicitation de MCP (lo que usa credential-use) muy probablemente se dibuja con este
  mismo mecanismo; por MCP hace falta una llamada en curso (normalmente una herramienta).
- Al ser parte del núcleo, deberían verse en la TUI, la app, la web y con servidores
  remotos (fase 0).

### Parte gráfica de la app de escritorio (`./gui-experimental`)

- Exportación `./gui-experimental` del mismo paquete npm, escrita con Solid y construida
  con `gui()` de `@opencode/plugin/gui/vite`. API experimental (PR #55246, octubre de
  2026).
- Puede añadir:

| Elemento | Qué es |
|---|---|
| `ComposerPill` | Pastilla encima del cuadro de texto, junto a las de OpenCode; abre un menú de filas con icono, tono (success, warning, danger) y detalle, o un popover propio. No sale en sesiones de subagentes. |
| `Panel` | Pestañas en la región lateral de la sesión (también vista para pantalla estrecha). |
| `Slot` | `session.header`, `session.location.menu`, `session.panel.end`, `window.bottom`. |
| `SettingsPage` | Página propia en los ajustes de la app. |
| `Command` | Comando de la paleta, con atajo y comando con barra. |
| `TitlebarItem`, `MenuItem`, `CodeBlock`, `CodeBlockAction`, `Theme`, `Style` | Resto de registros. |

- Habla con su parte de servidor con `ctx.client.rpc(Def)`; el servidor puede emitir
  eventos RPC (`ctx.rpc` → `events.emit`) para avisar de cambios.
- **Límite**: solo la app de escritorio y solo desde su propio servidor local. La
  documentación lo dice: «the web app and remote SSH, WSL and HTTP servers load no
  third-party GUIs yet». La web solo ejecuta los plugins integrados.
- Abiertos en OpenCode: #60976 (cargar GUIs en la web), PR #61950, PR #62608 (borrador),
  #62561, #63990 (GUIs por sesión para cualquier servidor conectado; #64788 duplicado),
  #58421, #43132.

### Parte de TUI (`./tui`)

- Ranuras (`home.footer`, `prompt.footer.status`, `sidebar.content`, `sidebar.footer`…),
  avisos emergentes (toasts), diálogos (alerta, confirmación, texto, selección), rutas
  propias y acceso a los eventos y formularios de la sesión.
- La TUI carga las partes TUI desde su propia instalación (`cli.json`) y pregunta al
  servidor qué plugins están activos: **funciona también contra un servidor remoto**.

## Capas

1. **Texto en la sesión**: informar. Funciona en todas partes.
2. **Formularios**: decisiones que traen información. Deberían funcionar en todas partes.
3. **RPC**: única fuente de datos para cualquier interfaz.
4. **Estado en vivo**: parte TUI y parte de la app de escritorio, opcionales.

| Información | 1. Texto | 2. Formulario | 4. Estado en vivo |
|---|---|---|---|
| Plan (`PLAN.md`) | `/apex-plan`; una línea al cambiar de paso; nota al cerrar con pasos pendientes | Aprobar el plan: pasos como `multiselect` (especialista y ficheros en la descripción); desmarcar los que no se quieran | Pastilla «Plan 2/5 · Migrar esquema» con los pasos en el menú; `sidebar.content` en la TUI |
| Choque en paralelo (`LEARN.md`) | El aviso con la sesión, el recurso y la hora | «La sesión X cambió solverius/pgsql hace 2 min»: continuar, esperar o ver su ficha | Marca en `session.header` |
| Pistas y antecedentes | Mensaje sintético | — | Pestaña «apex» del panel lateral |
| Cortacircuitos del advisor | Un aviso por corte | Probar otra vez, pasar al siguiente modelo o seguir preguntándome | Pastilla en tono `warning` |
| Propuestas de aprendizaje | `/learn pending` | Cada propuesta con su cita en la descripción: aprobar o rechazar | Pestaña del panel |
| Tour (`TOUR.md`) | El recorrido | Paso «Tu configuración»: un `boolean` por módulo con su explicación; consentimiento para el webhook | `SettingsPage` con los módulos |
| Cifras | `/advisor stats`, `apex_stats` | — | Pestaña del panel |

## Formularios: reglas

- Solo para decidir algo. **Nunca como panel de estado**: un formulario queda pendiente
  hasta que se contesta. Fase 0 (2026-12-08): un formulario pendiente **no bloquea al
  agente** (un prompt a la misma sesión corre y termina); si ocupa el cuadro de texto en
  la interfaz sigue pendiente de ver (`ROADMAP.md` #20).
- Uno a la vez por sesión; si hay otro pendiente de apex, se espera o se agrupa.
- Cada formulario tiene su equivalente en texto: si no se contesta o se cancela, nada se
  bloquea y lo pendiente sigue disponible por comando.
- La respuesta llega por `form.replied`, pero los eventos `form.*` son **efímeros**
  (`ephemeral(...)` en `@opencode/schema/form`): si apex se reinicia o se descarga con un
  formulario pendiente, el evento se pierde. Por eso apex guarda el `formID` y a qué
  decisión pertenece en el registro de la máquina y, al arrancar, concilia con
  `session.form.list`/`get` (`Form.Detail.state`): aplica las respondidas y reengancha
  las pendientes. apex la aplica y lo deja escrito en la sesión.
- `session.form.*` no está en el `ctx.session` del plugin: apex los crea y consulta por
  HTTP a su propio servidor (`serverCall`, como ya hace el advisor).
- Textos cortos: el título dice qué se decide; las descripciones, lo necesario para
  decidir.
- Nada secreto en títulos ni descripciones (pasan por el motor de redact).

## RPC

- Métodos de solo lectura, por ejemplo `plan.get`, `stats`, `related.list`,
  `advisor.status`, `learn.pending`, y las acciones que ya tengan su formulario o comando
  (`learn.approve`…).
- Eventos con `events.emit` cuando cambia algo (`plan.updated`, `advisor.breaker`,
  `related.conflict`), para que las partes gráficas no tengan que preguntar cada poco.
- Los mismos métodos sirven a scripts externos (el RPC de apex ya existe:
  `POST <server>/api/rpc/apex/<método>`).

## Partes gráficas

- `./tui` primero: llega también a sesiones de servidores remotos.
- `./gui-experimental` después, para la app de escritorio con su servidor local.
- Cada parte en su propio bundle y con la versión de la API fijada: un cambio de la API
  experimental solo rompe esa parte, no el plugin.
- Sin datos propios: todo sale del RPC.

## Servidores remotos y web

- La parte gráfica no se carga hoy para sesiones de un servidor remoto ni en la web.
  Mientras tanto cubren las capas 1 y 2.
- Seguir #63990 y #60976, o contribuir: el autor de #63990 se ofreció a implementarlo y
  apex sería un buen caso de prueba.
- **Descartado**: llamar al apex remoto desde la parte gráfica local con
  `ctx.servers.get(id)`, que da a cualquier plugin la contraseña y el cliente de todos los
  servidores. El propio #63990 lo señala como problema de seguridad.
- **Descartado por ahora**: un panel web propio servido por el daemon de apex (habría que
  resolver la autenticación y exponerlo).

## Fases

0. **Comprobaciones**: consolidadas con las de los otros documentos en
   `docs/design/ROADMAP.md` (fase 0 común).
1. **Texto y RPC**: mensajes, comandos (`/apex-plan`, `/learn pending`, `/advisor
   stats`) y métodos RPC con eventos.
2. **Formularios**: aprobar plan, choque en paralelo, cortacircuitos, propuestas de
   aprendizaje y configuración del tour.
3. **Parte TUI**: plan en `sidebar.content`, estado en `prompt.footer.status`, toasts.
4. **Parte de la app de escritorio**: pastilla del plan, pestaña «apex», marca en
   `session.header`, página de ajustes.

## Preguntas abiertas

- Si la parte gráfica de la app de escritorio espera a #63990 (para que llegue también a
  servidores remotos) o se hace ya solo para el servidor local.
- Si los formularios de apex se crean por la API del servidor o por elicitation del MCP
  `apex` cuando hay una herramienta en curso.

## Fuentes

- Tipos de `@opencode/plugin` 2.4.3 (`dist/gui`, `dist/tui`, `dist/effect/rpc.d.ts`),
  `@opencode/client` (`session.form.*`) y `@opencode/schema/form`.
- https://opencode.ai/docs/build/plugins/gui
- OpenCode: PR #55246, issues #60976, #62561, #63990, #58421, #43132, PR #61950, #62608.

## Historia

- **2026-12-08**: primera versión. Antonio pregunta qué hay para la app de escritorio y la
  web, además de la TUI, y propone usar formularios de elicitation para presentar
  información.
- **2026-12-08 (revisión)**: los eventos `form.*` son efímeros, así que apex persiste el
  `formID` y concilia al arrancar con `session.form.list`/`get`; se anota que
  `session.form.*` solo es accesible por HTTP desde el plugin; fase 0 común en
  `docs/design/ROADMAP.md`.
