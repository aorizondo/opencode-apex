# Diseño: métricas del swarm (registro de intentos, estadística y playbook)

Estado: **diseño, sin código** (2026-12-09). Nada de esto está implementado. Se apoya en
`docs/design/PLAN.md` (la lista de pasos que da la unidad de medida), `docs/design/LEARN.md`
(advisor y bibliotecario) y `docs/design/ROADMAP.md` (fase 0 común).

Las referencias `archivo:línea` apuntan al código actual de `/workspace/opencode-apex`.

## 1. Objetivo y no-objetivos

Objetivo: que `build` y `plan`, como jefes de equipo, elijan **agente, modelo y esfuerzo** para
cada tarea con datos propios del proyecto, y que la persona los vea. Un líder de equipo sabe
estimar complejidad, quién lo hará bien y cuánto tardará porque lleva un registro: capacidades
demostradas, tareas terminadas, esfuerzo y tiempo estimados frente a los reales, y tareas
parecidas ya hechas. El swarm tiene la misma estructura pero no ese registro. Aquí se añade.

Sí: registrar cada intento (un paso del plan delegado a una hija) con su estimación y su resultado
real; medir calidad solo con señales objetivas (§5); calibrar estimaciones por integrante y clase
(§6); dar a `build` y `plan` una recomendación corta con casos (§8); un panel para la persona y
métricas de jefe de equipo (§9); proponer cambios de niveles con sus datos, que aprueba la persona (§10).

No: enrutado automático sin muestras suficientes (§7); analítica por turno; autoevaluación de los
agentes (Goodhart); una cifra por modelo sin separar la clase; sustituir a `plan`, advisor o
bibliotecario (el registro los alimenta, no los reemplaza).

## 2. El integrante

El integrante (`member`) es la combinación:

```
member = role × model × variant (esfuerzo)
```

| Dimensión | Origen en el código hoy |
|---|---|
| `role` | `ROLES`, `swarm.ts:119-127`. `PlanStep.specialist` lo guarda, `plan.ts:48`. |
| `model` | `candidatesFor` y `pickModel`, `swarm.ts:140-142` y `core/model-tiers.ts:75-89`. |
| `variant` | Sufijo `#low/#medium/#high…` del candidato, `parseModel` en `core/model-tiers.ts:54-61`. |

**Segmentos del panel.** `promptHash` (hash de `ROLES[i].system`, `swarm.ts:120-127`), `briefTpl` y
`catalogFP` (huella de `ModelCard`, `swarm.ts:261-290`) no forman parte del integrante: son vistas
(«desde prompt X»). **Solo parten el historial cuando la persona lo decide**, con
`/apex-swarm baseline <integrante>`, que escribe una línea `baseline`. Sin esa orden, el historial
sigue unido.

`briefTpl` es el **id de la plantilla de encargo** (las cinco partes de `swarm-prompts.ts:105-111`),
no un hash del texto, porque cada encargo es distinto. `briefLen` se guarda aparte.

**Quién fija el modelo.** Build no elige modelo en cada delegación. El tier fija el primer candidato
disponible (`pickModel`, `core/model-tiers.ts:75-89`). Build solo lo cambia al escalar, con
`apex_swarm_models` (`tune`, o `model:` en esa acción; `swarm-prompts.ts:104`; implementación en
`swarm.ts:683-694`). El cambio de nivel lo decide la persona (§10). La única excepción es la
exploración de §7, que elige el plugin.

**Pedido frente a efectivo.** El modelo puede cambiar a mitad por failover de cuota
(`swarm.ts:501`, `core/model-tiers.ts:115-117`). El registro guarda `requestedModel` y
`actualModel`. El integrante es el **efectivo**; el pedido sirve para ver los desvíos en el panel.

## 3. Intento de tarea

**Unidad:** un paso del plan delegado a una sesión hija. Una continuación que responde a un NEEDS
es el mismo intento. Un reintento tras fallo abre un intento nuevo; un escalado (`tune`) queda como
línea `tune` del mismo intento.

