# Deep Dive into Context Engineering for Agents

- **URL:** https://galileo.ai/blog/context-engineering-for-agents
- **Retrieved:** 2025-06-19
- **Author:** Galileo AI

---

## Context Engineering Overview

What goes into the context window determines agent behavior.

### Key Principles

1. **Instructions** - System prompts, tool definitions
2. **State** - Current task state, environment
3. **History** - Past interactions, decisions
4. **Retrieval** - External knowledge pulled in

## The 5 Key Dimensions

### 1. Context Composition
What information types are included:
- System instructions
- Tool definitions
- User input
- Conversation history
- Retrieved documents
- Agent state

### 2. Context Compression
Reducing token count while preserving meaning:
- Summarization
- Extraction of key facts
- Removal of redundancy
- Information hierarchy

### 3. Context Scheduling
When information is injected:
- Pre-fill (system prompt)
- Per-turn (user input)
- Post-tool (tool results)
- On-demand (retrieval)

### 4. Context Eviction
What gets removed:
- Oldest messages
- Least relevant content
- Redundant information
- Outdated state

### 5. Context Isolation
Separating concerns:
- Working memory vs long-term
- Task-specific vs general
- User data vs system data

## Token Efficiency Techniques

### Summarization Chains
```
Full history → Summary → Inject into context
```

### Selective Injection
```
All memories → Filter by relevance → Inject top-K
```

### Hierarchical Compression
```
Raw data → Facts → Insights → Principles
```

## Memory Injection Strategies

### 1. Task-Relevant Injection
Only inject memories related to current task

### 2. Temporal Injection
Inject recent memories first, then older if needed

### 3. Importance-Based Injection
Prioritize memories by importance score

### 4. Hybrid Injection
Combine multiple strategies

## Implementation Pattern

```python
def assemble_context(current_task, memories, max_tokens):
    # 1. Get task-relevant memories
    relevant = retrieve_relevant(current_task, memories)
    
    # 2. Sort by importance and recency
    sorted_mems = sort_by_importance(relevant)
    
    # 3. Apply token budget
    within_budget = apply_token_budget(sorted_mems, max_tokens)
    
    # 4. Format for injection
    return format_for_context(within_budget)
```

## Context Rot Mitigation

1. **Regular compaction** - Summarize when context gets large
2. **Selective loading** - Only load what's needed
3. **Quality over quantity** - Fewer, better memories
4. **Periodic cleanup** - Remove outdated information

## Multi-Agent Context

For systems with multiple agents:
- Shared long-term memory
- Agent-specific working memory
- Message passing for coordination
- Context synchronization protocols
