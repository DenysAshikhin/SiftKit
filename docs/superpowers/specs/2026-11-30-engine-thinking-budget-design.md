# Engine-enforced thinking budget (exl3)

**Status:** design, approved direction 2026-11-30. This is part 1 of 3. Part 2 is template-exact chat-prompt counting, the passthrough pattern. Part 3 is block-based counting for `ToolOutputFitter` and summary chunking.

## Problem

On exl3, SiftKit enforces the thinking budget on the client side ([inference-client.ts:403-488](../../../src/llm-protocol/inference-client.ts)):

1. While the reply streams, the client estimates the thinking spent from its character count, using the *prompt* characters-per-token ratio (2.76 observed).
2. When the estimate passes the budget, the client cuts the stream.
3. It then sends a second request, the continuation, which carries the partial thinking and the budget message as a closed think block in `response_prefix`.

This has three costs:

- **Thinking is cut at about 68% of its budget.** Thinking is prose at about 4.0 characters per token, so a 2.76 ratio over-counts it about 1.46×. In run e4dee97b, turn 52 cut at about 7.4k real tokens against a budget of 11,263.
- **The continuation reads the spent thinking again.** That's about 7.5k extra prefill at turn 52, and the prompt grows past what the summary fit planned for. It was part of why turn 93 failed with "666 pages, only 665 available" (finding #5).
- **The usage of two physical requests is merged into one.** The logged cached and evaluated figures then describe neither request, which is how #5's gap was misread at first.

## What the engine already offers

The TabbyAPI fork SiftKit runs (`production-upstream`, which contains f1f2c85 "API: Support reasoning budget") reads two per-request fields:

- `reasoning_budget_tokens`: the engine counts the real token ids of the reasoning phase. When the count reaches the budget, it forces `message + </think>` into the output stream of the same request.
- `reasoning_budget_message`: the text it injects. It arrives as reasoning content, followed by the normal move to content.

The injection can land a few tokens late, because tokens already drafted ahead are emitted first (`chat_completion.py:930-944`).

## Design

### Request

`InferenceClient.buildChatRequest` resolves a reasoning budget only when all of these hold:
- the active backend is `exl3`;
- reasoning resolves to `on`;
- the budget is a finite number above 0.

This is the same gate as today's client-side cut.

- **Budget:** `options.reasoningBudgetTokens ?? activePreset.ReasoningBudget`.
- **Message:** `options.reasoningBudgetMessage || activePreset.ReasoningBudgetMessage || SIFT_DEFAULT_ENGINE_REASONING_BUDGET_MESSAGE`.

`InferenceRequestInput` gains `reasoningBudget?: { tokens: number; message: string }`. `InferenceRequestBuilder` emits:

```ts
reasoning_budget_tokens: tokens,
reasoning_budget_message: `\n\n${message}`, // separates the injected text from the cut-off thinking, as the continuation did
```

The llama.cpp backend stays unchanged: it enforces the budget from launch arguments. The two fields are request-body fields and are not rendered into the prompt, so prompt-prefix caching is unaffected.

### Response

The client makes one request and streams it to the end, so usage comes straight from that request.

`thinkingBudgetExhausted` is set when a budget was sent and the streamed reasoning, with trailing whitespace trimmed, ends with the trimmed budget message. The engine sends no separate flag. It is the only signal; reported reasoning-token counts aren't used, since exl3's reported counts are unreliable (2026-08-17 plan).

### Removed outright (no fallback)

| Artifact | Where |
|---|---|
| Stream gate, `thinkingBudgetTokens`, `earlyStopReason` assignment | `inference-client.ts:398-409, 484-488` |
| `continueAfterThinkingBudget`, `ThinkingBudgetContinuation`, the `continuation` parameter, merged usage | `inference-client.ts:151-158, 263-329, 363-366` |
| `THINKING_BUDGET_EARLY_STOP_REASON` | `types.ts:124` |
| `StreamStop.earlyStopReason`, the `client_early_stop` truncation and its label, the mock `earlyStopReason` | `types.ts:131-145`, `task-loop-support.ts:56-71`, `mock-response.ts:18,53` |
| `buildClosedThinkBlock` | `think-markers.ts:12-15` (`CLOSE_OPENED_THINK_BLOCK` stays; the terminal synthesizer uses it) |
| `resolveSpentThinkingTokens` and its test | `token-estimate.ts:20-38`, `tests/token-estimate-spent-thinking.test.ts` |
| `continuationMinTokens` (option, plumbing, `APPROVAL_VERDICT_CONTINUATION_MIN_TOKENS`) | `inference-client.ts:142`, `planner-protocol.ts:396,596,689,752,919,946`, `transcript-compactor.ts:360` |

`max_tokens` already caps thinking plus answer in a single request. The answer gets `maxTokens − spent thinking`, which is at least the output share the callers already reserve (compaction `R + O`, approval verdict `1024 + 512`). So no separate floor is needed. The few tokens the cut can land late come out of that share.

### Kept

These keep their meaning and are now sent to the engine:
- the preset fields `ReasoningBudget` and `ReasoningBudgetMessage`;
- the per-request `reasoningBudgetTokens` and `reasoningBudgetMessage`;
- the planner, compaction and approval budget messages.

Also kept: `NormalizedInferenceChatResponse.thinkingBudgetExhausted` and its uses in the transcript (`task-loop.ts:586,737`, `planner-protocol.ts:673`).

The `ReasoningBudget` help text in `dashboard/src/settings-sections.ts:167` currently says SiftKit stops the stream and continues with the budget message. It is reworded: the engine ends thinking at this many tokens by injecting the budget message.

## Effect on finding #5

The compaction summary becomes a single request of `prompt + max_tokens`, which is exactly what `fitSummaryGeneration` budgets. That removes the second request's extra thinking. What's left of the gap is the chat-template overhead, which part 2 handles.

## Testing

- **`tests/inference-client-thinking-budget.test.ts`, rewritten against the fake chat server:**
  - **exl3, reasoning on, preset budget:** the body carries `reasoning_budget_tokens` and `reasoning_budget_message` (with the `\n\n` prefix); exactly one request is sent; there's no `response_prefix`.
  - **Per-request overrides:** compaction and the approval verdict send their own budget and message instead of the preset's.
  - **No budget sent:** with reasoning off, on the llama backend, or with a budget of 0 or unset, both fields are absent.
  - **Detection:** reasoning that ends with the budget message sets `thinkingBudgetExhausted`; reasoning that doesn't, leaves it unset.
  - **Usage:** comes from the single request (`FAKE_PROMPT_USAGE.first` only).
- Tests of the deleted behaviour are removed or rewritten: the continuation floor, the remainder, gating on reported counts and the zero fallback. The `earlyStopReason` mock and truncation tests are updated to the remaining truncation kinds.
- **Live check (engine running):** send one exl3 request with a small budget (e.g. 64). Confirm the reasoning ends with the message and content follows in the same response. If the engine is down, report this as unverified.
- Run `npm run typecheck`, `npm run lint` and the full suite.
