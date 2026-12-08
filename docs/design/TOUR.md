# Diseño: tour de bienvenida de apex (`/apex-tour`)

Estado: **diseño, sin código** (2026-12-08). Nada de esto está implementado. Se publica en
la **2.0.0**, junto con lo de `docs/design/LEARN.md`.

## Objetivo

Que quien instala o actualiza apex vea en pocos minutos, en su propio entorno, qué hace y
qué gana con él. **Enseñar en vez de contar**: cada ventaja se demuestra en vivo y va
acompañada de las cifras de la propia persona.

## Decisiones (Antonio, 2026-12-08)

| Tema | Decisión |
|---|---|
| Formato | Recorrido guiado por un agente: comando `/apex-tour` + skill empaquetada `apex-tour`. Prompt y herramientas, como el resto de apex. |
| Prueba | Demostraciones en vivo en el entorno de la persona y cifras propias de lo que apex ya ha hecho. |
| Aviso | Una sola vez por máquina y versión, tras instalar o actualizar. |
| Versión | Dentro de la 2.0.0, con un paso «Qué ha cambiado» para quien actualiza. |
| Alcance ahora | Solo diseño. |
| Dónde corre (implementación, 2026-12-08) | **Sesión actual.** No hay opción de sesión nueva: `/apex-tour` carga la skill en la sesión de la persona, con su modelo. `tour.session` no existe y `tour.model` queda **inerte** (documentado en `core/config.ts`). |
| Demos (implementación, 2026-12-08) | `tour.demos.webhook` activo (`apex_tour_webhook`, con consentimiento; `off` lo bloquea). `tour.demos.cred` **inerte**: la demo de credenciales solo se explica. |

## Principios

- **Enseñar, no contar**: nada de «apex es increíble»; la persona ve el efecto.
- **Su entorno, sus cifras**: los números son suyos y no salen de su máquina (sin
  telemetría).
- **Corto**: de 3 a 5 minutos; cada paso se puede saltar; `/apex-tour <paso>` enseña uno.
- **Seguro**: las demostraciones no tocan datos reales y se deshacen solas; lo que se
  publica en Internet, solo con consentimiento.
- **Barato**: pocas llamadas al modelo, con un modelo rápido.
- **Honesto**: si un módulo está apagado o algo no se puede demostrar, se dice qué haría y
  qué hace falta, sin simularlo.
- **En el idioma de la persona**, con la misma regla que los prompts del swarm
  (`LANGUAGE_RULE` en `swarm-prompts.ts`).

## Piezas

### Comando `/apex-tour`

- Se registra con `ctx.command.transform` → `editor.add({ name: "apex-tour", … })`, igual
  que `/browser-target` en `browser.ts`.
- Argumento opcional: el paso (`/apex-tour redact`, `/apex-tour novedades`,
  `/apex-tour cifras`).
- Al ejecutarse prepara el estado (módulos, versión, instalación nueva o actualización,
  cifras) y arranca el tour con un mensaje que pide cargar la skill `apex-tour`.
- Dónde corre (ver «Preguntas abiertas»):
  - **Sesión nueva** «apex · tour» con `tier:fast` (recomendado): no ensucia la sesión de
    trabajo ni gasta su modelo, que puede ser caro.
  - **Sesión actual**, cargando la skill: sin fricción, pero con el modelo de la persona.
- La sesión del tour se marca con `metadata.apexTour`: el advisor, el registro de
  sesiones y el aprendizaje no la vigilan (`LEARN.md`), para que el secreto falso y el
  webhook de demostración no acaben en fichas ni en propuestas.

### Skill `apex-tour`

- `skills/apex-tour/SKILL.md`, registrada por `registerSkills` como las demás skills del
  paquete.
- Contiene el guion: orden de los pasos, qué decir (poco), qué herramienta usar en cada
  demostración, cómo comprobar que funcionó y qué hacer si un módulo está apagado.
- No lleva cifras ni estado: eso lo da `apex_stats` en el momento.

### Herramientas

| Herramienta | Para qué |
|---|---|
| `apex_stats` | Solo lectura: módulos encendidos y apagados, versión, cifras por módulo, modelo en uso por rol. La usan el tour y `/advisor stats` (`LEARN.md`). |
| `apex_tour_probe` | No hace nada. apex la pone en `ask` con su hook de permisos (como hace guard) para la demostración del advisor; va antes del advisor en el orden de hooks (la cadena real es swarm → guard → tempAccess → advisor, en orden de registro). |
| `apex_tour_fake_secret` | Dos modos. `create`: genera un token falso con un formato que redact reconoce, lo guarda en `<tmpdir>/opencode/apex-tour/` y devuelve su hash. `hash`: recibe un valor y devuelve su hash, para demostrar que la herramienta recibió el valor real aunque el modelo solo viera `[SECRET:…]`. |

