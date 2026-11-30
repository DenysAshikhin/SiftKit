# Template-exact chat-prompt counting

**Status:** design, 2026-11-30, direction approved (option 1). This is part 2 of 3. Part 1 (the engine thinking budget) is done in d22e1543. Part 3 covers chunked counting for `ToolOutputFitter`, summary chunking, the summary planner and the compactor's elision loop.

## Problem

Repo-search counts each prompt from a hand-made ChatML render (`src/repo-search/wire-prompt.ts`). The engine instead applies the model's Jinja chat template (`chat_template.jinja`), which adds:
- a reasoning-effort line;
- the tool-use preamble and the `<IMPORTANT>` block;
- spaced `tojson` tool schemas;
- a `<think></think>` wrapper on every assistant turn;
- XML tool calls and `<tool_response>` wrappers.

Run e4dee97b measured the effect: the engine counts about 690 tokens plus about 3.5 per message more than SiftKit does, which is 1,109 at 117 messages. That is more than the whole 1,024-token compaction margin, and it was one of the reasons the run failed with "666 pages, only 665 available".

The passthrough route ([passthrough-chat-prompt.ts](../../../src/status-server/passthrough-chat-prompt.ts)) already counts the right way:
- **Exact base:** it sends the messages to `/v1/token/encode` along with `chat_template_kwargs` (tools included). TabbyAPI renders them through the real template; see `endpoints/core/router.py:625-671` in the fork.
- **Cheap tail:** messages added since the last exact count are counted as plain text, plus `PASSTHROUGH_MESSAGE_DRIFT_TOKENS = 32` per message.
- **Exact recount:** done whenever that allowance could reach the limit.

## Design

### One counter for chat prompts

There will be one new module, `src/providers/chat-prompt-tokens.ts`, and it becomes the only place that counts a chat prompt:

```ts
export const CHAT_MESSAGE_DRIFT_TOKENS = 32; // moved from passthrough-chat-prompt.ts
export type ChatPromptCount = {
  /** Exact base plus plain-text tail; the tail can undercount by at most `driftTokens`. */
  tokenCount: number;
  driftTokens: number;
  imageTokens: number;
  /** Plain text of every message plus the tool schemas: progress size and the estimate's input. */
  plainText: string;
  tokenization: InferenceTokenCountResult | null;
  ok: boolean;
};
export async function countChatPromptTokens(counter: PromptTokenCounter, request: {
  target: TokenEncodeTarget;
  model: string;
  messages: readonly <message shape both callers satisfy>[];
  tools: readonly JsonObject[];
  templateKwargs: JsonObject;
  limitTokens: number;
}): Promise<ChatPromptCount>;
```

It carries over passthrough's segment rules unchanged:
- the per-message plain text;
- reasoning counted only after the last user message;
- images removed from the exact body and given a flat `SIFT_IMAGE_TOKEN_ESTIMATE` each;
- a context key of `[model, tools, templateKwargs]`;
- an exact body of `{ text: messages, chat_template_kwargs: { ...templateKwargs, tools } }`, with `tools` only when non-empty.

Each caller decides what to do when tokenization fails:
- **Passthrough** throws, as it does today.
- **Repo-search** falls back to `estimateTokenCount(config, plainText)` with source `estimate`, as it does today.
- **No config / `useEstimatedTokensOnly`:** estimate only, with no engine call.

### One builder for template settings

The thinking-related template settings (enable thinking, preserve thinking, reasoning effort) are built in two places today: `InferenceRequestBuilder.build` and passthrough's `buildThinkingKwargs`. They are replaced by two exported functions in `src/llm-protocol/inference-request-builder.ts`:

```ts
export function resolveThinkingPolicy(preset: ModelRuntimePreset, reasoningOverride: 'on' | 'off' | undefined): InferenceThinkingPolicy;
export function buildChatTemplateKwargs(thinking: InferenceThinkingPolicy): InferenceChatTemplateKwargs;
```

