# opencode-apex

[English](README.md)

**apex es un plugin para OpenCode V2 que añade funciones útiles que OpenCode no tiene, o que no activa por defecto. Instálalo y funciona: no hace falta configurar nada.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/settings-overview-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/settings-overview-light.png" alt="La página de ajustes de apex en OpenCode Desktop: un resumen con un interruptor por módulo y grupos de ajustes debajo." width="720">
</picture>

> Las páginas de `docs/` están en inglés.

## Qué obtienes

**Seguridad**
- **Los secretos no llegan al modelo.** Las claves de API, los tokens y las claves privadas se sustituyen por marcadores antes de que el modelo los vea, y se restauran solo para la herramienta que los necesita. Las contraseñas pueden vivir en un archivo cifrado. [Redacción](docs/REDACT.md), [credenciales](docs/CRED.md).
- **Menos avisos de permisos, cada decisión con su motivo.** Un modelo pequeño decide las peticiones rutinarias, apex recuerda permisos acotados y puedes escribir reglas por agente, herramienta y ruta. [Asesor](docs/ADVISOR.md), [permisos recordados](docs/GRANTS.md), [guard](docs/GUARD.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/approval-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/approval-light.png" alt="Un diálogo de aprobación de credenciales con los botones Cancel, Allow once, Allow for this session y Deny." width="420">
</picture>


**Hacer el trabajo**
- **Un equipo en lugar de un solo agente.** `build` planifica y delega; los subagentes buscan, investigan, arreglan, revisan y se ocupan de git, cada uno con un modelo adecuado. [Swarm](docs/SWARM.md).
- **Ves lo que pasa.** Con las ventanas activadas (mira Primeros pasos), una barra de plan muestra los pasos de la tarea y un panel muestra la salida de un comando de shell mientras corre. Las sesiones atascadas se pueden detectar y reactivar. [Plan](docs/CONFIG.md#plan), [salida en vivo](docs/LIVE-OUTPUT.md), [workbench](docs/WORKBENCH.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/plan-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/plan-light.png" alt="El panel del plan: un plan de seis pasos con pasos terminados, en curso, en espera y pendientes." width="360">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/live-output-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/live-output-light.png" alt="El panel de salida en vivo siguiendo un comando npm test mientras corre." width="360">
</picture>


**Memoria**
- **Recuerda.** Las lecciones de tus sesiones se guardan en un wiki y se ofrecen de nuevo cuando vienen al caso. Se pueden importar las memorias de Claude Code (apagado hasta que lo actives). [Aprendizaje](docs/ADVISOR.md), [importar](docs/MEMORY-IMPORT.md).

**Más allá del chat**
- **Despierta a un agente desde fuera.** Scripts, tareas cron y webhooks pueden enviar eventos que ponen a trabajar a una sesión, con URL públicas cuando las pides. [Eventos](docs/EVENTS.md), [automatizaciones](docs/AUTOMATIONS.md), [endpoints](docs/ENDPOINTS.md).
- **Háblale.** Lectura en voz alta y llamadas de voz, con el modelo de voz que elijas; de dictar se encarga Hex. [Voz](docs/WORKBENCH.md#voice-read-aloud).
- **Un solo sitio para los ajustes.** Una página de ajustes en la app de escritorio y una lista en la terminal muestran cada ajuste, su valor por defecto y de dónde viene. [Ajustes](docs/SETTINGS.md).

## Instalación

1. Añade el plugin. Lo instala desde npm y escribe `"opencode-apex"` en la lista `plugins` de tu `opencode.json` global:

   ```sh
   opencode plugin add opencode-apex
   ```

2. OpenCode recarga sus plugins solo cuando `opencode.json` cambia. Si apex no aparece, ejecuta `opencode reload`.

   La primera carga descarga las dependencias de apex y tarda unos segundos.

**Comprueba que funciona.** Inicia una sesión y escribe `/apex-tour`. Si el comando existe, apex está cargado. También puedes pedirle a un agente que ejecute la herramienta `apex_stats`: muestra la versión y qué módulos están activos.

## Qué cambia al instalarlo

Sin ningún ajuste, en una instalación nueva:

| Qué ocurre | Cómo se desactiva |
| --- | --- |
| Los secretos se ocultan en todo lo que ve el modelo | `modules.redact: false` |
| `build` pasa a ser orquestador con subagentes especialistas | `modules.swarm: false` |
| Un modelo pequeño responde a las peticiones de permiso; se aplican las reglas del guard; se recuerdan permisos acotados | `modules.advisor: false`, `modules.guard: false`, `grants.enabled: false` |
| Se mantiene una lista de tareas en el trabajo de varios pasos | `modules.plan: false` |
| Las lecciones de tus sesiones se guardan en un wiki y se ofrecen de nuevo cuando vienen al caso | `advisor.learn.enabled: false` |
| Eventos, URL públicas y webhooks están listos; nada arranca hasta que los usas | `modules.events`, `modules.endpoints`: `false` |

Para desactivar una parte, escribe su clave en las opciones de la entrada de apex en `opencode.json`:

```jsonc
{
  "plugins": [
    { "package": "opencode-apex", "options": { "modules": { "swarm": false } } }
  ]
}
```

## Primeros pasos: activa más

Las ventanas, la barra de plan, la salida en vivo y los vigilantes están apagados hasta que los pidas. Este bloque activa lo que la mayoría quiere. Ponlo en las mismas `options`; puedes borrar cualquier línea:

```jsonc
{
  "modules": { "ui": true, "idleCompact": true },
  "workbench": { "enabled": true },
  "plan": { "bar": true, "progress": true, "todoAlias": true },
  "shell": { "unbuffer": true, "liveOutput": { "autoOpen": true } },
  "redact": { "source": { "enabled": true } },
  "swarm": { "safeDefaults": true, "compactionAgent": true },
  "maintenance": { "stuck": { "mode": "unattended", "standalone": true } }
}
```

Qué hace cada línea: `modules.ui` y `workbench.enabled` añaden la página de ajustes, los formularios, el panel del plan y los paneles de datos; `plan.*` y `shell.*` añaden la barra de plan y un panel en vivo para la salida del shell; `redact.source` limpia los secretos antes de que OpenCode los guarde; `swarm.safeDefaults` hace que los agentes pregunten antes de comandos destructivos; `idleCompact` prepara resúmenes de las sesiones inactivas; el vigilante de atascos interrumpe y reanuda las sesiones paradas. Las claves que debilitan la protección (`redact`, `swarm.safeDefaults`) cuentan solo desde tu configuración global.

## Requisitos

- OpenCode V2, **2.6.0 o posterior**. Una función que la versión no tiene se apaga sola con una línea en el registro; el resto sigue funcionando. No carga en OpenCode V1. Detalles: [COMPAT.md](docs/COMPAT.md).
- Las ventanas de escritorio (página de ajustes, panel del plan, diálogo de credenciales, voz) necesitan **2.6.4 o posterior**. La terminal y las partes del servidor, no.
- Nada más: OpenCode instala apex y sus dependencias.

## Privacidad y seguridad

- apex no tiene telemetría. No envía nada a sus autores.
- Lo que sale de tu máquina va adonde ya envías datos: tus proveedores de modelos, a través de OpenCode. El asesor de permisos envía el comando y la actividad reciente de la sesión al modelo del asesor, y el aprendizaje envía texto de las transcripciones al modelo del bibliotecario. Ambos usan tus proveedores de OpenCode, y el texto se redacta antes.
- La voz envía audio o texto al proveedor que elijas, y solo después de que elijas uno. Una URL pública, un repositorio git para la memoria y la descarga de un modelo existen solo si los creas o los activas, y la descarga pregunta antes.
- Pregunta antes de: credenciales (un diálogo o un formulario en tu teléfono) y todo lo que el asesor no permite. Con `swarm.safeDefaults` activo pregunta también antes de comandos destructivos; con `projectConfig.trust: "ask"`, antes de usar los ajustes de un repositorio.
- Nunca guarda un secreto en texto plano salvo que actives `cred.env.mirror`, nunca lee `~/.claude` salvo para importar memorias cuando lo activas (solo lectura) y nunca abre una URL pública por su cuenta.
- La redacción se basa en patrones: detecta los secretos que conoce. Lee [SECURITY.md](SECURITY.md) para saber qué cubre cada protección y qué no, y cómo informar de un problema.

## Los primeros cinco minutos

```text
/apex-tour                 una visita de 3 minutos con demos en vivo en tu máquina
/apex-config               cada ajuste que difiere del valor por defecto y de dónde viene
/apex-plan                 el plan de la tarea actual
/apex-grants               permisos que apex recuerda (revoca uno con: /apex-grants revoke <id>)
/apex-swarm permissions    qué puede hacer cada agente y por qué
/apex-guard                lo que el guard permitió, denegó y preguntó
/apex-live-output          salida del shell en la terminal (necesita modules.ui)
```

Con `modules.ui` activo, abre **Settings, luego Plugins, luego apex** en escritorio. En la terminal, `/apex-settings` muestra la misma lista.

## Módulos

Cada módulo tiene un interruptor, `modules.<nombre>`. El valor por defecto es el estado cuando no escribes nada.

| Módulo | Qué hace | Por defecto | Página |
| --- | --- | --- | --- |
| `redact` | Oculta los secretos al modelo | activo | [REDACT](docs/REDACT.md) |
| `cred` | Almacén cifrado de credenciales, herramientas `apex_cred_*` | activo (el archivo, `cred.kdbx.enabled`, está apagado hasta que creas uno) | [CRED](docs/CRED.md) |
| `guard` | Reglas por agente, herramienta y ruta | activo | [GUARD](docs/GUARD.md) |
| `advisor` | Un modelo decide permisos; aprendizaje y recuerdo | activo | [ADVISOR](docs/ADVISOR.md) |
| `swarm` | Orquestador y subagentes especialistas | activo | [SWARM](docs/SWARM.md) |
| `plan` | Lista de tareas que mantiene apex, barra de plan | activo | [CONFIG](docs/CONFIG.md#plan) |
| `ui` | Formularios, página de ajustes, salida en vivo | apagado | [SETTINGS](docs/SETTINGS.md) |
| `idleCompact` | Resumen de las sesiones inactivas | apagado | [CONFIG](docs/CONFIG.md#idle-compact) |
| `events`, `endpoints`, `automations` | Eventos, URL públicas, webhooks, automatizaciones de OpenCode | activo (nada arranca hasta que se usa) | [EVENTS](docs/EVENTS.md), [ENDPOINTS](docs/ENDPOINTS.md) |
| `tempAccess` | La carpeta temporal de OpenCode sin preguntar | activo | [CONFIG](docs/CONFIG.md#turning-modules-on-and-off) |
| `extras` | Servidores MCP adicionales (ast-grep está apagado) | activo | [EXTRAS](docs/EXTRAS.md) |
| `agentRequest` | Cabeceras y cuerpo de petición por agente | apagado | [AGENT-REQUEST](docs/AGENT-REQUEST.md) |
| `memorySync` | Compartir el wiki mediante un repositorio git | apagado | [MEMORY-SYNC](docs/MEMORY-SYNC.md) |
| `hexTuning` | Enseñar tus palabras a la app de dictado Hex | apagado | [HEX](docs/HEX.md) |
| `hostFlags` (un modo, no un módulo) | Proponer o ajustar las opciones experimentales de OpenCode, sin pisar nunca las tuyas | apagado | [HOST-FLAGS](docs/HOST-FLAGS.md) |

La voz y el workbench (`workbench.enabled`, apagado) no son módulos: tienen sus propias claves (`voice.*`, `workbench.enabled`). La voz está apagada hasta que eliges un modelo de voz.

## Dónde están los ajustes

Puedes dejar todo esto como está. Cuando lo necesites:

- las opciones de la entrada de apex en el `opencode.json` global valen en todas partes;
- tu archivo personal de un proyecto, y `.opencode/apex.jsonc` en un repositorio, valen para ese proyecto;
- la página de ajustes escribe el archivo correcto por ti.

[CONFIG.md](docs/CONFIG.md) explica el orden, las claves que un repositorio nunca puede fijar y las variables de entorno. [All settings](docs/CONFIG.md#all-settings) lista cada clave con su valor por defecto. [`opencode-apex.jsonc`](opencode-apex.jsonc) es un archivo comentado para copiar. Al guardar `opencode.json`, apex se recarga. Tras editar un archivo `apex.jsonc`, ejecuta `opencode reload`.

## Solución de problemas

- No pasa nada: ejecuta `opencode plugin list` y busca en el registro de OpenCode las líneas que empiezan por `[apex]`.
- Un ajuste no tiene efecto: ejecuta `/apex-config`. Muestra qué capa ganó y qué se ignoró.
- Algo es demasiado activo: búscalo en la tabla de arriba y desactívalo.
- Una petición de credenciales no aparece: se abre en la app de escritorio o en la TUI, o como página de un solo uso para la app móvil de OpenCode (`cred.mobile`). Si nada la responde, se cancela.
- Más: [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Actualizar

- Actualizar: `opencode plugin check` dice si hay una versión nueva; `opencode plugin update opencode-apex` la instala; luego `opencode reload`. `apex_stats` muestra la versión que corre. Si falla, mira [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md#version-mismatch-with-opencode-effect).
- Canales: `latest` es la versión estable. `next` lleva las preversiones de la siguiente versión: `opencode plugin add opencode-apex@next`.
- Todos los cambios están en [CHANGELOG.md](CHANGELOG.md). Una versión menor nueva solo añade: tu configuración sigue funcionando.

## Desarrollo

Bun y TypeScript. [AGENTS.md](AGENTS.md) explica la estructura, los comandos, cómo probar y cómo publicar. Toda la documentación está en [docs/](docs/README.md).

## Licencia y créditos

MIT, ver [LICENSE](LICENSE). apex usa la API de plugins de [OpenCode](https://opencode.ai), [OpenTunnel](https://opentunnel.xyz) para las URL públicas y el formato de archivo de [KeePass](https://keepass.info) (KDBX) para las credenciales.