### Aviso de bienvenida

- Estado en `<stateDirectory>/apex-tour.json`: última versión vista, si se hizo el tour y
  qué pasos.
- En la primera sesión raíz tras instalar, o tras actualizar a una versión con novedades,
  una sola línea como mensaje sintético sin reanudar la sesión:
  - instalación: «apex 2.0 está activo. `/apex-tour` te enseña en 3 minutos lo que hace
    en tu entorno.»
  - actualización a 2.0: «apex 2.0: el swarm viene activado y el advisor da pistas.
    `/apex-tour novedades` (1 min). Para quitar el swarm: `"modules": { "swarm": false }`.»
- Nunca en subagentes, sesiones advisor, la del bibliotecario, `apex-runner` ni sesiones
  despertadas por eventos.
- Una vez por máquina y versión; `tour.notice: false` lo apaga. El estado se reclama de
  forma atómica (crear el fichero con `wx` o equivalente): con varias instancias o varios
  servidores a la vez, solo una gana y el aviso no sale duplicado.

### Cifras: «lo que apex ya ha hecho por ti»

Almacén local `<stateDirectory>/apex-stats.json`, con contadores por módulo y por día. Solo
números y nombres de herramientas o modelos, nunca contenido. Hoy solo existen la
auditoría del advisor (últimas 100 decisiones, en `ctx.storage`) y el informe del guard;
el resto de contadores hay que añadirlos.

| Módulo | Cifra | Dónde se cuenta |
|---|---|---|
| Redact | Secretos distintos ocultados y veces que se restauraron para una herramienta | Hook `context` y `tool.hook("execute.before")` de `redact.ts` |
| Cred | Secretos del `.kdbx` vigilados | Al cargar el fichero |
| Advisor | Permisos resueltos sin preguntar (allow/deny), desde caché y sin respuesta | `permission.hook("evaluate")`, que ya audita |
| Swarm | Tareas delegadas por rol y modelo; tokens procesados por modelos de nivel inferior | Eventos de las sesiones hijas |
| Idle compact | Sesiones compactadas antes de que caducara la caché | El compactador |
| Guard | Llamadas frenadas o permitidas por regla | Ya lo registra `apex_guard_report` |
| Events / Endpoints | Eventos entregados; webhooks verificados y rechazados por firma | `events.ingest` y el daemon |
| Advisor ampliado (2.0) | Pistas dadas, consultas, choques frenados, lecciones guardadas | Según `LEARN.md` |

- **Dinero**: solo como estimación y marcada así: tokens de los subagentes × (precio del
  modelo de build − precio del modelo usado), con los precios del catálogo si los trae.
  Sin precios, no se muestra.
- **Tiempo**: no se estima. Se dice «N veces que no tuviste que contestar».

## Recorrido

| Paso | Qué ve la persona | Si el módulo está apagado |
|---|---|---|
| 0. Bienvenida | Qué es apex en una frase, cuánto dura, cómo saltar pasos | — |
| 1. Lo que ya ha hecho por ti | Sus cifras (tabla anterior). En una instalación nueva se salta: «vuelve en una semana con `/apex-tour cifras`» | Se omite la fila |
| 2. Redact | `apex_tour_fake_secret` (`create`) crea un token falso; el agente lee el fichero y solo ve `[SECRET:…]`; se lo pasa a `apex_tour_fake_secret` (`hash`), que devuelve un hash que coincide con el del fichero: la herramienta recibió el valor real y el modelo nunca lo vio | Se explica y se dice cómo activarlo |
| 3. Advisor | `apex_tour_probe` pide permiso y el advisor lo resuelve con un motivo, sin preguntar (`decisive: true`, el defecto de la 2.0.0; con `decisive: false` el tour enseña la anotación y explica la diferencia) | La pregunta le llega a la persona: justo lo que el advisor le ahorraría |
| 4. Swarm | Una pregunta pequeña y de solo lectura sobre el proyecto, delegada a `explore` con un modelo rápido; tabla de modelos por rol (`apex_swarm_models`); qué permite solo `autoAllow`; la lista del plan (`/apex-plan`) si hay una activa (`docs/design/PLAN.md`) | Se explica; en la 2.0 viene encendido |
| 5. Automatizaciones (opcional) | Con consentimiento: `apex_webhook` crea un webhook verificado con TTL de 5 min; la propia herramienta del tour firma y envía la petición de prueba (el secreto HMAC nunca pasa por el modelo ni por `shell`) y el evento despierta al agente en esta misma sesión; se borra al terminar | Sin consentimiento o sin endpoints: un ejemplo explicado |
| 6. Credenciales (si está credential-use) | Formulario con un secreto falso que el agente nunca ve; se borra después | Se omite |
| 7. Novedades (solo al actualizar) | Swarm por defecto con `autoAllow` (qué se permite ahora solo y cómo volver atrás); advisor con pistas, consulta y sesiones relacionadas; fallos de modelo | — |
| 8. Tu configuración | Módulos apagados, qué ganaría con cada uno y qué cuesta o arriesga (incluye idle compact y guard, que no tienen demostración); un formulario de OpenCode con un sí/no por módulo (`docs/design/UI.md`); cambios solo con un diff y aprobación, avisando de que aplicar el cambio pide recargar el plugin o reiniciar el servidor | — |
| 9. Cierre | Dónde leer más, `/apex-tour <paso>`, `/advisor stats` | — |

