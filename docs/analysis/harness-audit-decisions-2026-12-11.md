# Harness audit decisions

## 1. Reconcile worker deviations in the plan

Agreed approach, pending implementation.

The current plan is the source of truth for remaining work. Correct stale instructions in place. Avoid a separate decision ledger or replaying past deviation reports into each worker's prompt.

### Review rule

When a worker reports deviations, the orchestrator checks whether they invalidate any remaining task instructions, acceptance criteria or verification steps. Before passing the review, it uses the unified `plan` tool from 6B to correct all affected tasks.

Require `deviationImpact` on a passing `record_review` when the worker reported deviations.

- `none` means the remaining plan is still accurate.
- `plan_updated` means the orchestrator corrected the plan. Reject this claim if no plan change occurred after the worker submitted its report.

The harness can verify that a change occurred. The orchestrator judges whether it resolved the conflict. An unrelated edit or an incorrect `none` can still slip through.

### Example

The Gmail backend worker reported that the implemented route was `GET /dashboard/gmail/connect` returning `{ authUrl }`. The plan still specified POST and a second response field. Replace that instruction in the dashboard task with the actual method and response shape. Verify the client against the registered route.

### Scope

The corrected plan survives conversation compaction. A new orchestration run built from an outdated spec can reintroduce the conflict. How to reconcile a newly generated plan with existing code remains open.

## 2. Preserve prompt cache across worker handoffs

Agreed approach, pending measurement. Increase the model preset's RAM disk cache budget from 10 to 20 GiB for the test. The audited parent and workers shared one loaded model. The 10 GiB tier stayed nearly full, but the logs do not prove which pages or recurrent checkpoints were evicted.

Keep exactly one conversation compaction and summarization system. Trigger it only when needed to fit the context budget. Remove redundant paths. Task boundaries, worker handoffs and approval requests must not trigger compaction.

### Two-context test

1. Use the same model, FP16 cache and 2,048-token checkpoint interval. Build two distinct prompts near the full 200,000-token model limit, allowing room for generation. Keep each prefix stable and confirm neither prompt was compacted.
2. Warm A, then B. Alternate A and B several times in the same backend process. Compare against consecutive requests to each prompt without switching.
3. Record actual prompt tokens, cached and newly processed tokens, prefill time, restored pages and checkpoints, peak GPU and host memory, and RAM disk bytes used after each switch. Distinguish allocated RAM disk capacity from occupied space.
4. Determine whether both contexts resume consistently. If 20 GiB saturates or either prefix is lost, repeat with enough capacity to measure uncapped usage. Report the smallest tested budget that retains both, peak usage and headroom. Do not infer required capacity from a full disk alone.

## 3. Approval reviewer performance

Deferred. The reviewer is due for a separate redesign. Leave its current behavior unchanged for this work.

## 4. Use the plan as the worker brief and let workers run verification

Dispatch uses the current plan task. A task ID is enough when only one kind of work is valid. When both a fix and a fresh implementation are possible, select the purpose explicitly. Update the plan before dispatch if requirements change. A fix includes the previous review findings and failed checks.

Workers run the targeted tests needed for TDD and all checks assigned to their task, including lint, typecheck, builds and full suites where specified. Remove the instruction prohibiting workers from running full suites or lint. Workers inspect failures, fix issues in scope and rerun affected checks.

At submission, the harness checks each declared command against the worker’s recorded execution in the specified directory. It verifies the exit status and compares the Git commit and tracked and untracked changes before execution, at completion and at submission. Ignored files and orchestrator artifacts are outside that comparison. A check that is missing, still running, stopped, failed or stale needs attention. The worker can inspect the job output and rerun affected checks. The harness does not repeat the worker’s checks. Final verification remains separate.

## 5A. Simplify command execution and notify workers on completion

Agreed approach, pending implementation. Keep `run` and `job` separate. A normal `run` needs only the command. Return the result directly if it finishes quickly. Otherwise let the same process continue in the background and return a job ID. Notify the worker when it finishes, including the exit status and formatted result, without requiring polling. Deliver the completion once even if the worker also waits explicitly.

