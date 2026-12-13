# Remaining harness work

## Measure prompt cache retention

Test the 20 GiB RAM disk cache with two full contexts when GPU use is available.

1. Use the same model, FP16 cache and 2,048-token checkpoint interval. Build two distinct prompts near the full 200,000-token model limit, allowing room for generation. Keep each prefix stable and confirm neither prompt was compacted.
2. Warm A, then B. Alternate A and B several times in the same backend process. Compare against consecutive requests to each prompt without switching.
3. Record actual prompt tokens, cached and newly processed tokens, prefill time, restored pages and checkpoints, peak GPU and host memory, and RAM disk bytes used after each switch. Distinguish allocated RAM disk capacity from occupied space.
4. Determine whether both contexts resume consistently. If 20 GiB saturates or either prefix is lost, repeat with enough capacity to measure uncapped usage. Report the smallest tested budget that retains both, peak usage and headroom. Do not infer required capacity from a full disk alone.

## Monitor read-only shell rejections

Compare rejections per 100 attempts and affected runs with the baseline of 11 rejections across 284 attempts in 19 repo-agent runs. Track `run_check` separately. Group requests by operation, including compound commands. Check whether the next structured call succeeded, how many retries followed and which capabilities were missing or hard to discover. Watch schema size and invalid arguments.

## Validate retrieval quality

Compare live follow-up calls, file attribution mistakes, edit failures and task success on equivalent searches.

## Measure planning quality

Benchmark comparable live tasks with the fixed tool set. Compare rendered and generated tokens, invalid calls, retries, total calls, elapsed time and task success. Check whether incremental planning increases round trips or misses dependencies.

## Validate live prompt counts and switch budgeting

Compare incremental token IDs with full encoding and counts with actual generation usage for each backend configuration. Cover text, tools, preserved reasoning, edits, compaction and live image embeddings. Verify the active template, generation markers and image positions. TabbyAPI's chat-form token endpoint omits the generation prompt.

Only after parity, use one resident counter for budgeting and reporting. Remove estimates and drift allowances. If rendering cannot be reproduced, request an authoritative backend count or report that exact preflight is unavailable. Use a maintained tokenizer binding before shipping.

## Separate work

- Redesign the approval reviewer.