| Campo | Qué es | Cómo se captura |
|---|---|---|
| `attemptID` | `<rootID>:<stepID>:<attempt>` | plugin |
| `rootID`, `stepID` | raíz del plan y paso (`plan.ts:45-64`) | plugin (`beforeDelegation`, `plan.ts:1365`) |
| `goalVersion` | `PlanState.version` (`plan.ts:72`) | plugin |
| `taskClass`, `risk` | clase (§4) y riesgo | Build, en la línea `[step N]` |
| `expectedMin`, `size` | minutos estimados; `size` (S/M/L) lo deriva el plugin de `expectedMin` | Build y plugin |
| `rationale` | una línea, ≤ 120 caracteres | Build, en la línea `[step N]` |
| `reviews` | `stepID` revisado, solo si la clase es `review` | Build, en la línea `[step N]` |
| `advice` | id y confianza de la consulta (§8) | plugin |
| `role` | subagente elegido | plugin (`execute.before` de `subagent`, `plan.ts:1365-1412`) |
| `requestedModel`, `actualModel`, `variant` | modelo pedido y efectivo | pedido: config (`swarm.ts:374-378`); efectivo: mensajes de la hija (§13) |
| `promptHash`, `briefTpl`, `briefLen`, `catalogFP` | segmentos del panel (§2) | plugin y Build |
| `propensity` | probabilidad de la asignación si fue exploración (§7) | plugin |
| `childSessionID` | hija enlazada | plugin (`plan.ts:1446`) |
| `startedAt`, `finishedAt`, `blockedMs` | tiempos del paso (`plan.ts:60-62`, `timed`, `plan.ts:108-116`). `blockedMs` es nuevo en F1 | plugin |
| `busyMin`, `idleMin` | tiempo de ejecución de la hija (`session.time.busy/idle`, `@opencode/schema/dist/session.d.ts:141-148`) | plugin (`session.get`) |
| `turns` | respuestas del asistente en la hija | plugin |
| `tokens`, `costUSD` | entrada, salida, razonamiento, caché y coste | plugin (`session.step.ended`, §13) |
| `needs`, `needsKinds` | nº de NEEDS del informe y su tipo | plugin (`parseNeeds`, `plan.ts:142-146`) |
| `corrections` | continuaciones sobre un paso `delivered` o `in-progress` | plugin (regla abajo) |
| `escalations` | `tune` de la hija o cambio de integrante sobre el mismo paso | plugin (línea `tune`) |
| `verified`, `verifiedNote` | ¿el done-when pasó en la primera entrega? y el comando con su resultado | Build, con `apex_plan_update` |
| `closeNote` | enfoque y trampas, ≤ 300 caracteres | Build, con `apex_plan_update` |
| `oracle` | `{ verdict: go \| no-go, blockers }`, del informe de `oracle` | plugin (requiere bloque `VERDICT`, abajo) |
| `personCorrections` | veces que la persona corrigió; solo informativo | Build |
| `outcome` | `delivered`, `failed`, `blocked`, `skipped`, `interrupted` | plugin (`plan.ts:1449-1465`) |

**Regla de `corrections`.** Una continuación sobre un paso `blocked` es la respuesta a un NEEDS. Una
continuación sobre `delivered` o `in-progress` es una corrección (`plan.ts:1374-1380`, rama de
continuación). Build no marca nada para esto.

**Línea `[step N]`.** Build declara `class`, `risk`, `min`, `rationale` y, si es `review`, `reviews`:
`[step 4] class=bounded-edit risk=low min=20 reviews=… — rationale`. El plugin la lee con el
mismo tipo de parser que `parseStepMark` (`plan.ts:126-132`) y deriva `size`. Son unos 25 a 35 tokens.

**Dónde vive.** `<stateDirectory>/apex/swarm/ledger-AAAA-MM.jsonl` (`server-endpoint.ts:59-62`), un
fichero por mes y una línea por evento, con campo `v`. Solo escribe el proceso dueño (`owned()`,
`plan.ts:1092`), con appends de menos de 2 KB. Retención de 12 meses. La rotación es lo único que va
bajo bloqueo (`withFileLock`, `core/registry.ts:118`). Al arrancar, los intentos abiertos pasan a
`interrupted`. Si cambian las clases, el campo `v` indica qué mapa aplicar al leer líneas antiguas.

