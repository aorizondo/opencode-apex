# Research Findings: Shadow Context Token-Efficient para Agentes IA

**Fecha:** 2025-06-19
**Fuentes consultadas:** 9+
**Output directory:** docs/design/research/shadow-context/

## Resumen Ejecutivo

El estado del arte sobre "shadow context token-efficient" para sistemas de agentes IA converge en varias arquitecturas y técnicas que buscan resolver el problema fundamental: **cómo inyectar trazas de memoria relevantes en el contexto del agente sin consumir todos los tokens disponibles**.

Los hallazgos clave son:
1. **Context Engineering** es la evolución natural de Prompt Engineering
2. **Agent Memory** como servicio separado del contexto de trabajo
3. **KV Cache optimization** para inferencia eficiente
4. **Extracción inteligente** de memorias durante compactación
5. **Retrieval basado en relevancia** sobre inyección completa

---

## Hallazgos Clave

### 1. Context Engineering: El Nuevo Paradigma

**Concepto:** Context engineering es la práctica de curar y mantener el conjunto óptimo de tokens durante la inferencia LLM, incluyendo toda la información que puede llegar allí más allá de los prompts.

**Insight crítico de Anthropic:**
- El contexto es un recurso finito con rendimientos marginales decrecientes
- "Context rot": a medida que aumentan los tokens, disminuye la capacidad de recordar
- Los LLMs tienen un "presupuesto de atención" limitado
- Arquitectura transformer crea n² relaciones pairwise para n tokens

**Implicación para shadow context:**
Las memorias no deben inyectarse completamente; deben filtrarse y comprimirse basándose en relevancia.

_Fuente: [Anthropic - Effective Context Engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) — sources/01_

---

### 2. Agent Memory como Servicio Separado

**Arquitectura Cloudflare Agent Memory:**
- Servicio gestionado con API opinada
- Arquitectura basada en retrieval (no filesystem crudo)
- Operaciones: `ingest`, `remember`, `recall`, `list`, `forget`

**Operaciones clave:**
```typescript
// Ingestar conversación completa
await profile.ingest(conversation, { sessionId });

// Recordar algo específico
await profile.remember({ content: "...", sessionId });

// Recuperar basado en consulta
const result = await profile.recall({ query, maxMemories: 10 });
```

**Ventajas de token efficiency:**
1. La recuperación de memoria no consume espacio de contexto
2. Respuestas sintetizadas vs volcados de memoria raw
3. Poda automática de memorias irrelevantes
4. Decaimiento temporal - memorias antiguas se desvanecen

