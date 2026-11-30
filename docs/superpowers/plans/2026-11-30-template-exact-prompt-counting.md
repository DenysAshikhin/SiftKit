# Template-exact chat-prompt counting: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or superpowers:executing-plans. Run the tasks in order and keep the tree green between them. Do not commit; the orchestrator commits after each task.

**Goal:** every chat prompt is counted the way the engine renders it: the exact count comes from `/v1/token/encode` with messages and `chat_template_kwargs`, and later messages are counted as plain text with a drift allowance. This replaces repo-search's hand-made ChatML render.

**Spec:** [docs/superpowers/specs/2026-11-30-template-exact-prompt-counting-design.md](../specs/2026-11-30-template-exact-prompt-counting-design.md)

**Tech:** TypeScript and `node:test`. The engine fakes are `tests/helpers/in-process-tabby.ts` (renders messages with `renderFakeChatTemplate` and counts with `tokenizeCharsPerToken`) and the `withTestEnvAndServer` stub in `tests/_test-helpers.ts`. Its `tokenizeTokenCount(content, parsed)` receives the parsed body, so it can see a message array.

**Validation commands:**
- One file: `node .\src\test-runner\run-tests.ts tests/<file>.test.ts`
- Full suite: `npm test`
- Typecheck (includes lint): `npm run typecheck`

---

### Task 1: One source for the chat-template settings

**Goal:** the thinking settings sent in `chat_template_kwargs` are built by one exported pair of functions, used by the request builder, `InferenceClient` and the passthrough route. Their output stays byte-identical.

**Files:**
- `src/llm-protocol/inference-request-builder.ts:5-24` (new exported functions; `build` calls `buildChatTemplateKwargs`)
- `src/llm-protocol/inference-client.ts`, `buildChatRequest` (≈`:275-300`): uses `resolveThinkingPolicy`
- `src/status-server/routes/inference-passthrough.ts:99-111` (delete `buildThinkingKwargs`), `:134` (use the new functions)
- Test: new `tests/chat-template-kwargs.test.ts`

**Decisions:**
- Signatures:
  ```ts
  export function resolveThinkingPolicy(preset: ModelRuntimePreset, reasoningOverride: 'on' | 'off' | undefined): InferenceThinkingPolicy;
  export function buildChatTemplateKwargs(thinking: InferenceThinkingPolicy): InferenceChatTemplateKwargs;
  ```
- `resolveThinkingPolicy` moves today's logic in `buildChatRequest` unchanged:
  - reasoning = override, else `buildPresetRequestDefaults(preset).reasoning`;
  - reasoning content = reasoning is on and `preset.ReasoningContent`;
  - preserve = reasoning content and `preset.PreserveThinking`;
  - effort = `defaults.reasoningEffort`.
- `buildChatTemplateKwargs` moves the `chat_template_kwargs` object from `build` unchanged:
  - `enable_thinking` is set whenever `enabled` is defined;
  - `reasoning_content: true` only when `INFERENCE_REQUEST_COMPATIBILITY.reasoningContent` and reasoning content are both on;
  - `preserve_thinking: true` when preserve is on;
  - `reasoning_effort` only while thinking.
  - It returns `{}` when `enabled` is undefined, and `build` then omits `chat_template_kwargs` exactly as today.
- Passthrough uses `buildChatTemplateKwargs(resolveThinkingPolicy(preset, undefined))`. `ModelRuntimePreset.Reasoning` is always `'on'|'off'`, so this matches `buildThinkingKwargs`.

**Failing test** (`tests/chat-template-kwargs.test.ts`), table-driven over presets built with `mockModelPreset`:
1. Reasoning off → `{ enable_thinking: false }`.
2. Reasoning on, effort `medium` → `{ enable_thinking: true, reasoning_effort: 'medium' }`.
3. Reasoning on, `ReasoningContent` and `PreserveThinking` on → includes `preserve_thinking: true`, and no `reasoning_content` (TabbyAPI compatibility flag is false).
4. Override `'off'` on a reasoning-on preset → `{ enable_thinking: false }`.

Run `node .\src\test-runner\run-tests.ts tests/chat-template-kwargs.test.ts`. It should fail at first because the exports don't exist yet.

**Acceptance:**
- The new test passes.
- `tests/inference-passthrough-status-server.test.ts`, `tests/inference-client-thinking-budget.test.ts` and `tests/repo-search-planner-protocol.test.ts` pass unchanged.
- `rg buildThinkingKwargs src` finds nothing.
- `npm run typecheck` passes.