**Enlace hija → paso.** Hoy el enlace vive solo en memoria y se empareja en FIFO por `parentID`
(`plan.ts:1434-1445`). Antes de atribuir una línea, el plugin valida que la hija coincida con
`childSessionID` del paso en el registro del plan (`plan.ts:1446`).

**Decisiones fuera de la lista:** los campos de Build van en la línea `[step N]` (cuatro o cinco, no
«unos 3»); `verified`, `verifiedNote` y `closeNote` van en `apex_plan_update` (`plan.ts:1182-1215`),
que Build llama al cerrar cada paso. Lo que el plugin puede derivar no se le pide a Build.

**Oracle.** `ORACLE_PROMPT` no tiene formato de veredicto hoy. Hay que añadir un bloque `VERDICT:
go|no-go` y `BLOCKERS: n`. Cambiar el prompt cambia `promptHash`, pero ya no reinicia nada: el
historial queda unido y el panel muestra el segmento nuevo.

### Esquema del registro (JSONL)

```ts
type TaskClass =
  | "read-only-investigation" | "bounded-edit" | "mechanical-refactor" | "integration-test"
  | "review" | "external-research" | "git-ops" | "visual"
type Size = "S" | "M" | "L"
type Risk = "low" | "medium" | "high"

/** Al delegar. Todo lo que Build decide va aquí, antes de asignar. */
interface AttemptOpen {
  t: "open"; v: 1
  attemptID: string; rootID: string; stepID: number; goalVersion: number; attempt: number; at: number
  taskClass: TaskClass; size: Size; risk: Risk
  expectedMin: number; rationale: string; reviews?: number
  briefTpl: string; briefLen: number
  delegatedBy: "build" | "plan"
  role: string
  requestedModel: string                 // "provider/model#variant"
  promptHash: string; catalogFP?: string
  propensity?: number                    // solo en exploración (§7)
  advice?: { id: string; confidence: "prior" | "low" | "medium" | "high" }
  childSessionID: string
}

/** Escalado: tune de la hija o cambio de integrante en el mismo paso. */
interface AttemptTune {
  t: "tune"; v: 1
  attemptID: string; at: number
  from: string; to: string                // "provider/model#variant"
  by: "build" | "plugin"
}

/** Al cerrar el paso (o al fallar el intento). */
interface AttemptClose {
  t: "close"; v: 1
  attemptID: string; at: number
  outcome: "delivered" | "failed" | "blocked" | "skipped" | "interrupted"
  actualModel: string; actualVariant?: string
  wallMin: number                         // finishedAt − startedAt, sin blockedMs
  blockedMin: number                      // blockedMs del paso
  busyMin?: number
  turns?: number
  tokens?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
  costUSD?: number
  needs: number; needsKinds: string[]
  corrections: number; escalations: number
  verified?: boolean; verifiedNote?: string
  closeNote?: string
  oracle?: { verdict: "go" | "no-go"; blockers: number }
  personCorrections?: number              // solo informativo
}

/** Decisiones de build y plan: lo recomendado, lo elegido y lo que quedó al final. */
interface Decision {
  t: "decision"; v: 1; at: number; rootID: string; stepID: number
  by: "build" | "plan"
  recommended?: string; chosen: string; final?: string; reason?: string
}

/** La persona fija el inicio de un segmento de un integrante (§2). */
interface Baseline {
  t: "baseline"; v: 1; at: number
  member: string                          // role|model|variant
  segment: "prompt" | "brief" | "catalog"; value: string
}
```

## 4. Clases

Ocho clases. La clase la declara Build por paso; no hay reglas de mezcla.

| Clase | Qué es | Señal de éxito principal |
|---|---|---|
| `read-only-investigation` | Leer y responder; sin escritura | El done-when acepta la respuesta a la primera |
| `bounded-edit` | Cambio acotado en pocos ficheros | Done-when pasa a la primera |
| `mechanical-refactor` | Renombrar, mover, reemplazos repetidos | Compila y tests pasan a la primera |
| `integration-test` | Prueba en vivo o de integración | Pasa sin intervención y sin efectos fuera de la prueba |
| `review` | Revisión de código o seguridad (go/no-go) | Sin señal propia: solo `n` y coste (§5) |
| `external-research` | Documentación, librerías, versiones (`researcher`) | Fuentes verificables, sin NEEDS |
| `git-ops` | Commits, ramas, PR, CI | Aplicado sin rework |
| `visual` | Capturas, diagramas, imágenes (`observer`) | Lo pedido aparece sin que la persona lo rehaga |

