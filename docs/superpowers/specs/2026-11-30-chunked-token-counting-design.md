# Chunked token counting at the remaining whole-text re-count sites

**Status:** design, 2026-11-30. Part 3 of 3. Part 1 (engine thinking budget) is in d22e1543. Part 2 (template-exact prompt counting) is in 7a9fe8a1, 4ef529e8 and 1285313c. The rule throughout: each piece of text goes to the engine's tokenizer once, and later decisions reuse the counts already made.

## Where whole texts are re-counted today

| Site | Re-count today |
|---|---|
| `TranscriptCompactor` | Each `fitSummaryGeneration` makes a fresh `PromptTokenCounter`. So the first fit, the refit after reasoning is dropped, and **one refit per elided tool output** each re-count the whole ~150k summary request. |
| `TerminalSynthesizer` | Re-counts the whole final prompt with a fresh counter. The preparer counted all but its last message moments earlier. |
| `ToolOutputFitter` (repo-search tool results, summary-planner tool results) | Binary search over segments; each step counts the whole candidate (about log₂(segments) whole-output counts). |
| Summary planner (`mode.ts:397-405`, `:910-916`) | Counts the whole planner transcript every turn, and again for the forced final prompt. |
| `generateInferenceChatResponse` (`providers/inference.ts`) | After every request, re-tokenizes the whole joined prompt for its usage figure, even when the caller passed a measured `promptTokenCount`. |

**Not changed:** `planTokenAwareInferenceChunks` (`src/summary/chunking.ts`) re-counts each candidate chunk up to 8 times. But nothing in production calls it. Only the `src/summary.ts` barrel exports it, and only tests use it. It was deleted as dead code instead of rewritten, together with the `bench/repro/repro-fixture60-malformed-json.ts` repro of that old per-chunk pipeline.

The other `countTokensWithFallback` users count each text once and are left alone: response text, the run-state digest, chat telemetry, `BackendTokenCounter`, and the raw tool-output count.

## Design

### 1. One prompt counter per run, shared by the preparer, compactor and synthesizer

`RepoSearchTaskLoop` creates one `PromptTokenCounter`. It passes it explicitly to `PromptPreparer`, `TranscriptCompactor` and `TerminalSynthesizer`. The preparer no longer creates its own, and `countPlannerPromptTokens` no longer makes a fresh counter when none is passed (the counter becomes required). The chat-session compactor in `status-server/chat.ts` creates a counter for its single call.

With a shared counter:
- The first summary fit (same messages plus the instruction) reuses the preparer's exact count and only tokenizes the instruction.
- Terminal synthesis tokenizes only the instruction it adds.

A reused count can be short by its drift allowance: up to `CHAT_MESSAGE_DRIFT_TOKENS` per message counted as plain text. The preparer is safe because its limit forces an exact recount near the edge. The compactor and synthesizer instead size generation into the rest of the window, so they need an upper bound:
- `PromptTokenMeasurement` gains `promptTokenCeiling`: `promptTokenCount` plus the counter's `driftTokens` (equal to the count for an exact count or an estimate).
- The compactor and synthesizer fit generation against `promptTokenCeiling`; logs and turn records keep the measured `promptTokenCount`.
- The compactor passes `maxPromptTokens = totalContextTokens − COMPACTION_WINDOW_MARGIN_TOKENS − COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS`. A drifting count that could cross that line is recounted exactly, so drift alone never makes a summary fail or elide.

### 2. Elision subtracts each output's own count

`elideToolOutputs` stops refitting after every output:
- Each elided output's saving is counted once, as `tokens(content) − tokens(placeholder)`, both through `countTokensWithFallback`.
- Outputs are elided oldest first until the savings cover the shortfall, which is `COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS − fit.remainingTokens` (remaining, not the output share clamped at zero, so a prompt past the window owes its whole overshoot).
- Then one refit confirms. If that refit is still short, because the plain-text savings were off, the same step repeats from where it stopped.

The result and the `turn_compaction_request_trimmed` event are unchanged: oldest outputs elided first, and only as many as needed.

### 3. Count each block of a text once (`src/text-block-tokens.ts`)

A text is given as **pieces that join with no separator**, each ending in a newline except possibly the last. The pieces are grouped into blocks of at most `TEXT_BLOCK_CHARS = 16_000` characters at piece boundaries. A single piece longer than that forms its own block. Each block is tokenized once, and the counts are kept as running totals.