- **Instalación nueva**: 0, 2, 3, 4, 5, 6, 8, 9.
- **Actualización**: 0, 1, 7, 8, 9; las demostraciones, a petición.

## README: «Why apex»

Antes de «What is this, in plain words»:

- Una frase.
- Cinco resultados, no módulos. Borrador:
  - Your secrets never reach the model.
  - Fewer permission prompts, each decision with its reason.
  - Cheap models do the legwork; the strong one orchestrates.
  - Scripts, webhooks and schedules can wake your agent.
  - It learns from your sessions and tells you when another session is on the same thing.
- Una grabación corta del tour (redact, advisor y webhook).
- «Try it: `/apex-tour`».

De paso: el README dice que apex «ships one» skill y hoy trae tres (`apex-callbacks`,
`apex-endpoints`, `apex-swarm-models`); con el tour serán cuatro.

## Coste y riesgos

- **Tokens**: el tour usa el modelo. Con `tier:fast` y un guion corto, pocas llamadas por
  paso; se mide en la fase 0.
- **Demostraciones**: nada real; ficheros en el temporal de OpenCode; webhook con TTL;
  secreto falso borrado al terminar.
- **URL pública**: solo con consentimiento explícito en el momento.
- **Aviso**: una vez y apagable.
- **Inyección de instrucciones**: el tour no lee contenido externo salvo el webhook de la
  demostración, que trae un texto fijo.

## Configuración prevista

```jsonc
{
  "tour": {
    "notice": true,              // aviso tras instalar o actualizar
    "model": "tier:fast",
    "session": "new",            // "new" | "current"
    "demos": { "webhook": "ask", "cred": "ask" }
  }
}
```

## Fases

0. **Comprobaciones**: consolidadas con las de los otros documentos en
   `docs/design/ROADMAP.md` (fase 0 común). La del orden de hooks ya no hace falta: el
   host recorre los hooks de `permission.evaluate` en orden de registro (comentario en
   `index.ts`), así que apex puede registrar el del tour antes del advisor.
1. **Cifras**: `apex-stats.json`, contadores en cada módulo, `apex_stats`.
2. **Tour**: comando, skill, `apex_tour_probe`, `apex_tour_fake_secret`, aviso, recorridos
   de instalación nueva y de actualización. Tests del guion con módulos encendidos y
   apagados, con dependencias inyectadas.
3. **README** «Why apex» y grabación.

## Preguntas abiertas

- Dónde corre el tour: sesión nueva con modelo rápido (recomendado) o la sesión actual.
- Si `apex_tour_probe` y `apex_tour_fake_secret` existen siempre o solo durante el tour.
- Si la estimación de ahorro en dinero se muestra, o solo tokens.
- Idioma del guion: skill en inglés con la regla de responder en el idioma de la persona
  (como los prompts del swarm), o traducciones.

## Historia

- **2026-12-08**: primera versión. Antonio pide un tour que muestre a los usuarios lo que
  aporta apex; se diseña como recorrido guiado con demostraciones en vivo y cifras
  propias, publicado en la 2.0.0.
- **2026-12-08 (revisión)**: `apex_tour_fake_secret` con dos modos (`create`/`hash`);
  la petición del webhook la firma y envía la herramienta, no un `curl` del agente;
  cadena de hooks corregida (swarm → guard → tempAccess → advisor); aviso con reclamo
  atómico; sesión del tour marcada con `metadata.apexTour` y excluida de la vigilancia;
  paso 3 condicionado a `decisive` (nuevo defecto `true`); paso 8 avisa de que el cambio
  pide recargar; fase 0 común en `docs/design/ROADMAP.md`.