Their users:
- `InferenceClient.buildChatRequest` uses `resolveThinkingPolicy`.
- `InferenceRequestBuilder.build` uses `buildChatTemplateKwargs`.
- Passthrough uses `buildChatTemplateKwargs(resolveThinkingPolicy(preset, undefined))`, which produces the same output as today.
- Repo-search counting uses `buildChatTemplateKwargs(resolveThinkingPolicy(activePreset, thinkingEnabled ? 'on' : 'off'))`, the same input the planner request uses.

`buildThinkingKwargs` is deleted.

### Repo-search uses it

The three counting sites count the messages that are actually sent: `serializeProtocolMessages(messages, reasoningContentEnabled)` plus the request's tools. They are:
- `PromptPreparer` (preflight, keeping its long-lived counter);
- `TranscriptCompactor.fitSummaryGeneration` (history plus the instruction message, tools from `compactionRequestShape`);
- `TerminalSynthesizer`.

The signatures change:
- `preflightPlannerPromptBudget` and `countPlannerPromptTokens` take `{ config, messages, tools, thinkingEnabled, maxPromptTokens, promptTokenCounter? }` instead of a `WirePrompt`.
- `promptChars` becomes `plainText.length`.

`promptTokenCount` stays as `tokenCount`, not `tokenCount + drift`. That's safe because the counter already recounts exactly whenever `tokenCount + drift` could reach the limit, so any overflow or compaction decision is made on an exact count. Adding the allowance would only inflate the exploration deadline and shrink generation room by up to 32 per message.

### Removed outright

- `src/repo-search/wire-prompt.ts`: `renderWirePrompt`, `WirePrompt`, `WIRE_GENERATION_PROMPT` and the ChatML code-point constants.
- `tests/wire-prompt.test.ts`.
- `WIRE_SEGMENT_DRIFT_TOKENS`, `countWirePromptTokens`.
- passthrough's `messagePlainText`, `promptSegments`, `PASSTHROUGH_MESSAGE_DRIFT_TOKENS` and `countPassthroughPromptTokens`. Passthrough calls the shared module directly and adds `driftTokens + imageTokens` itself, as it does today.

### What stays approximate

- **Generation prompt:** the encode endpoint renders with `add_generation_prompt: false`, so the trailing `<|im_start|>assistant\n<think>\n` (about 5 tokens) is not counted. Neither is the terminal synthesizer's `CLOSE_OPENED_THINK_BLOCK` response prefix.
- **Template settings:** TabbyAPI's chat path also merges in the model's `template_vars_default/force` and `PRESERVE_REASONING_VARS`, which the encode endpoint doesn't apply. SiftKit sends `preserve_thinking` itself whenever the preset keeps thinking, and the Qwen template treats an unset value as `true`.

All of this is covered by `COMPACTION_WINDOW_MARGIN_TOKENS` (1,024, now mostly page rounding and draft look-ahead).

## Testing

All tests run against the in-process engine, which renders messages with `renderFakeChatTemplate` and counts with `tokenizeCharsPerToken`.

- **New `tests/chat-prompt-tokens.test.ts`:**
  - the first count sends the message body with `chat_template_kwargs` including tools, and matches the fake template's count;
  - a second count that adds two messages tokenizes only their plain text, and reports `driftTokens = 2 × 32`;
  - a count whose allowance would reach `limitTokens` is recounted exactly (`driftTokens = 0`);
  - images are removed from the exact body and counted as the flat allowance;
  - a failed tokenization returns `ok: false` with the plain text.
- **`tests/repo-search-prompt-preflight.test.ts`:** rewritten against messages and tools:
  - the preflight's exact count equals the fake template's count (template overhead now included);
  - repeated preflights reuse the counter;
  - an unreachable engine falls back to the estimate.
- **Passthrough:** the existing tests pass unchanged, apart from imports and the renamed constant.
- **Compactor and terminal synthesizer:** `fitSummaryGeneration` counts the history and instruction as messages, with no `renderWirePrompt`.
- **Recalibration:** tests calibrated to the wire render's estimate (e.g. `tests/repo-agent-exploration-limits.test.ts`, `tests/helpers/sized-read-file.ts`) are recalibrated to the new plain-text estimate. They keep their intent and are not weakened.
- Run `npm run typecheck` and the full `npm test`.
