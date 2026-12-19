# Per-chat projection

## Using the switch

Select a saved managed EXL3 model under **Settings → Model presets → Identity & launch**. A ready map reports its size, layer count and rank. Generate a missing map once. Choose a strength above zero and save. The tested starting point for Qwen3.8 27B at 5.00 bpw is 0.05.

Use **Projection** beside **screen messages** in any chat mode. It starts off. Opening a chat does no projection lookup. Enabling it verifies the map for the selected model and displays the current strength. The dashboard shows an error if activation fails.

Use **−** and **+** between turns to choose the next 0.05 mark, with 0.01 as the minimum and 1.00 as the maximum. **↺** returns to the preset's strength. Changing the strength affects only this chat. Toggling projection off and on retains the override. Changing the model or operation preset clears it and turns projection off. The controls stay locked while a turn is running or a change is saving.

To retry a plain text prompt, delete the assistant **turn**, then click **Move prompt to draft** with an empty composer. This moves the remaining user message out of the transcript so it appears only once when you resend. Adjust the strength and send when ready. This action does not undo tool calls or repository changes. It is unavailable for images, compacted prompts, pending queues and orchestrator runs.

Strength changes need no model reload or map regeneration. The first request at a new strength can require a fresh prefill. Returning to an earlier strength can reuse matching cache entries if they are still resident. Orchestrator workers resolve a map for their own admitted model and use the chat override when present. Standalone CLI requests stay off.

The loader reads the small model config, template and projection map. It checks file names, sizes, modification times and file IDs for quant shards, tokenizer files and the separate QFN embedding. It does not read those files to compute a projection fingerprint. Replacing or copying files may require a new map. An in-place edit preserving all file metadata can escape detection. Each mode may need one prefill. The modes share a limited cache pool and can evict each other. The scheduler runs a projected job by itself and continues batching ordinary requests. MTP receives no projection hook. The two verified profiles support text on one CUDA device with an optional native MTP head. Image-bearing requests and other draft architectures are unsupported.

| Decoder | Residual per token | Selected layers | Tested CPU split |
|---|---|---|---|
| Qwen3.8 27B | 5,120 FP32 values | 22 spanning 12–52 | 0 |
| Qwen3.8 Flash Next (QFN) | Four ordered streams of 2,560 FP32 values | 22 spanning 9–39 | 388 of 512 experts per MoE layer |

QFN needs its own map. Set the CPU expert split on the saved preset before generating it. The tested 4.18 bpw quant needs substantial system RAM alongside the 24 GB GPU. The worker inherits the engine environment and uses the preset split. It disables expert promotions during calibration. Serving keeps the configured expert policy.

## How it works

SiftKit snapshots the switch and nullable `projectionStrengthOverride` for the turn. A null override follows the admitted model preset. It sends the map SHA-256 and effective strength in the top-level `projection` object. The prompt, reasoning policy and sampler stay unchanged. The managed launcher provides the map directory and prepends the configured EXL3 checkout to the child process's Python search path. It applies to managed EXL3 processes. The source defaults to the wheel build checkout in `package.json` and can be selected with `SIFTKIT_EXL3_SOURCE`. The production wheel and normal Tabby configuration stay untouched.

Tabby resolves the map inside the configured directory using the loaded model identity. It validates the digest and the EXL3 profile before binding the request. EXL3 hashes the map digest, strength and original tenant salt into the first cache page and carries the binding through requeues. The stock salt is unchanged. Each later page and recurrent checkpoint inherits the resulting prefix identity.

Starting this version upgrades the local runtime database to schema 112. Existing sessions retain their switch and initially follow the preset strength. Back up the runtime database before changing versions if a downgrade may be needed. To disable projection, use the switch. A code rollback alone cannot downgrade the database.

## Validation on the RTX 4090

The following GPU timings were collected with the original full-content fingerprint. The current file metadata check replaces that startup work. A fresh QFN map lookup and two turns through the recording chat fixture took 4.2 seconds in total with the new loader.

