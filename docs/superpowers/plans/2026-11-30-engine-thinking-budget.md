# Engine-enforced thinking budget: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or superpowers:executing-plans. Run the tasks in order and keep the tree green between them. Do not commit.

**Goal:** on exl3, the engine (TabbyAPI `reasoning_budget_tokens` and `reasoning_budget_message`) enforces the thinking budget. The client-side cut, the follow-up request, the merged usage and the "client early stop" stop reason are deleted.

**Spec:** [docs/superpowers/specs/2026-11-30-engine-thinking-budget-design.md](../specs/2026-11-30-engine-thinking-budget-design.md)

**Tech:** TypeScript, `node:test` through `node .\src\test-runner\run-tests.ts <files>`, and the fake SSE server in `tests/helpers/fake-chat-server.ts`.

**Validation commands:**
- One file: `node .\src\test-runner\run-tests.ts tests/<file>.test.ts`
- Full suite: `npm test`
- Typecheck (includes lint): `npm run typecheck`
- Lint: `npm run lint`

---

### Task 1: Send the budget to the engine and delete the client-side cut and follow-up request

**Goal:** exl3 requests with reasoning on and a positive budget carry `reasoning_budget_tokens` and `reasoning_budget_message`. Every call is one physical request. `thinkingBudgetExhausted` is set when the streamed reasoning ends with the budget message.

**Files:**
- `src/llm-protocol/inference-backend.ts:19-32` (`InferenceRequestInput`)
- `src/llm-protocol/types.ts:67-86` (`InferenceChatRequest`), `:124` (`THINKING_BUDGET_EARLY_STOP_REASON`), `:154-155` (doc comment on `thinkingBudgetExhausted`)
- `src/llm-protocol/inference-request-builder.ts:26-46`
- `src/llm-protocol/inference-client.ts`:
  - `:137-142` (option docs)
  - `:151-158` (`ThinkingBudgetContinuation`)
  - `:263-329` (`chatAtBaseUrl`, `continueAfterThinkingBudget`)
  - `:336-361` (`buildChatRequest`)
  - `:363-409, 482-488` (stream gate)
  - `:582-588` (`sumFinite`)
- `src/llm-protocol/think-markers.ts:1-15` (delete `buildClosedThinkBlock`, update the module doc)
- `src/lib/token-estimate.ts:20-38` (delete `resolveSpentThinkingTokens`)
- Tests:
  - `tests/inference-client-thinking-budget.test.ts` (rewrite)
  - `tests/approval-verdict-budget.test.ts:47-83` (rewrite the first two tests)
  - delete `tests/token-estimate-spent-thinking.test.ts`
  - `tests/helpers/fake-chat-server.ts` (remove `reportedReasoningTokens`, which only the deleted tests use)

**Decisions:**
- **New input field:** `InferenceRequestInput.reasoningBudget?: { tokens: number; message: string }`.
- **New request fields:**
  - `InferenceChatRequest.reasoning_budget_tokens?: number`
  - `InferenceChatRequest.reasoning_budget_message?: string`
- **Builder:** emits the two fields only when `input.reasoningBudget` is present, with `reasoning_budget_message: \`\n\n${message}\``. It contains no other budget logic.
- **Where the budget is resolved:** `InferenceClient.buildChatRequest`, behind the same gate as today's `thinkingBudgetTokens`:
  - the backend is `exl3`;
  - `resolveReasoning(options) === 'on'`;
  - the budget is finite and above 0.
- **Budget:** `options.reasoningBudgetTokens` when positive, else `activePreset.ReasoningBudget`. Floor it.
- **Message:** `options.reasoningBudgetMessage || activePreset.ReasoningBudgetMessage || SIFT_DEFAULT_ENGINE_REASONING_BUDGET_MESSAGE`.
- **Shared resolution:** `chatAtBaseUrl` resolves the budget once and passes it to both `buildChatRequest` and detection, so the two never differ. Use a private method `resolveReasoningBudget(options): { tokens: number; message: string } | null`.
- **Detection:** set `thinkingBudgetExhausted: true` when the budget is non-null and `reasoningText.trimEnd().endsWith(budget.message.trim())`.
- **`chatAtBaseUrl`:** returns the single streamed response. Delete `continueAfterThinkingBudget`, `ThinkingBudgetContinuation`, the `continuation` parameter of `streamChatAtBaseUrl`, the gate and `earlyStopReason = ...`. Keep the local `earlyStopReason` variable (`null`) until Task 3 removes the field. Also delete `sumFinite` and any import left unused (`mergeInferenceThroughput`, `buildClosedThinkBlock`, `resolveSpentThinkingTokens`, `THINKING_BUDGET_EARLY_STOP_REASON`).
- **Option comments:** update the doc comments on `reasoningBudgetMessage` and `reasoningBudgetTokens` to say they are sent to the engine. Leave `continuationMinTokens` for Task 2.
- **Comment length:** one-line comments only.