---

### Task 2: Shared chat-prompt counter; passthrough moved onto it

**Goal:** a new `src/providers/chat-prompt-tokens.ts` holds passthrough's counting logic (exact message-body base, plain-text tail with 32 tokens of allowance per message, image allowance). The passthrough route calls it, and passthrough's own copy is deleted.

**Files:**
- Create `src/providers/chat-prompt-tokens.ts`
- `src/status-server/passthrough-chat-prompt.ts:7-108`: delete `PASSTHROUGH_MESSAGE_DRIFT_TOKENS`, `withoutImages`, `countImages`, `messagePlainText`, `promptSegments`, `countPassthroughPromptTokens`, `PassthroughPromptCountRequest`. The body schemas stay.
- `src/status-server/routes/inference-passthrough.ts:29, 140-146`
- `tests/inference-passthrough-status-server.test.ts:18, 247, 323` (import `CHAT_MESSAGE_DRIFT_TOKENS` instead)
- Test: new `tests/chat-prompt-tokens.test.ts`

**Decisions:**
- Exports:
  ```ts
  export const CHAT_MESSAGE_DRIFT_TOKENS = 32;
  export type ChatPromptCount = { ok: boolean; tokenCount: number; driftTokens: number; imageTokens: number; plainText: string; tokenization: InferenceTokenCountResult | null };
  export async function countChatPromptTokens(counter: PromptTokenCounter, request: {
    target: TokenEncodeTarget; model: string; messages: readonly CountableChatMessage[];
    tools: readonly JsonObject[]; templateKwargs: JsonObject; limitTokens: number;
  }): Promise<ChatPromptCount>;
  ```
- `CountableChatMessage` is a structural type that both passthrough's `ChatMessage` and `InferenceChatMessage` satisfy without casts:
  - `role: string`;
  - `content` as a string, an array of parts, `null` or `undefined`;
  - `reasoning_content` as a string, an array of parts, `null` or `undefined` (array parts are joined from their text);
  - `tool_calls`: items with `function.name` and `function.arguments` as any JSON value.
- **Exact body:** `{ text: messages without image parts, chat_template_kwargs: tools.length > 0 ? { ...templateKwargs, tools } : templateKwargs }`.
- **Context key:** `JSON.stringify([model, tools.length > 0 ? tools : null, templateKwargs])`.
- **Segments:** identity is `JSON.stringify(message)`; the text is passthrough's plain text (role, kept reasoning, content and tool calls, newline-joined). Reasoning is kept only for assistant messages after the last user message.
- **`plainText`:** all segment texts joined, plus `JSON.stringify(tools)` when there are tools.
- **`limitTokens`** passed to the counter is `limitTokens − imageTokens`. If the counter returns not-ok, the result is `ok: false`, `tokenCount: 0`, `driftTokens: 0`.
- **Passthrough route:** throws the same `Prompt tokenization failed: …` error on `!ok`, and uses `tokenCount + driftTokens + imageTokens` as today.

**Failing test** (`tests/chat-prompt-tokens.test.ts`, against `InProcessTabby` with `tokenizeCharsPerToken: 1`):
1. **First count** of `[system, user]` with one tool:
   - the single encode request's body has `text` = the messages and `chat_template_kwargs.tools` = the tools;
   - `tokenCount` equals `countFakeTokens(renderFakeChatTemplate(messages, tools), 1)`;
   - `driftTokens === 0`.
