# Remaining harness work

## Compare EXL3 generation speed with different hot cache sizes

Benchmark `EXL3_QSA_HOT_TOKENS` at `0` (off), `4096` and `8192` with 12 KV layers offloaded. Keep the preset and prompts identical. Compare median generation tokens per second across repeated short and long context runs. Record peak VRAM and any load failures.

## Monitor read-only shell rejections

Compare rejections per 100 attempts and affected runs with the baseline of 11 rejections across 284 attempts in 19 repo-agent runs. Track `run_check` separately. Group requests by operation, including compound commands. Check whether the next structured call succeeded, how many retries followed and which capabilities were missing or hard to discover. Watch schema size and invalid arguments.

## Validate retrieval quality

Compare live follow-up calls, file attribution mistakes, edit failures and task success on equivalent searches.

## Measure planning quality

Benchmark comparable live tasks with the fixed tool set. Compare rendered and generated tokens, invalid calls, retries, total calls, elapsed time and task success. Check whether incremental planning increases round trips or misses dependencies.

## Validate live prompt counts and switch budgeting

Handle serialized tool arguments and live image embeddings. Compare incremental token IDs with full encoding and counts with actual generation usage across longer conversations and each backend configuration. Cover text, tools, preserved reasoning, edits and compaction. Verify the active template, generation markers and image positions.

Only after parity, use one resident counter for budgeting and reporting. Remove estimates and drift allowances. If rendering cannot be reproduced, request an authoritative backend count or report that exact preflight is unavailable. Use a maintained tokenizer binding before shipping.

## Separate work

- Redesign the approval reviewer.