**Failing tests** (`tests/inference-client-thinking-budget.test.ts`, rewritten; keep `budgetedConfig` and `requestCompactionSummary`):
1. **exl3, reasoning on, preset budget 8 and message "Answer now.":**
   - `fake.requestCount() === 1`;
   - the body has `reasoning_budget_tokens === 8` and `reasoning_budget_message === '\n\nAnswer now.'`;
   - there's no `response_prefix`.
2. **Compaction summary** (`requestContextCompactionSummary`, `reasoningBudgetTokens: 8`, preset budget 100,000): `reasoning_budget_tokens === 8`, and the message ends with "Output the context compaction summary now.".
3. **Planner turns:** a planner `reasoningBudgetMessage` override is sent, and a customized preset message is kept (adapt the existing three loop tests at `:216-313` to assert on `reasoning_budget_message` in `bodyAt(0)`).
4. **No fields sent** (`!('reasoning_budget_tokens' in body)` and the same for the message) when:
   - `reasoningOverride: 'off'`;
   - the preset `ReasoningBudget` is 0.
5. **Detection:**
   - reasoning deltas `['r00......', '\n\nAnswer now.']` → `thinkingBudgetExhausted === true`, and the thinking text ends with "Answer now.";
   - deltas without the message → `thinkingBudgetExhausted === undefined`.
6. **Usage:** `promptCacheTokens === FAKE_PROMPT_USAGE.first.cachedTokens`, i.e. there is no sum over two requests.

**Failing tests** (`tests/approval-verdict-budget.test.ts`):
- the verdict body carries `reasoning_budget_tokens === 1024` and the verdict budget message;
- exactly one request is sent;
- `chat_template_kwargs.enable_thinking === true`;
- a reasoning stream ending with `APPROVAL_VERDICT_REASONING_BUDGET_MESSAGE` sets `thinkingBudgetExhausted`.

Run: `node .\src\test-runner\run-tests.ts tests/inference-client-thinking-budget.test.ts tests/approval-verdict-budget.test.ts`. Expected before the change: FAIL (no budget fields, two requests).

**Acceptance:**
- The two test files pass.
- `tests/token-estimate-spent-thinking.test.ts` is deleted, and nothing references `resolveSpentThinkingTokens`, `buildClosedThinkBlock`, `continueAfterThinkingBudget`, `THINKING_BUDGET_EARLY_STOP_REASON` or `reportedReasoningTokens`. Check with `rg` across `src`, `tests` and `dashboard`.
- `npm run typecheck` passes.

---

### Task 2: Delete `continuationMinTokens`

**Goal:** remove the follow-up request's answer floor everywhere. `max_tokens` of the single request already holds the reserved answer share.

**Files:**
- `src/llm-protocol/inference-client.ts:141-142`
- `src/repo-search/planner-protocol.ts`:
  - `:396`, `:596` (request base and pass-through)
  - `:677-689` (`APPROVAL_VERDICT_CONTINUATION_MIN_TOKENS`, and update the `APPROVAL_VERDICT_REASONING_BUDGET_TOKENS` doc to "the engine ends thinking at the budget")
  - `:752`
  - `:919`, `:946` (compaction summary options)
- `src/repo-search/engine/transcript-compactor.ts:360`
- `tests/repo-search-planner-protocol.test.ts:1074, 1124, 1151`
- Any other test passing `continuationMinTokens` (find with `rg continuationMinTokens`).

**Decisions:**
- Pure deletion. No replacement option.
- The compaction call keeps `maxTokens: generationTokens.totalTokens` and `reasoningBudgetTokens: generationTokens.reasoningTokens`.

