# Agent Memory vs. Context Engineering: What Persists Between Sessions

- **URL:** https://www.augmentcode.com/guides/agent-memory-vs-context-engineering
- **Retrieved:** 2025-06-19
- **Author:** Paula Hingel (Augment Code)

---

## Core Distinction

**Agent memory** = External storage that survives session boundaries
**Context engineering** = What gets loaded into the model's finite context window

Both are required, solve different problems.

## Three Persistence Layers

### 1. Context Files (Static, Team-wide)
- Shared conventions and rules
- Model-agnostic configurations
- Example: CLAUDE.md, AGENTS.md

### 2. Agent Memory (Session-learned, Auto-captured)
- Decisions made during sessions
- Auto-captured with human curation
- Persists across days/weeks/months

### 3. Living Specs (Evolving Feature State)
- Auto-update as agents work
- Propagate changes to all active agents
- No manual synchronization needed

## Memory Architecture Patterns

### Structured vs Unstructured

```markdown
## Structured (YAML/JSON)
user_preferences:
  theme: dark
  language: en
  
## Unstructured (Natural language)
"The user always prefers dark mode and speaks English."
```

Structured = faster parsing, lower token cost
Unstructured = richer context, better reasoning

### Summary vs Full History

**Full history**: Complete conversation logs
- Pros: No information loss
- Cons: Context window waste, retrieval overhead

**Summary**: Compressed representations
- Pros: Token-efficient
- Cons: Potential information loss

**Hybrid**: Summary + selective full-history injection
- Best of both worlds
- Requires careful curation

## Token Efficiency Strategies

### 1. Compression Techniques
- Summarization before storage
- Extraction of key facts only
- Deduplication of similar memories

### 2. Retrieval Optimization
- Importance scoring
- Recency weighting
- Task-relevance filtering

### 3. Context Window Management
- Prioritize critical memories at boundaries
- Use middle for less critical info
- Apply "lost in middle" awareness

## The Context Rot Problem

From Anthropic research:
- More tokens in context = decreased recall accuracy
- Every token depletes attention budget
- n² pairwise relationships stretch thin

Solution: **Selective injection** over exhaustive loading

## Implementation Recommendations

1. **External memory store** (database, vector store)
2. **Extraction pipeline** (conversation → memories)
3. **Importance scoring** (relevance, recency, frequency)
4. **Retrieval API** (query → relevant memories)
5. **Context assembly** (memories → context window)
