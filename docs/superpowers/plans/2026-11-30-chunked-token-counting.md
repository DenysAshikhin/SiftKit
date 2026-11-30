# Chunked Token Counting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop re-tokenizing whole texts at the compactor, terminal synthesizer, tool-output fitter and summary planner; each text goes to the tokenizer once and later decisions reuse the counts.

**Architecture:** Spec: `docs/superpowers/specs/2026-11-30-chunked-token-counting-design.md`. Prompts reuse one `PromptTokenCounter` per run (prefix reuse already exists). Plain texts that are cut use a new `TextBlockTokens` (blocks of ≤16k chars, each counted once, binary search only inside the boundary block).

**Tech Stack:** TypeScript, `node:test`, fake TabbyAPI (`tests/helpers/in-process-tabby.ts`: `FakeTabbyLauncher`, `encodeRequests`, `countFakeTokens`, `renderFakeChatTemplate`).

**Rules for every task:**
- TDD: failing test first, and see it fail.
- No `any`, type assertions or non-null assertions.
- Comments at most 1 line.
- LF line endings.
- No commits, no temp files, no siftkit.

Run tests with `node ./src/test-runner/run-tests.ts <files>`.

---

### Task 1: One prompt counter per run, with a drift upper bound for generation fits

- [x] Done (drift review: the measurement exposes `promptTokenCeiling`; logs and turn records keep the measured count)

**Goal:** The preparer, compactor and terminal synthesizer of one repo-search run share one `PromptTokenCounter`. So the summary fit and the synthesis prompt tokenize only the instruction they append. The compactor and synthesizer size generation against count plus drift.

**Files:**
- `src/repo-search/prompt-budget.ts:138-195`:
  - `PromptTokenMeasurement`/`PreflightResult` gain `promptDriftTokens`;
  - `countPlannerPromptTokens` and `preflightPlannerPromptBudget` take a required `promptTokenCounter`;
  - delete the `?? new PromptTokenCounter()` at `:177`.
- `src/repo-search/engine/prompt-preparer.ts:93` deletes its own counter and takes `promptTokenCounter` in its options.
- `src/repo-search/engine/transcript-compactor.ts`:
  - the options at `:124-156` gain `promptTokenCounter: PromptTokenCounter`;
  - `fitSummaryGeneration` at `:248-274` changes as described under Decisions.
- `src/repo-search/engine/terminal-synthesizer.ts`: the options at `:20-48` gain `promptTokenCounter`; `:65-76` passes it, with `promptTokenCount + promptDriftTokens` sent to `resolveFinalGenerationTokenLimit` and the log/progress fields.
- `src/repo-search/engine/task-loop.ts`:
  - create one counter field in the constructor;
  - pass it at `:300` (`PromptPreparer`), `:312` (`TranscriptCompactor`) and `:968` (`TerminalSynthesizer`).
- `src/status-server/chat.ts:370`: `promptTokenCounter: new PromptTokenCounter()`.
- Tests:
  - `tests/engine-transcript-compactor.test.ts`;
  - `tests/engine-terminal-synthesizer.test.ts`;
  - every caller that now needs `promptTokenCounter: new PromptTokenCounter()`: `tests/mock-repo-search-loop.test.ts`, `tests/repo-search-prompt-preflight.test.ts`, `tests/token-count-source.test.ts`, `tests/live-repo-agent-compaction-replay.test.ts`, `tests/engine-prompt-preparer.test.ts`.

**Decisions:**
- `promptDriftTokens`: `0` when the count is an estimate, otherwise the `driftTokens` that `countChatPromptTokens` returns. `promptTokenCount` keeps excluding drift; the preflight is unchanged.
- In `fitSummaryGeneration`:
  - pass `promptTokenCounter: this.options.promptTokenCounter`;
  - pass `maxPromptTokens: totalContextTokens − COMPACTION_WINDOW_MARGIN_TOKENS − COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS`;
  - set `SummaryFit.promptTokenCount = measurement.promptTokenCount + measurement.promptDriftTokens`, and use it for `remainingTokens`.
- No fallback counter anywhere: a missing counter is a type error.

**Failing tests:**
- Compactor: build a `TranscriptCompactor` and a preflight on the same `PromptTokenCounter` against the fake engine. Preflight `[system, user, assistant+tool_call, tool]`, then `compact` with retention `continue_work`. Assert that:
  - the compactor's first encode request has body `{ text: <instruction plain text>, add_bos_token: false }` (only the instruction tail);
  - the fit's prompt count equals the exact count plus `CHAT_MESSAGE_DRIFT_TOKENS`.