**Tamaño (propuesta, a confirmar):** S = hasta 10 min; M = 10 a 40; L = más de 40, derivado de `min`.
**Riesgo** (lo declara Build): high si toca producción, datos reales, dinero o credenciales; medium si
toca ficheros compartidos; low en el resto.

## 5. Calidad

Solo señales objetivas. Ningún agente califica su propio resultado.

1. **`verified`** (Build, con el resultado del comando del done-when).
2. **`corrections`** (plugin, §3).
3. **`escalations`** (plugin): que Build escale (tune, otro integrante o reintento) es un fallo
   objetivo del integrante inicial. No cuesta nada.
4. **`oracle`** (plugin): el veredicto de `review` cuenta contra el paso revisado (`reviews`). La
   clase `review` no tiene señal propia.

`firstTry` = `verified === true` y `corrections === 0` y `escalations === 0` y (sin `oracle`, o
`verdict === go`). Se atribuye al **integrante inicial** del intento.

Fuera de `firstTry`: `personCorrections` (solo informativo) y el rework. El rework (commits `fix:` o
`revert` que tocan los mismos ficheros en N días, con solape de líneas o trailer) pasa a F3 como
experimental: sin ficheros conocidos, el campo es «sin datos», no éxito.

Un NEEDS no es fallo: es coste, y se cuenta en `needs`. Un fallo `failed` sí entra en la calidad.

## 6. Estimación y calibración

- **Tiempo del integrante:** `busyMin`, tiempo de ejecución de la hija. Es lo que cuesta al modelo.
- **Tiempo del plan:** `wallMin` = `finishedAt − startedAt − blockedMs`. Es lo que espera la persona,
  sin contar las esperas de NEEDS. Es la medida principal para estimar.
- **Esfuerzo estimado frente a aplicado:** estimado = la variante pedida (`requestedModel`);
  aplicado = la efectiva (`actualModel`, `actualVariant`), con tokens y coste.
- **Calibración por integrante y clase:** `ratio = wallMin / expectedMin`. El factor es el promedio
  geométrico con encogimiento hacia 1:

  ```
  calib = exp( Σ ln(ratio_i) / (n + k) )      con k = 5 (pseudo-observaciones de ratio 1)
  ```

  Se muestra como «estima 1,4× más de lo real (n = 7)». La calibración se agrega por
  `role × model × variant`, sin segmentos.
- **Precisión:** con una dispersión del logaritmo del cociente de unos 0,4 (supuesto, a medir en F1),
  n ≈ 15–20 por celda da ±20 %. Con menos, el panel muestra el factor pero no lo usa para estimar.
- **Estimación para una tarea nueva:** p50 y p80 de `wallMin` de los casos similares × `calib`.
  Sin casos: S = 10 min, M = 30, L = 60 (propuesta, a confirmar).

## 7. Estadística y sesgos

- **Muestras pequeñas.** Cada cifra se muestra como «k de n» crudo, con su intervalo creíble al
  80 % de la posterior Beta(4m + k, 4(1 − m) + n − k), donde m es la tasa de la clase entre todos los
  integrantes. Nada de porcentajes pelados ni de Wilson. Con n < 5 el panel no recomienda al
  integrante.
- **Aritmética de lo que se puede ver.** Para separar `firstTry` 0,70 de 0,85 con α = 0,05 bilateral
  y potencia 0,80 hacen falta unos **120 intentos por brazo**. Con n = 10 por brazo, el error típico
  de la diferencia es de unos 0,2: solo se ven diferencias de 30 puntos o más.
- **Conclusión:** los datos vivos **detectan integrantes malos**; **no eligen al mejor**. Para
  comparar modelos se usa el canario pareado (§10). Los datos vivos sirven para calibrar tiempos y
  para vigilar que un integrante no empeore frente a su propia línea base.