**Failing test:** this is a type-level removal. Before editing, add to `tests/repo-search-planner-protocol.test.ts` a check that the compaction request body built by the fake server for `requestContextCompactionSummary` has `max_tokens === <maxTokens passed>` and `reasoning_budget_tokens === <reasoningBudgetTokens passed>`. Use the existing setup around `:1060-1160`. It passes after Task 1. Then delete the option and confirm `npm run typecheck` fails until every caller is updated.

**Acceptance:**
- `rg continuationMinTokens src tests` finds nothing.
- `node .\src\test-runner\run-tests.ts tests/repo-search-planner-protocol.test.ts tests/approval-verdict-budget.test.ts tests/engine-transcript-compactor.test.ts` passes.
- `npm run typecheck` passes.

---

### Task 3: Delete the client early-stop stop reason

**Goal:** after Task 1 the client never cuts a stream, so `StreamStop.earlyStopReason`, the `client_early_stop` truncation and the mock `earlyStopReason` have nothing producing them. Remove them.

**Files:**
- `src/llm-protocol/types.ts:126-145` (`StreamStopSchema` and `CLEAN_STREAM_STOP` lose `earlyStopReason`; update the schema doc, which no longer mentions the client's own cut)
- `src/llm-protocol/inference-client.ts` (the `earlyStopReason` local, the degenerate-stream check at `:514-518` becomes `!sawDoneSentinel`, and the `StreamStopSchema.parse` call)
- `src/repo-search/engine/task-loop-support.ts:56-71` (`StreamTruncation` loses `'client_early_stop'` and its label and branch)
- `src/planner-protocol/mock-response.ts:18, 51-55`
- Tests:
  - `tests/repo-agent-truncated-finish.test.ts:60-118`: delete the client-early-stop cases and drop `earlyStopReason` from the expected objects.
  - `tests/repo-search-planner-protocol.test.ts:429, 463, 1249, 1260-1272, 1315, 1318, 1337`: drop the field, and delete the mock-early-stop case at `:1260-1272`.
  - `tests/live-run-snapshot-collector.test.ts:126, 131`
  - `tests/llm-protocol-streaming.test.ts:379`
  - `tests/repo-search-chat-execute.test.ts:104`

**Decisions:**
- `StreamStop` becomes `{ backendEosReason, finishReason }`, still a `z.strictObject`.
- Live snapshots (`src/repo-search/live-snapshot/schemas.ts:73, 187`) reuse the schema unchanged. They only exist for in-flight runs, and the server restarts on deploy, so no migration is needed.
- No compatibility shim for old mock inputs: a mock that still passes `earlyStopReason` fails strict parsing, loudly.

**Failing test:** in `tests/llm-protocol-streaming.test.ts:379`, change the expectation to `assert.deepEqual(response.stop, { backendEosReason: null, finishReason: 'length' })`. Run `node .\src\test-runner\run-tests.ts tests/llm-protocol-streaming.test.ts`; expect FAIL (an extra `earlyStopReason` key). Then make the change.

**Acceptance:**
- `rg "earlyStopReason|client_early_stop" src tests dashboard packages` finds nothing.
- The listed test files pass.
- `npm run typecheck` passes.

---

### Task 4: Settings help text, full validation and live check

**Goal:** the dashboard describes the engine enforcing the budget; the whole tree is verified.

**Files:**
- `dashboard/src/settings-sections.ts:167`. New help text: `'When reasoning is enabled, the engine ends thinking at this many tokens by injecting the budget message, then the model answers.'`
- `tests/settings-sections.test.ts`, only if it asserts the old text.

**Decisions:** only the wording changes.

**Failing test:** none; this is a text-only edit. Check whether `rg "continues with the budget message" tests dashboard` matches a test and update it if so.

**Acceptance:**
- `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:dashboard` all pass. Report the counts.
- **Live check:** needs the engine on 127.0.0.1:8098. Send one exl3 chat request through `InferenceClient.chat` with `reasoningBudgetTokens: 64` and a distinctive message, using a scratch script in `.siftkit/tmp/`. Confirm:
  - one request is sent;
  - the reasoning ends with the message;
  - content follows in the same response.

  Delete the script afterwards. If the engine is down, report the live check as **unverified**.
- Update finding #5 in `docs/review-uncommitted-changes-2026-11-30.md`: the follow-up request is removed, and what's left of the gap is the template overhead, which part 2 covers.