2. **Same counter, plus an assistant and a tool message:**
   - the second encode request has string `text` (only the two new messages' plain text);
   - `driftTokens === 2 * CHAT_MESSAGE_DRIFT_TOKENS`.
3. **Same setup, `limitTokens` just above the count:** the third request is a message-body exact recount and `driftTokens === 0`.
4. **A user message with an `image_url` part:** the encode body has no image part, and `imageTokens === SIFT_IMAGE_TOKEN_ESTIMATE`.
5. **`rejectTokenize: true`:** `ok === false`, and `plainText` contains the user text.

**Acceptance:**
- The new test passes.
- `tests/inference-passthrough-status-server.test.ts` passes, with only the import and constant-name changes.
- `rg "PASSTHROUGH_MESSAGE_DRIFT_TOKENS|countPassthroughPromptTokens|messagePlainText" src tests` finds nothing.
- `npm run typecheck` passes.

---

### Task 3: Repo-search counts with the shared counter; delete the wire render

**Goal:** preflight, the compaction summary fit and terminal synthesis all count the serialized messages and tools through `countChatPromptTokens`, using the template settings from Task 1. `wire-prompt.ts` is deleted.

**Files:**
- `src/repo-search/prompt-budget.ts:1-198`:
  - delete `WIRE_SEGMENT_DRIFT_TOKENS` and `countWirePromptTokens`;
  - `countPlannerPromptTokens` and `preflightPlannerPromptBudget` take messages and tools.
- `src/repo-search/engine/prompt-preparer.ts:14, 96-103, 142-160, 247-257`
- `src/repo-search/engine/transcript-compactor.ts:12, 248-277` (`fitSummaryGeneration`)
- `src/repo-search/engine/terminal-synthesizer.ts:10-11, 63-72`
- Delete `src/repo-search/wire-prompt.ts` and `tests/wire-prompt.test.ts`.
- Tests: `tests/repo-search-prompt-preflight.test.ts` (rewrite), `tests/token-count-source.test.ts`, `tests/mock-repo-search-loop.test.ts:19-25, 887-945, 2459`, `tests/live-repo-agent-compaction-replay.test.ts:28-29, 234-240`, and any test calibrated to the wire render's sizes, e.g. `tests/repo-agent-exploration-limits.test.ts` and `tests/helpers/sized-read-file.ts`.

**Decisions:**
- New signature (`preflightPlannerPromptBudget` takes the same fields):
  ```ts
  export async function countPlannerPromptTokens(options: {
    config?: SiftConfig;
    messages: readonly ChatMessage[];
    tools: readonly InferenceToolDefinition[];
    thinking: PlannerThinkingFlags;
    promptTokenCounter?: PromptTokenCounter;
    maxPromptTokens?: number;
  }): Promise<PromptTokenMeasurement>;
  ```
- **Inside:**
  - `serialized = serializeProtocolMessages(messages, thinking.reasoningContentEnabled)`;
  - `templateKwargs = buildChatTemplateKwargs(resolveThinkingPolicy(getActiveModelPreset(config), thinking.thinkingEnabled ? 'on' : 'off'))`;
  - `countChatPromptTokens(counter ?? new PromptTokenCounter(), { target: { baseUrl: getConfiguredEngineBaseUrl(config) }, model: preset.Model ?? 'unset', … })`.
- **Results:**
  - `promptTokenCount = tokenCount + imageTokens`. The drift allowance is not added; the counter already recounts exactly near the limit.
  - `promptChars = plainText.length`.
  - The source is the active backend, or `estimate` when the count is not ok.
  - With no config, `estimateTokenCount(undefined, plainText)` is used and the engine is not called.
- **Keep:** `tryRecordAccurateCharTokenObservation`, but only when `driftTokens === 0` and the count was tokenized.
- **Callers:**
  - `PromptPreparer` passes `transcript.getMessages()`, `plannerTools` and `thinking`.
  - `fitSummaryGeneration` passes the summary messages, plus `compactionRequestShape(cacheOrigin).tools` and `.flags`.
  - `TerminalSynthesizer` passes `terminalMessages`, plus `input.executing.tools` and `.flags`.
- **Public export:** `repo-search/index.ts` keeps exporting `preflightPlannerPromptBudget` with the new signature.
- **No compatibility layer:** callers on the old `prompt` signature fail to typecheck.

**Failing test** (`tests/repo-search-prompt-preflight.test.ts`, rewritten on `withTestEnvAndServer`, where `tokenizeTokenCount(content, parsed)` returns, for an array `parsed.text`, the length of `JSON.stringify(parsed)`, and otherwise `content.length`):
1. **First preflight** of `TURN_ONE` with `GREP_TOOL`:
   - the recorded encode body is a message array whose `chat_template_kwargs.tools` deep-equals `[GREP_TOOL]`;
   - `chat_template_kwargs.enable_thinking` matches the thinking flag.
2. **Second preflight** with the same counter, after one appended message: the recorded body is a string (the plain-text tail).
3. **Unreachable tokenizer:** `tokenCountSource === 'estimate'` and `tokenizationAttempted === true`.

**Acceptance:**
- The listed tests pass.
- `rg "renderWirePrompt|WirePrompt|WIRE_GENERATION_PROMPT|WIRE_SEGMENT_DRIFT_TOKENS|wire-prompt" src tests` finds nothing.
- `npm test` passes in full. Report counts, and name every recalibrated test with its old and new numbers.
- `npm run typecheck` passes.
