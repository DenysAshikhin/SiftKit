# Remaining harness work

## 2. Measure prompt cache retention

Test the 20 GiB RAM disk cache with two full contexts when GPU use is available.

1. Use the same model, FP16 cache and 2,048-token checkpoint interval. Build two distinct prompts near the full 200,000-token model limit, allowing room for generation. Keep each prefix stable and confirm neither prompt was compacted.
2. Warm A, then B. Alternate A and B several times in the same backend process. Compare against consecutive requests to each prompt without switching.
3. Record actual prompt tokens, cached and newly processed tokens, prefill time, restored pages and checkpoints, peak GPU and host memory, and RAM disk bytes used after each switch. Distinguish allocated RAM disk capacity from occupied space.
4. Determine whether both contexts resume consistently. If 20 GiB saturates or either prefix is lost, repeat with enough capacity to measure uncapped usage. Report the smallest tested budget that retains both, peak usage and headroom. Do not infer required capacity from a full disk alone.

## 3. Redesign the approval reviewer separately

## 5B. Monitor read-only shell rejections

Compare rejections per 100 attempts and affected runs with the baseline of 11 rejections across 284 attempts in 19 repo-agent runs. Track `run_check` separately. Group requests by operation, including compound commands. Check whether the next structured call succeeded, how many retries followed and which capabilities were missing or hard to discover. Watch schema size and invalid arguments.

## 6A. Keep retrieval output familiar and reduce repetition

Prefer established tool output formats that models are likely to recognize. Preserve exact source text, whitespace, line numbers and file attribution. Avoid custom shorthand, summaries of source code and silent omissions. Leave previous conversation messages intact.

- Use native ripgrep `--heading` to print each file path once per group. Preserve the distinction between matches and surrounding lines. Let ripgrep merge overlapping context windows.
- Support filenames-only searches when explicitly requested. Remove redundant metadata while keeping truncation notices and enough information to continue a search. Ensure match counting and truncation still work with headings.
- Keep the numbered `read` format and existing `find` and `ls` output. Keep current default limits. Lower limits are deferred.

Compare live follow-up calls, file attribution mistakes, edit failures and task success on equivalent searches.

## 6B. Simplify prompts and tool schemas

Simplify the model-facing interface aggressively. Keep tool availability, ordering and definitions fixed throughout each run. Do not load or hide tools by phase. Retain strict runtime validation and generate model-facing definitions from the same schemas.

### Reduce what the model has to specify

- Minimize the system prompt. Keep essential behavior, workflow, repository instructions and task obligations. Describe each tool's purpose once. Put non-obvious constraints and defaults beside the relevant arguments. Remove repeated tool lists and conflicting guidance.
- Infer arguments when the harness has one valid choice. Support command-only `run` under 5A and task-ID-only dispatch under point 4. When both a fix and a fresh implementation are valid for a task under review, preserve the orchestrator's choice.
- Express ordinary verification commands as strings. Resolve the repository root and expected exit code zero in code. Keep explicit working directories where needed and retain structured evidence checks.

### Unify planning

Replace `save_plan` and `update_tasks` with one stable `plan` tool. Support creating a plan, adding tasks individually or in batches, updating or retiring tasks and setting final verification. Validate each change incrementally and retain accepted work when a later submission fails. Allow correction of the failed portion without regenerating the plan. Check dependencies and overall plan validity before dispatch.

### Validate the redesign

Audit parameter usage across roughly 100–200 real runs. Identify redundant fields, repeated defaults and frequent errors. Confirm equivalent coverage before removing functionality, including the cases in 5B. Benchmark the minimal prompt and unified planning tool on comparable tasks. Measure rendered prompt tokens, generated tokens, invalid calls, retries, total calls, elapsed time and task success. Check whether incremental planning increases round trips or misses dependencies.

## 7. Finish worker attempts and hand off unfinished work

Applies to orchestrated workers.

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

Use one resident, model-independent incremental counter for budgeting and reporting. Replace estimates and drift allowances only after live parity. Do not use fixed overlap or periodic recalibration.

1. Prepare the entire prompt exactly as generation does, including tool order, preserved reasoning, generation markers, special tokens and image positions. Compare rendered content rather than assuming appended messages leave earlier text unchanged.
2. Discover boundaries from the active tokenizer. The prototype used independent special tokens with exact source offsets and excluded ambiguous markers, normalization-dependent matches, whitespace stripping and overlapping token definitions. Cache cumulative counts at safe offsets. Keep the original text to avoid decode and re-encode errors.
3. Find the common prefix and reuse counts through its last verified boundary. Encode the remaining original text. If no safe boundary exists, encode the whole rendered prompt. Invalidate on changes to the model, tokenizer, template, tool definitions, rendering settings or compacted history.
4. Require parity with actual generation before enabling this for a backend configuration. Full tokenization can resolve uncertain boundaries only when the rendered input is correct. If rendering cannot be reproduced, request an authoritative count from the backend or explicitly report that exact preflight is unavailable. Never label an estimate exact.

TabbyAPI's `/props` can expose the active template, but its chat-form `/v1/token/encode` forces the generation prompt off. Verify live text, tools, images, edits and compaction against generation usage. Test live image embeddings.

## 8B. Derive run and task outcomes from recorded evidence

Persist how execution ended, the worker's structured report, mandatory check results and the review verdict for the applicable attempt. Use one deterministic function in `packages/contracts` for the dashboard, CLI, run reports and historical analytics. Never infer success from answer prose.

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

Test the generic abort from `6dc11af4` with and without its `OverflowError` at `draft_confidence.py:103`. Treat it as a failed generation unless a process exit is confirmed.

Prefer a sanitized diagnostic sent with the failed request. Include a stable error code, request ID, exception class, concise cause and component or source location when available. Preserve it through the inference client, agent and orchestrator failure reports, CLI, UI and stored run history. Keep full tracebacks in local backend logs. Exclude prompts, credentials and absolute paths from forwarded details.

Use the same diagnostic for streaming and non-streaming failures. If the process exits before it can send an error, report the observed disconnect or confirmed process exit. Attach a backend cause only when it can be attributed to that request. Never guess from the most recent log line.

Validate with representative failures from each stage, including the recorded overflow, an unfamiliar exception, concurrent unrelated failures, missing diagnostics and abrupt disconnects. Confirm the correct error reaches each applicable surface without leaking sensitive content or changing the number of generation attempts.