- **Selección y exploración.** Build no elige modelo: lo fija el tier. En todo riesgo `low`, el plugin
  elige al azar entre `candidatesFor(role)` (`swarm.ts:140-142`), también `fixer` en `bounded-edit`, y
  registra `propensity`. Solo esas asignaciones permiten estimar por ponderación inversa; el resto es
  descriptivo. Exploración en F4. Clase, tamaño y riesgo van en la línea `open`, antes de asignar.
- **No estacionariedad.** Los datos de un integrante decaen con vida media de 45 días sobre el
  tiempo (no sobre el número de intentos). Los segmentos (§2) se muestran aparte.

## 8. Playbook y consulta

### Tarjeta de caso

Se escribe al cerrar un **paso** (entregado, saltado o fallido sin reintento), no por intento.

```ts
interface CaseCard {
  t: "card"; v: 1
  id: string                              // rootID:stepID
  taskClass: TaskClass; size: Size; risk: Risk
  summary: string                         // objetivo del paso, ≤ 200 caracteres
  approach: string                        // de closeNote, ≤ 300 caracteres
  traps: string[]                         // ≤ 3, de NEEDS, escalados y correcciones
  member: string                          // integrante final
  attempts: number
  minutes: number; costUSD?: number
  outcome: "delivered" | "failed" | "skipped"
  firstTry: boolean
  createdAt: number
}
```

- Línea `card` en el registro; el texto narrativo va a la memoria de apex (`apex_memory_save`,
  `memory.ts:92`). Todo texto pasa por `redact.ts` antes de escribirse. Sin `closeNote` no hay
  `approach` y la tarjeta no entra en la consulta.

### Consulta: `apex_swarm_advice`

Build y `plan` la llaman al delegar o al planear. Sin modelo, sin red.

```ts
interface AdviceInput {
  taskClass: TaskClass
  size: Size
  risk: Risk
  text: string                            // título y objetivo del paso, ≤ 500 caracteres
}

interface AdviceCase {
  attemptID: string
  member: string                          // role|model|variant
  minutes: number                         // wallMin
  firstTry: boolean
  costUSD?: number
  similarity: number                      // 0..1
  note: string                            // approach o trap, ≤ 140 caracteres
}

interface AdviceOutput {
  confidence: "prior" | "low" | "medium" | "high"
  n: number                               // casos detrás de la recomendación
  pick: { role: string; model: string; variant?: string } | null   // null si confidence = prior
  minutes: { p50: number; p80: number } | null
  cases: AdviceCase[]                     // ≤ 3
  text: string                            // ≤ 5 líneas, inglés, terso
}
```

Proceso:

1. Filtra casos por clase; tamaño igual o adyacente.
2. Puntúa la similitud con las palabras clave de `text` (Jaccard sobre términos normalizados, sin
   palabras vacías). Sin embeddings: ver §13.
3. Elige el integrante con mejor media posterior de `firstTry` y mejor calibración; desempata por
   coste.
4. Devuelve hasta 3 casos. **Con confianza `prior` no hay `pick`**: solo estimación y trampas.

Confianza: `prior` si n < 3; `low` de 3 a 4; `medium` de 5 a 9; `high` si n ≥ 10 y el intervalo del
elegido no se solapa con el del segundo.

Ejemplo de `text` (lo que lee Build):

```
[apex · swarm] bounded-edit / M · pick fixer / deepseek-v4.1-flash#high · confidence medium (n=7)
p50 14 min, p80 22 min (calib 1.3×). 6 of 7 first-try.
trap: the test fixture reads the state file; set swarm.stateFile in the temp dir.
```

Latencia objetivo: menos de 50 ms, con el registro en memoria. Sin tokens de modelo.

## 9. Superficies

- **`apex_swarm_advice`** (tool): la usan `build` y `plan`. Solo lectura.
- **`/apex-swarm stats`** (comando, en español), tabla como `renderStats` (`core/grants-stats.ts:166-189`)
  y `/advisor-stats` (`advisor.ts:1279`). Columnas: integrante, clase, tareas, primer intento (`k de n`
  con intervalo), escalados, mediana de minutos, coste, calibración. Opciones: `class=…`,
  `days=…`, `segment=prompt|brief|catalog`, y `exploration` aparte.