```ts
export const TEXT_BLOCK_CHARS = 16_000;
export type ToolOutputTokenCounter = { countToolOutputTokens(text: string): Promise<number> };
export class TextBlockTokens {
  /** Counts every block once. */
  static async build(counter: ToolOutputTokenCounter, pieces: readonly string[]): Promise<TextBlockTokens>;
  get totalTokens(): number;
  /** Most leading pieces whose text fits `maxTokens`; counts only the one partial block at the cut. */
  fitHead(maxTokens: number): Promise<number>;
  /** Most trailing pieces whose text fits `maxTokens`; counts only the one partial block at the cut. */
  fitTail(maxTokens: number): Promise<number>;
}
```

`fitHead`:
1. Walks whole blocks using the running totals.
2. Binary-searches the pieces of the one block at the cut. Each step counts only that partial block (≤16k characters).

`fitTail` does the same from the end.

Every block boundary falls right after a newline, and the tokenizer starts a new token there. So the block counts add up to the whole-text count, at most over-counting where two newlines meet. Both counters already return an estimate when tokenization fails, so there is no failure path.

### 4. `ToolOutputFitter` uses block counts

`fitSegments`:
1. Turns the segments into pieces: `segment + separator` for every segment but the last. It builds `TextBlockTokens` once.
2. Counts once each: the header with its separator, and the longest cut notice: every segment kept for a head cut, none kept for a tail cut. Its count is an upper bound for every real cut.
3. The "fits whole" check is `header + totalTokens ≤ maxTokens`, with no whole-candidate count.
4. On a cut, the budget is `max(1, floor(maxTokens * 0.5)) − header − notice − separator`, followed by `fitHead(budget)` for `keep: 'head'` or `fitTail(budget)` for `keep: 'tail'`.

The notice wording, `visibleText` layout and the returned line counts are unchanged. Callers still count the final `visibleText` exactly, as they do today.

### 5. The summary planner transcript uses the prompt counter

- `renderPlannerTranscriptSegments(messages)` (`src/summary/planner/prompts.ts`) returns one string per message. Segment *i* is `(i > 0 ? '\n\n' : '') + render(message i)`, so appending a message never changes earlier segments. `renderPlannerTranscript` becomes `segments.join('')`.
- `SummaryPlannerLoopRuntime` holds one `PromptTokenCounter`. It counts `this.prompt` and the forced final prompt through it:
  - segments are `{ identity: text, text }`;
  - `exactBody` is `{ text: prompt }`;
  - `contextKey` is the model;
  - `limitTokens` is `plannerStopLineTokens`;
  - drift is `PLANNER_SEGMENT_DRIFT_TOKENS = 2` per segment.
- A not-ok count falls back to `estimatePromptTokenCount` (unchanged). The forced prompt appends its tool exchange and finish request, so it tokenizes only those appended segments.
- `renderPlannerTranscript` is deleted; callers join the segments.

### 6. Request usage reuses the caller's measured prompt count

`generateInferenceChatResponse` reports `usage.promptTokens` from the caller's `promptTokenCount` when one is given, and tokenizes the joined message contents only when none is. The summary planner and single-shot summary both pass a measured count, so the prompt is no longer tokenized a second time after each request.

## Testing

TDD, against fake tokenizers that record each body they're sent.

- **Compactor:**
  - with the run's counter, the first summary fit tokenizes only the instruction;
  - eliding several outputs makes one refit, not one per output;
  - the same outputs are still elided, oldest first;
  - a drifting count near the summary minimum is recounted exactly.
- **Terminal synthesizer:** with the run's counter, only the synthesis instruction is tokenized, and the generation limit uses count plus drift.
- **`TextBlockTokens`:**
  - every block is tokenized once;
  - `fitHead`/`fitTail` agree with a brute-force count of prefixes and suffixes.
- **`ToolOutputFitter`:**
  - existing behaviour tests pass;
  - a new test asserts the characters tokenized stay under twice the output length, where today it's about log₂(segments) whole copies.
- **Summary planner:** each later turn and the forced prompt tokenize only their appended segments.
- **Request usage:** a caller-measured `promptTokenCount` is the reported prompt usage and the prompt is not tokenized again.
- Run `npm run typecheck` and the full `npm test`.
