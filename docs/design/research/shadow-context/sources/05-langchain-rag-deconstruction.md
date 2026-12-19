# Deconstructing RAG

- **URL:** https://www.langchain.com/blog/deconstructing-rag
- **Retrieved:** 2025-06-19
- **Author:** LangChain Team

---

## Key Concept: RAG as LLM Operating System

Karpathy's analogy: LLMs are the kernel of a new operating system.
- Context window = RAM
- Data sources = Files
- Retrieval = File access

## Query Transformation Strategies

### 1. Query Expansion (Sub-question Decomposition)

Example: "Who won a championship more recently, Red Sox or Patriots?"
Decomposes into:
- "When was the last time Red Sox won?"
- "When was the last time Patriots won?"

**Token Efficiency Insight**: Multiple focused queries are MORE efficient than one large context dump.

### 2. Query Rewriting

Rewrite poorly framed questions to improve retrieval.

### 3. Query Compression

Compress chat history into final question for retrieval.

## Routing

Route queries to appropriate data sources based on content.

## Query Construction

Convert natural language to structured queries (SQL, Cypher, etc.).

## Relevance to Shadow Context

1. **Sub-question decomposition** → Break user intent into focused retrieval queries
2. **Query rewriting** → Transform vague requests into precise memory lookups
3. **Context compression** → Summarize history before memory injection

## Advanced RAG Patterns

- **Multi-query retriever**: Generate sub-questions, retrieve, return unique union
- **RAG fusion**: Rank documents from multiple sub-question retrievals
- **Step-back prompting**: Generate higher-level questions for grounding