- **`/apex-swarm baseline <integrante>`**: escribe la línea `baseline` (§2).
- **Contadores** (`apex-stats`, `core/tour-stats.ts:36-44`) y **decisiones** de build y plan (líneas
  `decision`; `plan` al fijar el plan, `apex_plan_set` en `plan.ts:1117`; `build` al delegar).
- **Métricas de jefe de equipo** (por objetivo, es decir, por `rootID`):
  - tasa de re-plan: pasos añadidos o quitados tras `apex_plan_set` (`goalVersion` sube);
  - acierto de las estimaciones del plan: suma de `wallMin` frente a la suma de `expectedMin`;
  - coste y tokens acumulados, con aviso al superar un tope configurable (sin tope por defecto);
  - delegaciones en curso a la vez, como límite de trabajo en curso (WIP);
  - veredictos de `review` contra los pasos revisados (`reviews`).
- **Build y plan no leen tablas:** solo reciben la consulta resumida.

## 10. Mantenimiento y batería canaria

- **Hoy:** `assess()` (`swarm.ts:172-190`) avisa de modelos nuevos cada `reviewDays`
  (`swarm.ts:186-187`, por defecto 7). El aviso no tiene datos.
- **Con datos:** la revisión propone cambios de niveles con la tabla de integrantes del nivel (n,
  `firstTry`, calibración, coste) y la propuesta. Antonio aprueba con `apex_swarm_models`
  (`swarm.ts:728-730`, acción `set`). Nunca se aplica sola.
- **Canario pareado: la vía principal para comparar modelos.** 5 a 10 tareas reales pasadas, con
  resultado conocido, anonimizadas y guardadas en el repositorio (carpeta propuesta `canary/`), con
  done-when ejecutable. Cada tarea se corre con cada modelo, con la misma entrada, en una **instancia
  aislada** de OpenCode, nunca en el servidor de uso. Resultado: `firstTry`, minutos y coste.
- **Datos vivos:** calibran tiempos (§6) y vigilan que cada integrante no empeore frente a su propia
  línea base. Una caída se avisa, no se aplica.
- **Regla de cambio:** un cambio de nivel necesita datos del canario y al menos 15 intentos en vivo
  del integrante propuesto (§13, riesgo 1), o aprobación explícita de Antonio.

## 11. Coste

- **Subagentes:** cero tokens nuevos. Todo lo de la hija lo captura el plugin y los eventos (§3).
  Los escalados y la exploración son llamadas del plugin: cero tokens de Build.
- **Build, por paso:**
  - la línea `[step N]` con sus campos: unos 25 a 35 tokens por delegación;
  - `apex_plan_update` con `verified`, `verifiedNote` y `closeNote` al cerrar: unos 40 a 60 tokens;
  - la consulta `apex_swarm_advice`: entrada de hasta 500 caracteres (unos 120 tokens) y salida de
    hasta 5 líneas (unos 80 tokens). Obligatoria en M y L; opcional en S.
  - Total: unos 200 tokens por paso, frente a encargos de cientos de tokens y resultados de miles.
- **Persistencia:** unos 1 KB por intento. **Canario:** 10 tareas × 3 modelos × unos 50 k tokens ≈
  1,5 M tokens por comparación, solo cuando aparece un modelo nuevo.
- **Medida:** en F2, `firstTry` y error de estimación, con consulta frente a sin consulta, durante dos
  semanas. Si la consulta no mejora ninguna de las dos, queda opcional por clase.

## 12. Fases con criterios de salida

**F1. Registro y estimaciones en el plan.**

- Build: línea `[step N]`, y `apex_plan_update` con `verified`, `verifiedNote` y `closeNote`.
  `ORACLE_PROMPT` con bloque `VERDICT`.
- Plugin: intentos desde los eventos (`plan.ts:1422-1465`), líneas `tune`, `blockedMs` (nuevo en `timed`).
- **Salida:** 30 intentos reales; 0 huérfanos sin cerrar; los tokens por intento y el orden
  de eventos verificados (§13, riesgos 4 y 8); al menos el 95 % con `expectedMin`; cuadre del 100 %
  con los pasos del plan; 60 tokens o menos de coste de Build por delegación.