- Compactor recount: same setup, with `totalContextTokens` chosen so the drifted count crosses the summary-minimum line. Assert the compactor's encode request is the full message body (exact recount).
- Synthesizer: with the preparer's counter, `synthesize` sends only the instruction tail to encode, and `task_terminal_synthesis_requested.promptTokenCount` equals exact plus drift.

Command: `node ./src/test-runner/run-tests.ts tests/engine-transcript-compactor.test.ts tests/engine-terminal-synthesizer.test.ts`

**Acceptance:**
- The new tests pass.
- `node ./src/test-runner/run-tests.ts tests/engine-transcript-compactor.test.ts tests/engine-terminal-synthesizer.test.ts tests/engine-prompt-preparer.test.ts tests/mock-repo-search-loop.test.ts tests/repo-search-prompt-preflight.test.ts tests/token-count-source.test.ts tests/repo-search-prompt-accounting.test.ts` passes.
- `npm run typecheck` passes.

---

### Task 2: Elision subtracts each output's own count

- [x] Done (drift review: one refit per batch in a single loop; shortfall uses remaining tokens)

**Goal:** `elideToolOutputs` stops refitting the whole summary request after each elided output. It elides oldest first until the counted savings cover the shortfall, then refits once.

**Files:**
- `src/repo-search/engine/transcript-compactor.ts:297-315`.
- `tests/engine-transcript-compactor.test.ts`.

**Decisions:**
- `shortfall = COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS − currentFit.remainingTokens` (not the output share, which is clamped at zero).
- For each tool message oldest first:
  - `saving = countTokensWithFallback(tokenCountConfig, content) − countTokensWithFallback(tokenCountConfig, placeholder)`;
  - replace its content with the placeholder (text unchanged: `[tool output omitted from the summary request: N characters]`);
  - stop once the summed savings ≥ shortfall.
- Then one `fitSummaryGeneration`. If its output is still below the minimum, repeat from the next tool message with the new shortfall. Stop when none remain.
- Return shape `{ history, fit, elidedToolOutputCount }` and the `turn_compaction_request_trimmed` event are unchanged. Update the doc comment at `:297` to 1 line.

**Failing test:** a compaction whose history holds four large tool outputs, where eliding the oldest two is enough. Assert that:
- exactly two outputs are elided (the oldest two);
- the encode requests after the initial fit include exactly one summary-request recount (count the requests whose body is a messages array or a tail containing the instruction), not two;
- `turn_compaction_request_trimmed.elidedToolOutputCount === 2`.

Command: `node ./src/test-runner/run-tests.ts tests/engine-transcript-compactor.test.ts`

**Acceptance:**
- The new test and the existing elision tests in that file pass.
- `npm run typecheck` passes.

---

### Task 3: Block token counts for `ToolOutputFitter`

- [x] Done (drift review: counter type lives in text-block-tokens.ts, fits return the piece count, tail cuts count the longest notice)

**Goal:** A new `TextBlockTokens` counts a long text in ≤16k-char blocks once each. `ToolOutputFitter.fitSegments` uses it, so a cut costs one pass over the output plus the one boundary block, instead of about log₂(segments) whole-output counts.

**Files:**
- Create `src/text-block-tokens.ts`.
- Modify `src/tool-output-fit.ts:40-86`.
- Tests: create `tests/text-block-tokens.test.ts`; modify `tests/tool-output-fit.test.ts`.

**Decisions:**
- Public shape:
  ```ts
  export const TEXT_BLOCK_CHARS = 16_000;
  export type ToolOutputTokenCounter = { countToolOutputTokens(text: string): Promise<number> };
  export class TextBlockTokens {
    static async build(counter: ToolOutputTokenCounter, pieces: readonly string[]): Promise<TextBlockTokens>;
    get totalTokens(): number;
    fitHead(maxTokens: number): Promise<number>;
    fitTail(maxTokens: number): Promise<number>;
  }
  ```
- Blocks: consecutive pieces up to `TEXT_BLOCK_CHARS`, cut only at piece boundaries. A longer piece is its own block.
- `fitHead`/`fitTail`:
  - take whole blocks while the running total fits;
  - binary-search the piece count inside the next block, counting only that partial block's text each step;