Keep explicit background startup for long-lived services and retain manual escalation. Apply a consistent execution timeout independent of the short wait before returning a job ID. Keep `job` controls for waiting, inspecting output and stopping work. Retain output so the worker can request more detail without executing the command again.

## 5B. Keep read-only shell restrictions and close structured tool gaps

Read-only shell requests remain restricted in both `run` and `run_check`. Send independent structured calls together. Use `ls` with a file array for line counts or a directory and `glob` to filter immediate entries. Git status uses porcelain v1. Both status and diff accept a single path or an array of literal paths, and diff accepts `stat`. Arrays are limited to 32 paths. Use `grep` with `filesOnly` for matching names or `before`, `after` and `maxLines` for bounded context.

### Regression cases

The tests in `tests/process/*-audit-cases.test.ts` exercise the 11 original shell requests and their structured equivalents. The two identical porcelain requests are retained because they occurred in separate runs.

| Run and turn | Required coverage |
|---|---|
| `d17b8149` 2 | Count lines across seven named files and list two directories, limiting the first listing to 50 entries. |
| `7df02b40` 2 | Count lines across nine named files without retrieving their contents. |
| `7df02b40` 8 | Filter immediate directory entries by case-insensitive substring. |
| `350764c2` 88 | Show short Git status and diff statistics scoped to multiple files and directories. |
| `23543f6f` 64 and `598b061c` 87 | Return stable, machine-readable Git status equivalent to porcelain output. |
| `fc55742b` 32 | Read one file, list root-level JSON files and read the first 60 lines of another file. |
| `200953ae` 59 | Limit short status to 60 lines, get stats for four paths and full diffs for two paths. |
| `0e476148` 22 | Filter immediate entries by a case-insensitive pattern and recursively return up to 20 distinct filenames matching any of three content patterns. |
| `598b061c` 20 | Return numbered matches with six preceding and twelve following lines, capped at 60 output lines. |
| `55bec946` 32 | Return combined diff statistics for three named files. |

### Future monitoring

Baseline from the 19 repo-agent runs was 11 read-only rejections across 284 `run` attempts. In subsequent audits, compare rejections per 100 attempts and affected runs. Group by requested operation, including compound commands. Check whether the next structured call succeeded, how many retries followed and whether a capability was missing or difficult to discover. Track `run_check` separately. Use recurring gaps to guide tool changes and watch for growth in schema size and invalid arguments.

## 5C. Apply simple validation filters after capture

For a recognized validation command ending in an unambiguous display filter, run the underlying check once. Capture its unfiltered output and actual exit status, build the failure digest, then apply the requested line selection to the displayed output. Keep the digest visible and retain job output for later inspection under 5A. If capture limits omitted bytes, flag the selection as potentially incomplete.

For example, `npm test 2>&1 | tail -40` should return the digest and last 40 lines. A failing test must still fail the check even if its diagnostic precedes those lines.

Support only explicitly recognized forms such as fixed line counts with `head` or `tail` and simple numeric line ranges with `sed -n`. Reject ambiguous pipelines or extra shell actions rather than silently dropping them. Record both requested and executed commands and apply normal validation and approval to the action that will run.

## 6A. Keep retrieval output familiar and reduce repetition

Agreed approach, pending implementation. Prefer established tool output formats that models are likely to recognize. Preserve exact source text, whitespace, line numbers and file attribution. Avoid custom shorthand, summaries of source code and silent omissions. Leave previous conversation messages intact.

- Use native ripgrep `--heading` to print each file path once per group. Preserve the distinction between matches and surrounding lines. Let ripgrep merge overlapping context windows.
- Support filenames-only searches when explicitly requested. Remove redundant metadata while keeping truncation notices and enough information to continue a search. Ensure match counting and truncation still work with headings.
- Keep the numbered `read` format and existing `find` and `ls` output. Keep current default limits. Lower limits are deferred.

Compare the existing and proposed formats on identical tasks. Track actual tokens, follow-up calls, wrong file references, edit failures and task success. The estimated 32.7% reduction in grep output characters measures repeated paths in the audit sample. Token savings and quality effects remain unverified.

