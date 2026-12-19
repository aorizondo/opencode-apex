# Agents that remember: introducing Agent Memory

- **URL:** https://blog.cloudflare.com/introducing-agent-memory/
- **Retrieved:** 2025-06-19
- **Authors:** Tyson Trautmann, Rob Sutter (Cloudflare)
- **Published:** 2026-04-17

---

## Core Problem

Developers face a fundamental challenge: **getting the right information into context at the right time**.

Even with 1M+ token context windows, context rot remains unsolved. Two bad options emerge:
1. Keep everything in context → quality degrades
2. Aggressively prune → risk losing needed information

## Agent Memory Architecture

Cloudflare's Agent Memory is a **managed service** with:
- Opinionated API
- Retrieval-based architecture
- Extracts information from conversations
- Makes it available when needed WITHOUT filling context window

### Memory Operations

```typescript
// Profile - isolated memory store shared across sessions
const profile = await env.MEMORY.getProfile("my-project");

// Ingest - extract memories from conversation (called at compaction)
await profile.ingest([...conversation], { sessionId: "session-001" });

// Remember - store single memory explicitly (direct tool use by model)
await profile.remember({ content: "...", sessionId: "session-001" });

// Recall - runs full retrieval pipeline, returns synthesized answer
const result = await profile.recall({ query: "...", maxMemories: 10 });
```

### Key Design Decisions

1. **Retrieval-based vs filesystem access** - Tighter ingestion/retrieval pipelines superior to raw filesystem access
2. **Managed vs self-hosted** - Managed handles extraction and retrieval in background
3. **Constrained API vs raw access** - Opinionated API prevents token waste on storage/retrieval strategy

### Memory Types

- **Conversation memories**: Extracted from agent conversations
- **Explicit memories**: Stored directly by the model
- **Temporal reasoning**: Memories include timestamps for temporal logic
- **Supersession**: Newer memories can supersede older ones

### Benchmarks Mentioned

- LongMemEval
- LoCoMo  
- BEAM

### Technical Implementation

Uses:
- Vectorize (vector database)
- R2 (object storage)
- Workers AI (embedding generation)
- Porter stemming (text processing)

## Token Efficiency Benefits

1. Memory retrieval doesn't consume context window space
2. Synthesized answers vs raw memory dumps
3. Automatic pruning of irrelevant memories
4. Temporal decay - older less relevant memories fade

## Integration with OpenCode

The article mentions OpenCode integration, suggesting this architecture is relevant for coding agent memory systems.