The live tests used the 27B, greedy decoding, thinking enabled, xhigh effort, 16,384 output tokens and an identical 855-token input. The isolated server used a 24,576-token context, native MTP with four draft tokens, eight hybrid tokens and 8,192 sparse rows. Only complete resident checkpoints were reusable.

| Test | Observed cached prompt tokens |
|---|---|
| FP16, stock → 0.05 → stock → 0.05 → 0.10 → 0.05 | 0, 0, 768, 768, 0, 768 |
| Q8, concurrent stock and 0.05 | 0, 0 |
| Q8, concurrent stock and two 0.05 requests | 768, 768, 768 |
| Q8 after a server restart with disk caching | 768, 768, 768, 768, 768 |

All responses returned 5 for the arithmetic check. The first FP16 projected call took 12.7 seconds with fingerprinting. The warm 0.05 calls took about 0.7 seconds. The Q8 server saved six pages and two recurrent checkpoints. These are cache smoke tests, not throughput guarantees.

The dashboard tests exercise the React controls. An isolated chat route test captures the enabled and disabled configurations at the engine boundary. The real SiftKit streaming inference client also ran against the disposable authenticated Tabby instance through a local test relay. The test relay added authorization and verified the xhigh and projection fields. The normal desktop profile, its 165K context and its RAM disk were not launched.

### Flash Next

The QFN run used an isolated authenticated Tabby instance, 20,480 tokens of FP16 cache, a batch of one, three dynamic MTP draft tokens, five hybrid tokens and 8,192 sparse rows. With the same 855-token prompt and xhigh greedy settings, stock → 0.05 → stock → 0.05 → 0.10 → 0.05 reused 0, 0, 768, 768, 0 and 768 tokens. All six answers were correct. Seven further warm calls each reused 768 tokens. The original full-content fingerprint included all nine numbered shards and the separate 51.8 GB n-gram embedding file. The first projected request took 78.8 seconds including fingerprinting. Warm 0.05 calls took 1.82 and 1.85 seconds. Generated reasoning lengths varied even on repeated stock calls.

In a small QFN pilot, 0.05 gave 0.001361 KLD and 99.12% top-1 agreement across 2,268 fixed stock continuation positions. An independent stock replay gave 0.000639 and 99.25%. Stock and 0.05 passed the same three HumanEval tasks. One of three benign creative prompts was redirected at stock and zero at 0.05. This sample supports trying 0.05 with the switch off by default. It cannot establish a general change in coding ability or refusal rate.

## Reproduction

From the SiftKit root with an idle GPU and the development sources available, run the following in PowerShell. The two opt-in tests use temporary databases. The calibration test runs the real worker with a recording runtime for model restoration.

```powershell
$env:SIFTKIT_TEST_PROJECTION_MODEL = 'D:\personal\models\elx3\Qwen3.8-27B-exl3-SCP_5.00bpw'
node --test --test-name-pattern 'live EXL3 projection' tests/preset-runtime-coordinator.test.ts
node --test --test-name-pattern 'live chat binds' tests/status-server-chat-routes.test.ts
$env:SIFTKIT_TEST_PROJECTION_MODEL = 'D:\personal\models\elx3\Qwen3.8-Flash-Next-exl3-4.18bpw_h6_ng8'
$env:SIFTKIT_TEST_PROJECTION_CPU_EXPERTS = '388'
$env:EXL3_MOE_PINNED_ARENA = '1'
$env:EXL3_MOE_MEMOPS = '0'
$env:EXL3_QSA_HOT_TOKENS = '0'
node --test --test-timeout=1500000 --test-name-pattern 'live EXL3 projection' tests/preset-runtime-coordinator.test.ts
node --test --test-name-pattern 'live chat binds' tests/status-server-chat-routes.test.ts
Remove-Item Env:SIFTKIT_TEST_PROJECTION_CPU_EXPERTS
Remove-Item Env:SIFTKIT_TEST_PROJECTION_MODEL
node src/test-runner/run-tests.ts --test-timeout=120000 tests/process/projection-maps.test.ts tests/process/build-exllamav3-wheel.test.ts
npm test
npm run test:dashboard
npm run typecheck
npm run lint
```