- `fitSegments`:
  - pieces = `segment + separator` for all but the last segment;
  - count `header + separator` once (0 when there is no header);
  - count once the longest notice plus the separator: `describeCut(input, input.segments, false)` for a head cut, `describeCut(input, [], true)` for a tail cut;
  - fits whole when `header + totalTokens ≤ maxTokens`;
  - otherwise `budget = max(0, max(1, floor(maxTokens * 0.5)) − header − notice)`, then `fitHead(budget)` / `fitTail(budget)` for the kept count;
  - `buildCandidate` stays as the only text builder.
- `ToolOutputTokenCounter` moves to `src/text-block-tokens.ts` (no re-export). Both callers (`src/repo-search/engine/tool-result-budgeter.ts:94`, `src/summary/planner/mode.ts:1213`) match it structurally and are unchanged.

**Failing tests:**
- `tests/text-block-tokens.test.ts`, with a recording counter (1 token per char, plus a variant at 1 token per 4 chars rounded up per call):
  - `build` makes one call per block, and the call texts concatenate to the input;
  - for every `maxTokens` in a range, `fitHead`/`fitTail` return the largest count whose brute-force prefix/suffix count fits;
  - a piece over 16k chars is its own block.
- `tests/tool-output-fit.test.ts`: with a recording counter, fitting 2,000 lines of 40 chars to `maxTokens: 10_000` tokenizes fewer than `2 × fullText.length` characters in total. Today it is about 11× the length.

Command: `node ./src/test-runner/run-tests.ts tests/text-block-tokens.test.ts tests/tool-output-fit.test.ts`

**Acceptance:**
- The new tests and all existing `tests/tool-output-fit.test.ts` tests pass.
- `node ./src/test-runner/run-tests.ts tests/engine-tool-result-budgeter.test.ts tests/engine-tool-action-processor.test.ts tests/engine-read-window-governor.test.ts tests/runtime-planner-mode.test.ts tests/summary-read-lines-expansion.test.ts tests/summary-planner-runtime.test.ts` passes.
- `npm run typecheck` passes.

---

### Task 4: The summary planner transcript uses the prompt counter

- [x] Done (the forced prompt tokenizes its appended segments; `renderPlannerTranscript` deleted; `generateInferenceChatResponse` reuses the caller-measured prompt count for usage, added after review)

**Goal:** The summary planner counts its transcript through one `PromptTokenCounter` with per-message segments. A turn then tokenizes only its new messages, and the forced final prompt tokenizes nothing.

**Files:**
- `src/summary/planner/prompts.ts:140-156`: add `renderPlannerTranscriptSegments`; `renderPlannerTranscript` returns `segments.join('')`.
- `src/summary/planner/mode.ts`:
  - `:310-315`: add a `private readonly promptTokenCounter = new PromptTokenCounter()` field;
  - `:397-405` and `:910-916`: count via a private `countTranscriptTokens(segments)`.
- `tests/summary-planner-runtime.test.ts`.

**Decisions:**
- Segment *i* is `(i > 0 ? '\n\n' : '') + render(messages[i])`. The render body is unchanged.
- `countTranscriptTokens` calls `this.promptTokenCounter.count` with:
  - `target: { baseUrl: getConfiguredEngineBaseUrl(config) }`;
  - `contextKey: JSON.stringify(['summary-planner', getActiveModelPreset(config).Model ?? 'unset'])`;
  - `segments.map((text) => ({ identity: text, text }))`;
  - `exactBody: { text: segments.join('') }`;
  - `limitTokens: this.promptBudget.plannerStopLineTokens`;
  - `segmentDriftTokens: PLANNER_SEGMENT_DRIFT_TOKENS` (= 2, module-private in `mode.ts`);
  - `tokenizeOptions: this.tokenizeOptions`.
- An ok result returns `tokenCount`; not-ok returns `estimatePromptTokenCount(config, prompt)`. The timing spans and debug records are unchanged.

**Failing test:** drive a planner run through two tool turns and a forced finish against the fake engine, recording encode requests. Assert that:
- the second transcript count's request body is `{ text: <the appended segments>, add_bos_token: false }`;
- the forced prompt adds no encode request for the transcript.

Command: `node ./src/test-runner/run-tests.ts tests/summary-planner-runtime.test.ts`

**Acceptance:**
- The new test passes.
- `node ./src/test-runner/run-tests.ts tests/summary-planner-runtime.test.ts tests/summary-read-lines-expansion.test.ts tests/god-function-regression.test.ts` passes.
- `npm run typecheck` passes.