## 6B. Simplify prompts and tool schemas

Agreed direction, pending implementation. Simplify the model-facing interface aggressively. Keep tool availability, ordering and definitions fixed throughout each run. Do not load or hide tools by phase. Retain strict runtime validation and generate model-facing definitions from the same schemas.

### Reduce what the model has to specify

- Minimize the system prompt. Keep essential behavior, workflow, repository instructions and task obligations. Describe each tool's purpose once. Put non-obvious constraints and defaults beside the relevant arguments. Remove repeated tool lists and conflicting guidance.
- Infer arguments when the harness has one valid choice. Support command-only `run` under 5A and task-ID-only dispatch under point 4. When both a fix and a fresh implementation are valid for a task under review, preserve the orchestrator's choice.
- Express ordinary verification commands as strings. Resolve the repository root and expected exit code zero in code. Keep explicit working directories where needed and retain structured evidence checks.

### Unify planning

Replace `save_plan` and `update_tasks` with one stable `plan` tool. Support creating a plan, adding tasks individually or in batches, updating or retiring tasks and setting final verification. Validate each change incrementally and retain accepted work when a later submission fails. Allow correction of the failed portion without regenerating the plan. Check dependencies and overall plan validity before dispatch.

### Validate the redesign

Audit parameter usage across roughly 100–200 real runs. Identify redundant fields, repeated defaults and frequent errors. Confirm equivalent coverage before removing functionality, including the cases in 5B. Benchmark the minimal prompt and unified planning tool on comparable tasks. Measure rendered prompt tokens, generated tokens, invalid calls, retries, total calls, elapsed time and task success. Check whether incremental planning increases round trips or misses dependencies.

## 6C. Preserve reasoning throughout the active context

Keep all Qwen3.8-Flash-Next reasoning blocks across tool calls and user turns until the single context-limit-driven compaction described in point 2. Keep `ReasoningContent`, `MaintainPerStepThinking` and `PreserveThinking` enabled, as in the audited presets. This decision leaves generation budgets and reasoning effort unchanged.

Qwen's [official model card](https://huggingface.co/Qwen/Qwen3.8-Flash-Next#disable-preserved-thinking) identifies full retention as the default and highlights its benefits for agent consistency, avoiding repeated reasoning and KV cache reuse. The [official chat template](https://huggingface.co/Qwen/Qwen3.8-Flash-Next/blob/main/chat_template.jinja#L409) includes prior assistant reasoning when `preserve_thinking` is true or omitted. The harness must supply that history in `reasoning_content`.

## 7. Finish worker attempts and hand off unfinished work

Agreed approach, pending implementation. Applies to orchestrated workers.

### A and B. Native finish and report length

Replace freeform JSON submission with a native `finish` tool. Keep it available throughout the run, including when the worker has exhausted its ordinary tool budget. Validate the structured report and verify completed work against the recorded checks from point 4. Encourage concise reports. Record overruns of the 9,000-character target without rejecting a valid report or asking for a rewrite.

### C. Fresh worker on an explicit handoff

When a worker reports it cannot finish via `finish` with status `incomplete`, end that attempt and automatically dispatch a fresh worker for the same task. A failed check alone does not trigger replacement while the worker can still fix it. An incomplete report cannot pass even if every recorded check is green.

Give the new worker a fresh context and turn budget. Preserve the working tree. Supply the current plan task, the blocker, what was tried, remaining work and relevant deviations. Attach measured changes, verification results and outstanding review findings. Keep the original attempt on record. Carry forward the latest handoff without replaying entire conversations or accumulating earlier reports.

Count the replacement against existing attempt, dispatch and time limits. If no attempt remains, return the unresolved task and handoff to the orchestrator. Do not restart cancelled work or bypass approvals. Review the cumulative changes before accepting the task.

### D. Remove terminal synthesis only after validation

Remove the extra terminal synthesis call for orchestrated workers only after proving the replacement preserves usable handoffs. Keep other execution modes unchanged. If an attempt ends without a valid finish, test whether the harness can build an accurate incomplete record from the last valid report, observed changes, checks and termination reason. Explicitly mark missing information.

