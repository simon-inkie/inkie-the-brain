---
title: "Use Gemini 2.5 Flash for the permission-classifier hot path"
date: 2026-05-09
tags: [decisions, classifier, latency, cost]
type: decision
---

# Gemini 2.5 Flash for stage 1 + 2

Decided: stage 1 (fast LLM, plain-text ALLOW/BLOCK) and stage 2 (thinking LLM, JSON output with reasoning) both default to `google/gemini-2.5-flash`. Either stage can be swapped to a different provider via config — Anthropic, OpenAI, Ollama for self-hosted — but the shipped default is all-Gemini.

## Example evaluation

These figures are synthetic examples for the installation test fixture. They
do not describe measured performance, usage, or pricing.

- Example latency: 600 ms for stage 1 and 3 seconds for stage 2.
- Example workload: 100 classifications, with 20 handled by static rules.
- Evaluate a local provider separately if you need to run offline.
