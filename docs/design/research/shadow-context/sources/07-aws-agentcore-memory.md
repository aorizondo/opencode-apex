# Amazon Bedrock AgentCore Memory: Building context-aware agents

- **URL:** https://aws.amazon.com/blogs/machine-learning/amazon-bedrock-agentcore-memory-building-context-aware-agents/
- **Retrieved:** 2025-06-19
- **Authors:** Akarsha Sehwag, Dani Mitchell, Gopikrishnan Anilkumar, Mani Khanuja, Noor Randhawa

---

## The Memory Problem in AI Agents

### Key Challenges
1. **Context window constraints** - Limited capacity to process conversation history
2. **State management complexity** - Custom solutions reinvented across projects
3. **Memory recall challenges** - Storing raw data isn't enough
4. **Persistence without intelligence** - Storage vs intelligent memory formation

## AgentCore Memory Architecture

### Two-tier Memory System

#### Short-Term Working Memory
- Within-session context
- Captures immediate conversation
- Automatic extraction of salient information

#### Long-Term Intelligent Memory
- Persistent across sessions
- Stores facts, preferences, summaries
- Temporal-aware retrieval

### Memory Strategy Types

1. **ExtractionStrategy** - Extract facts from conversations
2. **SummarizationStrategy** - Create summaries
3. **CustomStrategy** - User-defined processing

### Retrieval Strategies

1. **SemanticSearch** - Vector similarity
2. **RecencyBased** - Time-decay ranking
3. **Hybrid** - Combined scoring

## Key Features

### Automatic Memory Formation
```python
# Automatic extraction during conversation
memory.process_conversation(conversation_id, messages)
```

### Manual Memory Storage
```python
# Explicit memory creation
memory.create_memory(
    content="User prefers dark mode",
    strategy_id="user-preferences"
)
```

### Contextual Retrieval
```python
# Retrieve relevant memories for current context
memories = memory.retrieve_memories(
    query=current_context,
    filters={"importance": "high"},
    top_k=10
)
```

## Token Efficiency Features

1. **Intelligent extraction** - Only store important information
2. **Importance scoring** - Prioritize high-value memories
3. **Temporal decay** - Older memories become less prominent
4. **Deduplication** - Merge similar memories

## Integration Patterns

- Direct API integration
- Lambda function triggers
- Step Functions orchestration

## Relevance to Shadow Context

1. **Automatic extraction** - Memory formed during compaction
2. **Tiered storage** - Working vs long-term memory
3. **Importance-based retrieval** - Token-efficient injection
4. **Temporal awareness** - Recent memories prioritized