Regression case `7df02b40` had a recorded incomplete report with five deviations, ten changed paths and two failed checks out of four. Terminal synthesis took three calls. Replay this case and test fresh-worker recovery, a valid oversized report, missing or malformed finish, exhausted budgets and cancellation. Verify the next worker can continue without losing evidence, repeating a failed approach or falsely declaring success. Keep synthesis until those tests pass.

## 8A. Use exact incremental prompt counts

Approved after offline testing on 2026-12-12. Use one model-independent incremental counter for prompt budgeting and reporting. Replace approximate counting and drift allowances once live tests confirm parity with generation. Keep the tokenizer and template resident. No periodic recalibration or fixed overlap.

### Replay findings

Reconstructed Qwen3.8-Flash-Next prompts from the 20 audited transcripts using the installed tokenizer, local template rules, TabbyAPI tool serialization order and the image grid sizes for the two PNGs. Counted 20 initial prompts, three resets after compaction and 1,170 incremental updates. All 1,193 counts matched recorded cached plus newly processed prompt tokens without recalibration. At the end of each of the 23 windows, incremental token IDs matched full local tokenization. Image placeholders represented the correct number of positions, not the live embedding IDs.

Decoding and re-encoding a fixed 30-token overlap kept the same counts on the audited updates but changed token IDs 11 times at split Unicode characters. A synthetic rocket emoji followed by 28 digits produced a one-token undercount when the overlap began inside the emoji. Use original message content and verified block boundaries. A fixed overlap alone cannot guarantee exactness.

### Model-independent boundary detection

An offline TypeScript prototype rendered the installed chat templates and discovered reusable boundaries from each tokenizer's metadata. It used the same logic across models without hardcoded Qwen delimiters. Rendering and image preparation still have to match the active backend.

| Test | Observed result |
|---|---|
| 20 historical QFN runs | All 1,193 counts matched engine usage. Incremental token IDs matched full local encoding at 84 sampled points. |
| Qwen3.8-Flash-Next, Qwen3.8-27B, Qwen3.5-0.8B and Gemma 3 270M IT | All 152 synthetic chat updates and 36 additional template, history and tool variations matched full local encoding. The two Qwen3.8 models share a tokenizer. |
| Five local model directories, four distinct tokenizer files | All 1,620 text boundary cases matched full token IDs, including Unicode, whitespace and incomplete markers. These tokenizers all use BPE. |
| Alpaca template with no usable markers | All 10 prompts required full encoding and matched. |
| VibeVoice ASR | Raw tokenizer tests passed. The TypeScript renderer could not render its template because it lacked the `selectattr` filter. |

The QFN replay encoded 2,542,647 token positions across 104,828,541 cumulative prompt positions, a 97.6% reduction in preflight tokenization volume versus full recounts. This excludes the cost of rendering and comparing the prompt. It does not measure end-to-end latency.

### Approved design and live validation requirements

1. Prepare the entire prompt exactly as generation does, including tool order, preserved reasoning, generation markers, special tokens and image positions. Compare rendered content rather than assuming appended messages leave earlier text unchanged.
2. Discover boundaries from the active tokenizer. The prototype used independent special tokens with exact source offsets and excluded ambiguous markers, normalization-dependent matches, whitespace stripping and overlapping token definitions. Cache cumulative counts at safe offsets. Keep the original text to avoid decode and re-encode errors.
3. Find the common prefix and reuse counts through its last verified boundary. Encode the remaining original text. If no safe boundary exists, encode the whole rendered prompt. Invalidate on changes to the model, tokenizer, template, tool definitions, rendering settings or compacted history.
4. Require parity with actual generation before enabling this for a backend configuration. Full tokenization can resolve uncertain boundaries only when the rendered input is correct. If rendering cannot be reproduced, request an authoritative count from the backend or explicitly report that exact preflight is unavailable. Never label an estimate exact.

