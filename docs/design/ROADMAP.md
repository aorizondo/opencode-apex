# Hoja de ruta 2.0.0: fase 0 común y orden de fases

Estado: **diseño, sin código** (2026-12-08). Consolida las fases 0 que estaban repetidas
en `LEARN.md`, `PLAN.md`, `TOUR.md` y `UI.md`, y fija el orden entre fases. Los cuatro
documentos remiten aquí.

## Alcance de la 2.0.0 (provisional, revisión 2026-12-08)

Decisión registrada: todo el diseño sale junto como **2.0.0**, con el tour. Reparto
provisional, pendiente de que Antonio lo confirme:

| Entra en 2.0.0 | Puede esperar a una 2.x |
|---|---|
| `LEARN.md` fases 1–3 (base, pistas/consulta/relacionadas, aprendizaje) | `LEARN.md` fase 4 (pasada nocturna, `/learn promote`) |
| `PLAN.md` fases 1–2 (base y recitado con medición) y 3 | — |
| `TOUR.md` fases 1–3 (cifras, tour, README) | — |
| `UI.md` fases 1–2 (texto + RPC, formularios) | `UI.md` fases 3–4 (parte TUI y parte de la app de escritorio) |
| Defaults: `modules.swarm: true`, `advisor.decisive: true` | — |

Nada de la columna derecha rompe ni cambia defaults: puede publicarse después sin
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

Cada punto termina con un veredicto escrito aquí (hecho / respuesta) y, si es durable,
una nota en Hindsight.

### Permisos y agentes

1. Si las reglas de `agent.<id>.permission` de la configuración de opencode llegan a
   `ctx.agent.transform` (para sumar la biblioteca a la base fija del advisor).
2. `ctx.permission.assert` desde `tool.hook("execute.before")` (freno `apex_conflict`):
   cómo se le presenta la pregunta a la persona, qué pasa con la herramienta cuando se
   rechaza (`Tool.Error`), y si una regla `apex_conflict: allow` la silencia.
3. Si una escritura del bibliotecario fuera del directorio temporal dispara
   `external_directory`, y cómo interactúa con su base fija (`ask` → `deny`).

### Sesiones y eventos

4. A qué instancia llega `session.moved` (directorio viejo, nuevo o ambas) y si los
   subagentes se mueven con la raíz.
5. Si `ctx.storage` es por directorio (decide dónde vive la relación raíz → advisor).
6. Si `session.list` desde un plugin ve sesiones de otros proyectos.
7. Si `session.execution.failed` de las sesiones advisor (directorio temporal) llega a
   la instancia que las creó, y con qué tipos de error; y si el `ctx.session.get` del
   swarm puede leerlas (probablemente sí: el bus es global).
8. Escrituras concurrentes al registro de la máquina con varios servidores de OpenCode
   (releer-cambiar-escribir, como `commitState` del swarm): que no se pisen.
9. Compactación nativa de la sesión advisor: `ctx.session.compact` +
   `ctx.session.hook("compaction")` con `result.summary`, sin llamada al modelo; que el
   corte persista tras reiniciar.
10. Cómo se ve un mensaje sintético en una sesión de trabajo y en una recién creada
    (TUI y app de escritorio), y si el modelo lo recibe (costaría tokens).
11. Si un comando puede crear una sesión y la persona llega a ella con facilidad (tour).

### Coste y medida

12. Si hay lecturas de caché por la ruta del modelo elegido (en especial el gateway
    `acp`): sin esto, el modelo de coste del advisor no vale.
13. Volumen real de actividad por hora tras el filtro, con sesiones de esta máquina.
14. Efecto del bloque efímero del hook `context` en la caché: dónde pone OpenCode los
    puntos de caché y cuántas lecturas hay con y sin bloque (recitado del plan).
15. Si el catálogo de modelos trae precios por token (estimación de ahorro del tour).
16. Cuántos tokens gasta un tour completo con `tier:fast`.

### Swarm y plan

17. Si `tool.hook("execute.before")` ve el texto del encargo de `subagent` y si el
    resultado trae el `sessionID` de la hija.
18. Qué pasa si la persona tiene además `experimental.todo: true`.

### Formularios (UI)

19. Si un formulario creado por apex (por HTTP, `session.form.create`) se ve en la TUI,
    la app de escritorio, la web y con un servidor remoto.
20. Si un formulario pendiente bloquea al agente o el cuadro de texto.
21. Longitud útil y Markdown en títulos y descripciones.
22. Convivencia con la herramienta `question` y con los permisos pendientes.
23. Si `events.emit` del RPC llega a las partes TUI y de la app de escritorio.

## Historia

- **2026-12-08**: creado en la pasada de revisión, consolidando las cuatro fases 0 y
  añadiendo las comprobaciones nuevas de la revisión (assert del freno de choques,
  escrituras concurrentes, compactación nativa, external_directory del bibliotecario).
