# Effective context engineering for AI agents

- **URL:** https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- **Retrieved:** 2025-06-19
- **Author:** Anthropic Engineering

---

## Key Concepts

### Context Engineering vs Prompt Engineering

**Context engineering** is the evolution of prompt engineering. While prompt engineering focuses on writing effective prompts, context engineering encompasses the entire strategy for curating and maintaining the optimal set of tokens during LLM inference.

Key insight: **Context is a finite resource with diminishing marginal returns.** 

### Context Rot

- As tokens in the context window increase, model's ability to accurately recall information decreases
- This emerges across ALL models (some degrade more gracefully than others)
- LLMs have a limited "attention budget" - every new token depletes this budget
- Root cause: Transformer architecture creates n² pairwise relationships for n tokens

### Attention Scarcity

From transformer architecture constraints:
- Every token attends to every other token across entire context
- As context length increases, ability to capture pairwise relationships gets stretched thin
- Models have less experience with context-wide dependencies (training data has shorter sequences)
- Position encoding interpolation helps but introduces degradation

### Key Strategies for Context Engineering

1. **Tool-use design** - Tools should be scoped to return focused, relevant results
2. **Memory systems** - Explicit vs implicit (in-context) memory tradeoffs
3. **Context compaction** - Summarization and selective pruning
4. **Information hierarchy** - Most important information should be at boundaries (beginning/end)

### Working Memory vs Long-term Memory

Anthropic distinguishes:
- **Working memory**: Current task context (system prompt, conversation history, tool results)
- **Long-term memory**: Persistent information across sessions (stored externally, retrieved as needed)

### Context Window Management

Best practices:
- Place most important instructions at the START and END of context
- Use clear delimiters and structure
- Remove irrelevant information proactively
- Consider "lost in the middle" phenomenon