TabbyAPI's `/props` can expose the active template, but its chat-form `/v1/token/encode` forces the generation prompt off. Verify live text, tools, images, edits and compaction against generation usage. In particular, the offline image fixture counted QFN image positions and did not test live embeddings. No live backend was listening on the audited port during this investigation.

### Offline CPU and I/O benchmark

On the Ryzen 9 7900X with Node 26.7.0, two batches of three replays each reproduced all 1,193 QFN counts per pass. The second batch measured process CPU separately for ordinary turns and fresh contexts.

| Preflight operation | Observations | Mean elapsed | Mean process CPU |
|---|---:|---:|---:|
| Incremental turn | 3,510 | 4.83 ms | 5.09 ms |
| First prompt or context reset | 69 | 30.06 ms | 31.51 ms |
| All turns | 3,579 | 5.32 ms | 5.61 ms |

Median incremental latency was 4.39 ms and p95 was 9.23 ms. Windows process I/O counters recorded zero read or write operations during both replay batches. Loading the tokenizer and template took 408–411 ms and read 24.46 MiB per process, including two reads of the tokenizer file. Keep them resident. Logical reads can be served from the OS cache.

The measurements include message preparation, rendering, prefix comparison and incremental encoding. They exclude loading the audit database, normal application logging, network requests, live vision processing and model inference.

## 8B. Derive run and task outcomes from recorded evidence

Agreed approach, pending implementation. Persist how execution ended, the worker's structured report, mandatory check results and the review verdict for the applicable attempt. Use one deterministic function in `packages/contracts` for the dashboard, CLI, run reports and historical analytics. Never infer success from answer prose.

For finished worker attempts, apply the following rules in order. Keep all underlying facts visible even when a higher-priority status applies.

1. Explicit user cancellation → Cancelled.
2. Provider crash or unexpected execution error → Execution failed.
3. Approval deadline expired → Approval timeout.
4. Turn or context limit reached, or worker reported incomplete → Incomplete.
5. Mandatory checks failed → Verification failed.
6. Orchestrator rejected the implementation → Review failed.
7. Required verification or review is outstanding → Pending verification or Pending review.
8. Normal completion with all required checks and acceptance review passed → Successful.

Use the specific termination cause to distinguish a crash from a generic failed worker status. Standalone agents that finish normally without independent verification display Completed. Preserve missing historical evidence as unknown.

Keep each attempt's result separate from eventual task success. Match a review to the correct task, purpose and attempt. The implementation `7df02b40` was incomplete with failed checks. The fix `8051984b` passed verification and review, so the overall task succeeded. Track first-attempt success, eventual success and infrastructure failures separately.

## 9. Forward actionable diagnostics for all EXL3 and TabbyAPI failures

Scope is diagnostics only. Leave EXL3 crash fixes, speculative decoding settings and retry behavior unchanged.

Use one shared diagnostic format for known and unexpected errors across backend startup, model loading, request validation, template rendering, tokenization, context limits, vision processing, GPU memory allocation, generation and transport. Preserve existing specific error codes and messages. For unfamiliar exceptions, forward whatever safe detail is available without requiring a new mapping for each exception type. Identify startup failures by backend instance when no request exists.

In run `6dc11af4`, the EXL3 traceback identified an `OverflowError` in `draft_confidence.py` at line 103. TabbyAPI logged the exception locally but returned a generic abort message to the caller. The evidence establishes a failed generation. It does not establish that the entire server exited.

Prefer a sanitized diagnostic sent with the failed request. Include a stable error code, request ID, exception class, concise cause and component or source location when available. Preserve it through the inference client, agent and orchestrator failure reports, CLI, UI and stored run history. Keep full tracebacks in local backend logs. Exclude prompts, credentials and absolute paths from forwarded details.

Use the same diagnostic for streaming and non-streaming failures. If the process exits before it can send an error, report the observed disconnect or confirmed process exit. Attach a backend cause only when it can be attributed to that request. Never guess from the most recent log line.

Validate with representative failures from each stage, including the recorded overflow, an unfamiliar exception, concurrent unrelated failures, missing diagnostics and abrupt disconnects. Confirm the correct error reaches each applicable surface without leaking sensitive content or changing the number of generation attempts.
