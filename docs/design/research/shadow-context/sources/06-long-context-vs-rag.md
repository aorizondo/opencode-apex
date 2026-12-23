# Long Context Models Explained: Do We Still Need RAG?

- **URL:** https://www.louisbouchard.ai/long-context-vs-rag/
- **Retrieved:** 2025-06-19
- **Author:** Louis-François Bouchard

---

## Context Window Evolution

- GPT-4 (March 2023): 8K tokens
- GPT-4o-mini (July 2024): 128K tokens
- Llama 3.1: 128K tokens
- Gemini 1.5 Pro: 2M tokens (~3,000 pages)

## RAG vs Long Context: Key Trade-offs

### RAG Advantages
1. **Speed**: Efficient database indexing
2. **Accuracy**: Selective inclusion of relevant info
3. **Cost**: Only process relevant tokens
4. **Scalability**: Handles unlimited document collections

### Long Context Advantages
1. **Holistic understanding**: Model sees full picture
2. **Simpler architecture**: No retrieval pipeline needed
3. **Multi-document reasoning**: Cross-references within context
4. **Good for code**: Full repository visibility

### Long Context Disadvantages
1. **Context rot**: Attention degrades with more tokens
2. **Cost**: All tokens processed (expensive)
3. **Speed**: Processing time scales with context length
4. **Lost in middle**: Middle content often ignored

## Hybrid Approach (Recommended)

For production systems:
1. Use RAG for initial retrieval
2. Pass retrieved context + query to long-context model
3. Let model reason over focused, relevant context

## Token Efficiency Principles

1. **Relevance filtering**: Only include what's needed
2. **Hierarchical summarization**: Compress before including
3. **Temporal decay**: Older information gets compressed more
4. **Task-specific curation**: Different tasks need different context

## Application to Shadow Context

Your shadow context system should:
1. Store memories externally (like RAG)
2. Retrieve relevant memories based on current task
3. Optionally use long-context model for reasoning over retrieved memories
4. Balance comprehensiveness vs token efficiency