_Fuente: [Cloudflare - Introducing Agent Memory](https://blog.cloudflare.com/introducing-agent-memory/) — sources/02_

---

### 3. ShadowKV: Optimización de KV Cache

**Paper de ByteDance (arXiv:2410.21465):**
Sistema de inferencia de alto throughput para LLMs de largo contexto.

**Técnica core:**
1. **Low-rank key cache** - Representaciones clave comprimidas
2. **Offloaded value cache** - Valores en jerarquía memoria CPU/GPU
3. **Sparse KV reconstruction** - Reconstruye solo pares KV necesarios on-the-fly

**Resultados:**
- 6x lotes más grandes soportados
- 3.04x boost de throughput en A100
- Sin sacrificio de precisión

**Aplicación a shadow context:**
Principio de representación sparse: almacenar información comprimida/relevante, reconstruir contexto completo solo cuando sea necesario.

_Fuente: [ShadowKV Paper](https://arxiv.org/abs/2410.21465) — sources/03_

---

### 4. Contextual Retrieval: Mejora de RAG

**Método de Anthropic:**
Técnica que dramatically mejora el paso de retrieval en RAG.

**Sub-técnicas:**
1. **Contextual Embeddings** - Agregar contexto a chunks antes de embedding
2. **Contextual BM25** - Agregar contexto a chunks antes de matching léxico

**Resultados:**
- 49% reducción en fallos de retrieval (sin reranking)
- 67% reducción con reranking

**Insight para memory injection:**
Cuando extraes memorias de conversaciones, preservar el contexto original (intención del usuario, tarea) hace que las memorias sean más recuperables y útiles.

_Fuente: [Anthropic - Contextual Retrieval](https://www.anthropic.com/news/contextual-retrieval) — sources/04_

---

### 5. Descomposición de RAG en Sub-preguntas

**Patrón de LangChain:**
Transformación de consultas para mejorar retrieval robusto.

**Técnicas:**
1. **Query expansion** - Descomponer en sub-preguntas más específicas
2. **Query rewriting** - Reformular preguntas mal planteadas
3. **Query compression** - Comprimir historial de chat

**Ejemplo:**
```
"P¿quién ganó campeonato más reciente, Red Sox o Patriots?"
→ "¿Cuándo fue la última vez que Red Sox ganó?"
→ "¿Cuándo fue la última vez que Patriots ganó?"
```

**Aplicación a shadow context:**
Múltiples consultas enfocadas SON MÁS eficientes que un volcado de contexto grande.

_Fuente: [LangChain - Deconstructing RAG](https://www.langchain.com/blog/deconstructing-rag) — sources/05_

---

### 6. Long Context vs RAG: Trade-offs

**Análisis comparativo:**

| Aspecto | RAG | Long Context |
|---------|-----|--------------|
| Velocidad | Rápido (indexación eficiente) | Lento (procesa todo) |
| Precisión | Alta (inclusión selectiva) | Media (context rot) |
| Costo | Bajo (solo tokens relevantes) | Alto (todos los tokens) |
| Escalabilidad | Ilimitada | Limitada por ventana |
| Comprensión | Fragmentada | Holística |

**Enfoque híbrido recomendado:**
1. Usar RAG para retrieval inicial
2. Pasar contexto recuperado + query a modelo de largo contexto
3. Dejar que el modelo razon sobre contexto enfocado y relevante

_Fuente: [Louis Bouchard - Long Context vs RAG](https://www.louisbouchard.ai/long-context-vs-rag/) — sources/06_

---

### 7. AWS AgentCore Memory

**Arquitectura de dos niveles:**

**Short-Term Working Memory:**
- Contexto dentro de sesión
- Captura conversación inmediata
- Extracción automática de información saliente

**Long-Term Intelligent Memory:**
- Persistente entre sesiones
- Almacena hechos, preferencias, resúmenes
- Recuperación consciente del tiempo

**Características de token efficiency:**
1. Extracción inteligente - Solo almacenar información importante
2. Scoring de importancia - Priorizar memorias de alto valor
3. Decaimiento temporal - Memorias antiguas se vuelven menos prominentes
4. Deduplicación - Fusionar memorias similares

_Fuente: [AWS - AgentCore Memory](https://aws.amazon.com/blogs/machine-learning/amazon-bedrock-agentcore-memory-building-context-aware-agents/) — sources/07_

---

### 8. Agent Memory vs Context Engineering

**Distinción fundamental (Augment Code):**

| Concepto | Definición | Persistencia |
|----------|------------|--------------|
| Agent Memory | Almacenamiento externo que sobrevive sesiones | Días, semanas, meses |
| Context Engineering | Disciplina de seleccionar, comprimir e inyectar memoria | Sesión actual |

**Tres capas de persistencia:**
1. **Context Files** - Conocimiento estático del equipo (CLAUDE.md, AGENTS.md)
2. **Agent Memory** - Decisiones aprendidas en sesiones
3. **Living Specs** - Estado evolutivo de features

**Estrategias de token efficiency:**
- Compresión antes de almacenar
- Extracción de solo hechos clave
- Scoring de importancia
- Filtrado por relevancia a tarea

_Fuente: [Augment Code - Agent Memory vs Context Engineering](https://www.augmentcode.com/guides/agent-memory-vs-context-engineering) — sources/08_

---

### 9. Dimensiones de Context Engineering

**Cinco dimensiones (Galileo AI):**

1. **Context Composition** - Qué tipos de información incluir
2. **Context Compression** - Reducir tokens preservando significado
3. **Context Scheduling** - Cuándo inyectar información
4. **Context Eviction** - Qué remover
5. **Context Isolation** - Separar concerns

**Técnicas de inyección de memoria:**
- Task-Relevant: Solo memorias relacionadas con tarea actual
- Temporal: Recientes primero, luego antiguas si es necesario
- Importance-Based: Priorizar por score de importancia
- Hybrid: Combinar múltiples estrategias

**Patrón de implementación:**
```python
def assemble_context(current_task, memories, max_tokens):
    # 1. Obtener memorias relevantes a tarea
    relevant = retrieve_relevant(current_task, memories)
    
    # 2. Ordenar por importancia y recencia
    sorted_mems = sort_by_importance(relevant)
    
    # 3. Aplicar presupuesto de tokens
    within_budget = apply_token_budget(sorted_mems, max_tokens)
    
    # 4. Formatear para inyección
    return format_for_context(within_budget)
```

_Fuente: [Galileo AI - Context Engineering for Agents](https://galileo.ai/blog/context-engineering-for-agents) — sources/09_

---

## Arquitectura Propuesta: Shadow Context Token-Efficient

Basado en los hallazgos, propongo la siguiente arquitectura:

### Componentes Principales

```
┌─────────────────────────────────────────────────────────────────┐
│                    SHADOW CONTEXT SYSTEM                        │
├─────────────────────────────────────────────────────────────────┤
│  1. EXTRACTION PIPELINE                                         │
│     ┌──────────┐    ┌──────────┐    ┌──────────┐               │
│     │Conversation│ → │Compressor│ → │ Importance│ → Memory DB │
│     │  History   │    │          │    │ Scorer   │               │
│     └──────────┘    └──────────┘    └──────────┘               │
├─────────────────────────────────────────────────────────────────┤
│  2. MEMORY STORE                                                │
│     • Vector embeddings (búsqueda semántica)                   │
│     • Metadata (timestamps, importance, task_type)             │
│     • Hierarchical (facts → insights → principles)             │
├─────────────────────────────────────────────────────────────────┤
│  3. RETRIEVAL ENGINE                                            │
│     • Query decomposition (sub-questions)                      │
│     • Semantic + keyword hybrid search                         │
│     • Temporal decay scoring                                    │
│     • Task-relevance filtering                                  │
├─────────────────────────────────────────────────────────────────┤
│  4. CONTEXT ASSEMBLER                                           │
│     • Token budget management                                   │
│     • Priority-based injection                                  │
│     • Boundary placement (start/end for critical info)         │
│     • Format optimization                                       │
└─────────────────────────────────────────────────────────────────┘
```

### Estrategias de Token Efficiency

1. **Extracción durante compactación** (como Cloudflare)
2. **Importance scoring automático** (como AWS AgentCore)
3. **Recuperación selectiva basada en tarea** (como Contextual Retrieval)
4. **Compresión jerárquica** (facts → insights → principles)
5. **Decaimiento temporal** (memorias antiguas se resumen más)
6. **KV Cache optimization** (como ShadowKV para inferencia)

### Flujo de Trabajo

```
Usuario pide algo
    ↓
Sistema identifica contexto de tarea
    ↓
Consulta sombra (shadow query) a memory store
    ↓
Retrieval engine busca memorias relevantes
    ↓
Context assembler aplica token budget
    ↓
Memorias inyectadas en contexto (boundary placement)
    ↓
Agent procesa con contexto enriquecido
    ↓
Al finalizar: compaction → extracción → almacenamiento
```

---

## Conclusiones

1. **El término "shadow context"** se refiere arquitectónicamente a un contexto separado del working memory que se consulta selectivamente.

2. **Token efficiency** se logra mediante:
   - Extracción selectiva (no almacenar todo)
   - Retrieval inteligente (no inyectar todo)
   - Compresión jerárquica (representar más con menos)
   - Scoring de importancia (priorizar lo que importa)

3. **Para OpenCode específicamente**, el sistema debería:
   - Extraer trazas de memoria durante la compactación de contexto
   - Almacenar en base de datos vectorial con metadata
   - Recuperar basado en query decomposition de la task actual
   - Inyectar con boundary placement (inicio/fin para info crítica)

4. **Implementación práctica**:
   - Usar estructura similar a Cloudflare Agent Memory
   - Combinar con técnicas de Contextual Retrieval de Anthropic
   - Aplicar importance scoring de AWS AgentCore
   - Usar temporal decay para mantener relevancia

---

## Tabla de Fuentes

| # | Fuente | URL | Credibilidad |
|---|--------|-----|--------------|
| 1 | Anthropic - Context Engineering | anthropic.com | Alta |
| 2 | Cloudflare - Agent Memory | cloudflare.com | Alta |
| 3 | ShadowKV Paper | arxiv.org | Alta (peer-reviewed) |
| 4 | Anthropic - Contextual Retrieval | anthropic.com | Alta |
| 5 | LangChain - Deconstructing RAG | langchain.com | Alta |
| 6 | Louis Bouchard - Long Context vs RAG | louisbouchard.ai | Media-Alta |
| 7 | AWS - AgentCore Memory | aws.amazon.com | Alta |
| 8 | Augment Code - Memory vs Context Eng | augmentcode.com | Media-Alta |
| 9 | Galileo AI - Context Engineering | galileo.ai | Media-Alta |

---

## Consensos

- **El contexto es finito** - todos los autores coinciden en que hay que curar cuidadosamente
- **Externalizar memoria** - consensus en separar almacenamiento de working context
- **Importance scoring** - Priorización basada en relevancia es esencial
- **Temporal decay** - Información antigua debe resumirse o descartarse
- **Hybrid approaches** - RAG + long context es mejor que cualquiera solo

## Vistas en Conflicto

- **Full history vs Summary**: Algunos prefieren mantener history completa, otros prefieren solo summaries
- **Automatic vs Manual curation**: Balance entre extracción automática y revisión humana
- **Structured vs Unstructured**: Trade-off entre parsing eficiente y riqueza semántica
