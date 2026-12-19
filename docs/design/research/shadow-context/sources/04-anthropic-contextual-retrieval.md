# Introducing Contextual Retrieval

- **URL:** https://www.anthropic.com/news/contextual-retrieval
- **Retrieved:** 2025-06-19
- **Author:** Anthropic

---

## Core Problem

Traditional RAG removes context when encoding information, causing retrieval failures.

## Solution: Contextual Retrieval

Two sub-techniques:
1. **Contextual Embeddings** - Add context to chunks before embedding
2. **Contextual BM25** - Add context to chunks before lexical matching

### Results
- 49% reduction in failed retrievals (without reranking)
- 67% reduction with reranking

## Prompt Caching Integration

For knowledge bases < 200K tokens (~500 pages):
- Can include entire knowledge base in prompt
- Prompt caching reduces latency by >2x
- Costs reduced by up to 90%

## RAG Architecture

Steps:
1. Break knowledge base into chunks (few hundred tokens)
2. Create TF-IDF encodings and semantic embeddings
3. Use BM25 for exact matches
4. Use embeddings for semantic similarity
5. Combine results using rank fusion
6. Add top-K chunks to prompt

## Context Engineering Insight

Key insight for shadow context: **Adding document context BEFORE chunking preserves information that would otherwise be lost**.

This is directly relevant to memory injection - when extracting memories from conversations, preserving the original context (user intent, task, etc.) makes memories more retrievable and useful.

## Techniques for Token Efficiency

1. **Contextual prefix**: Add document/context info to each chunk
2. **Prompt caching**: Cache repeated context portions
3. **Hierarchical retrieval**: First BM25, then embeddings, then reranking
4. **Chunk optimization**: Balance chunk size vs retrieval accuracy