**F2. Panel y consulta.** `/apex-swarm stats` con segmentos y baseline; `apex_swarm_advice` sin
tarjetas (clase, tamaño y palabras clave).
- **Salida:** `k de n` con intervalos; consulta en menos de 50 ms; dos semanas con y sin consulta,
  comparando `firstTry` y error de estimación.

**F3. Tarjetas, propuestas y rework.** Tarjetas al cierre; propuestas de niveles desde datos; rework
como medida experimental.
- **Salida:** al menos 20 tarjetas; una propuesta decidida por Antonio; el error de calibración baja o
  queda explicado en la propuesta.

**F4. Canario pareado y exploración.** Batería de 5 a 10 tareas; exploración aleatoria en riesgo bajo.
- **Salida:** el canario da resultados estables; un modelo nuevo se compara con él antes de proponerlo;
  la exploración aparece separada en el panel.

## 13. Riesgos y preguntas abiertas

**Riesgos principales (del oracle)**

1. **`n` atomizada.** Un integrante es `role × model × variant`; con los segmentos, cada celda queda
   con n de 0 a 5 durante meses. Mitigación: los segmentos son vistas, no particiones. La calibración
   se agrega por integrante; ninguna decisión sale de una celda con n < 15.
2. **Confusión de selección.** El tier, no Build, fija el modelo, pero el orden de los tiers lo decide
   la persona y los datos. Solo la exploración tiene `propensity`. Mitigación: fuera de la exploración,
   todo es descriptivo, y el panel lo marca.
3. **Señales que dependen de Build.** `verified`, `verifiedNote`, `closeNote`, `rationale`. Mitigación:
   lo que el plugin pueda derivar no se le pide a Build; `verifiedNote` debe llevar el comando y su
   resultado, y se audita una muestra cada semana.

**Otros riesgos**

4. **Campos de sesión (resuelto).** El `tokens` de la sesión no tiene `total` y es acumulado de toda
   la sesión (comprobado en la base de datos: coincide con la suma de los mensajes del asistente), no el
   tamaño del contexto. Cada mensaje del asistente trae su propio `tokens` (nulo mientras corre);
   `idleCompact.minContextTokens` ya usa el último completado (`contextTokensOf`). En F1 el registro
   suma los `tokens` de los mensajes de la sesión hija, o `session.step.ended`
   (`@opencode/client/dist/effect/generated/client.d.ts:1081-1110`).
5. **Coste 0 no es barato.** `cost: 0` es autoritativo: gratis o cubierto por suscripción
   (`@opencode/ai/dist/schema/events.d.ts:19-22`). Un modelo gratis sale en 0 aunque consuma cuota;
   la decisión por coste necesita también tokens.
6. **Failover.** Un cambio de modelo a mitad cambia el integrante; el panel marca los desvíos entre
   pedido y efectivo.
7. **Privacidad y similitud.** Objetivos y notas pasan por `redact.ts`. Las palabras clave no
   encuentran tareas parecidas con otras palabras; embeddings locales, si hace falta, en F3.
8. **Sin verificar en F1:** tokens y coste de `session.get` (¿acumulados o del último paso?) y el
   orden de `session.execution.*` frente a `session.step.ended` con dependencias.
**Preguntas abiertas para Antonio**

- ¿Las tarjetas de caso van a la memoria de apex (wiki), a Hindsight, o a las dos?
- ¿Umbrales de tamaño (S ≤ 10 min, M 10–40, L > 40) y minutos por defecto?
- ¿El coste del panel en USD, en tokens, o en los dos? ¿Tope de coste por objetivo, y cuánto?
- ¿Exploración aleatoria en riesgo bajo: de acuerdo?
- ¿Qué 5 a 10 tareas pasadas forman el canario? ¿Palabras clave en F2 o embeddings desde el principio?

## Historia

- **2026-12-09**: primera versión, a partir de la iniciativa de métricas del swarm.
- **2026-12-09 (revisión del oracle)**: identidad `role × model × variant` con segmentos de vista;
  exploración en el plugin; canario pareado como vía principal; escalados como señales; aritmética
  de muestras; consulta sin `pick` con `prior`; rotación mensual del registro.
