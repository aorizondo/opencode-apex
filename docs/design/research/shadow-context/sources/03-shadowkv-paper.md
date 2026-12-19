# ShadowKV: KV Cache in Shadows for High-Throughput Long-Context LLM Inference

- **URL:** https://arxiv.org/abs/2410.21465
- **Retrieved:** 2025-06-19
- **Authors:** Hanshi Sun et al. (ByteDance Seed)
- **Published:** Oct 28, 2024

---

## Problem Statement

Long-context LLM inference faces two major challenges:
1. **Memory footprint**: KV cache expands with sequence length
2. **Decoding latency**: Need to access full KV cache for each token generation

Result: Low throughput when serving long-context LLMs.

## ShadowKV Solution

A high-throughput inference system that:

### Core Technique
1. **Low-rank key cache**: Stores compressed key representations
2. **Offloaded value cache**: Moves values to CPU/GPU memory hierarchy
3. **Sparse KV reconstruction**: Reconstructs only necessary KV pairs on-the-fly

### Key Innovation

Unlike previous dynamic sparse attention methods, ShadowKV:
- DOES sufficiently reduce GPU memory consumption
- DOES NOT introduce significant decoding latency
- Uses accurate KV selection strategy for minimal reconstruction

## Performance Results

Tested on:
- Benchmarks: RULER, LongBench, Needle In A Haystack
- Models: Llama-3.1-8B, Llama-3-8B-1M, GLM-4-9B-1M, Yi-9B-200K, Phi-3-Mini-128K, Qwen2-7B-128K

### Results
- **6x larger batch sizes** supported
- **3.04x throughput boost** on A100 GPU
- No accuracy sacrifice
- Even surpasses "infinite batch size with infinite GPU memory" theoretical limit

## Relevance to Shadow Context Token Efficiency

While ShadowKV focuses on KV cache optimization at the inference level, the principles apply to shadow context systems:

1. **Sparse representation**: Store compressed/pertinent information, reconstruct full context only when needed
2. **Offloading**: Move less-relevant context to cheaper storage
3. **On-demand reconstruction**: Reconstruct minimal necessary context for current task

## Related Papers

- Locret: Eviction with trained retaining heads
- DuoAttention: Retrieval and streaming heads
- TidalDecode: Position persistent sparse attention
- RetrievalAttention: Vector retrieval for acceleration
- Head-level KV cache compression with retrieval and reasoning
