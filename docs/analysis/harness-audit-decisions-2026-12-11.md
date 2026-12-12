# Harness audit decisions

## 1. Reconcile worker deviations in the plan

Agreed approach, pending implementation.

The current plan is the source of truth for remaining work. Correct stale instructions in place. Avoid a separate decision ledger or replaying past deviation reports into each worker's prompt.

### Review rule

When a worker reports deviations, the orchestrator checks whether they invalidate any remaining task instructions, acceptance criteria or verification steps. Before passing the review, it uses `update_tasks` to correct all affected tasks.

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

Agreed approach, pending implementation. Remove freeform implementation instructions from dispatch. Build the assignment from the current plan. Update the plan before dispatch if requirements change. Include previous review findings and failed checks on fix attempts.

Workers run the targeted tests needed for TDD and all checks assigned to their task, including lint, typecheck, builds and full suites where specified. Remove the instruction prohibiting workers from running full suites or lint. Workers inspect failures, fix issues in scope and rerun affected checks.

Under the proposed enforcement rule, the harness verifies recorded command results at submission. Match each required check to its command, working directory, expected exit code and workspace state. A background job must have finished. Return missing, failed or stale checks to the worker. Avoid rerunning valid checks automatically. Keep plan-wide final verification separate.

## 5A. Simplify command execution and notify workers on completion

Agreed approach, pending implementation. Keep `run` and `job` separate. A normal `run` needs only the command. Return the result directly if it finishes quickly. Otherwise let the same process continue in the background and return a job ID. Notify the worker when it finishes, including the exit status and formatted result, without requiring polling. Deliver the completion once even if the worker also waits explicitly.

Keep explicit background startup for long-lived services and retain manual escalation. Apply a consistent execution timeout independent of the short wait before returning a job ID. Keep `job` controls for waiting, inspecting output and stopping work. Retain output so the worker can request more detail without executing the command again.

## 5B. Keep read-only shell restrictions and close structured tool gaps

Agreed approach, pending implementation. Keep the read-only restriction on `run` and `run_check`. Use existing structured operations where possible, including multiple independent calls in one response. Add only the capabilities needed to cover the observed requests. Preserve repository boundaries, output limits and the structured Git argument restrictions.

### Regression cases

Use all 11 rejected calls as behavioral test cases. Each reference gives the run prefix and turn. Verify the agent can obtain the requested information through structured calls while the original read-only shell call still fails with a useful tool suggestion.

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
