# Per-chat projection

## Using the switch

Select a saved managed EXL3 model under **Settings → Model presets → Identity & launch**. A ready map reports its size, layer count and rank. Generate a missing map once. Choose a strength above zero and save. The tested starting point for Qwen3.8 27B at 5.00 bpw is 0.05.

Use **Projection** beside the thinking control in a direct chat. It starts off. A running turn keeps its original selection. Settings persist separately for each chat. Changing the selected model or operation preset resets the switch. A missing, deleted or incompatible map cannot silently run stock. Turn off the switch to resume stock.

The first use of a model includes reading the quant shards to check its identity. Each mode may need one prefill. The two modes share a limited cache pool and can evict each other. The scheduler runs a projected job by itself and continues batching ordinary requests. MTP receives no projection hook. Projection currently supports text on a single CUDA device with the matching Qwen dense model, optionally using its native MTP head. Image-bearing requests and other draft architectures are unsupported.

## How it works

SiftKit persists the setting in schema 111 and snapshots it for the turn. It sends the map SHA-256 and preset strength in the top-level `projection` object. The prompt, reasoning policy and sampler stay unchanged. The managed launcher provides the map directory and prepends the configured EXL3 checkout to the child process's Python search path. It applies to managed EXL3 processes. The source defaults to the wheel build checkout in `package.json` and can be selected with `SIFTKIT_EXL3_SOURCE`. The production wheel and normal Tabby configuration stay untouched.

Tabby resolves the map inside the configured directory using the loaded model identity. It validates the digest and the EXL3 profile before binding the request. EXL3 hashes the map digest, strength and original tenant salt into the first cache page and carries the binding through requeues. The stock salt is unchanged. Each later page and recurrent checkpoint inherits the resulting prefix identity.

Starting this version upgrades the local runtime database from 109 or 110 to 111. Back up the runtime database before changing versions if a downgrade may be needed. To disable projection, use the switch. A code rollback alone cannot downgrade the database.

## Validation on the RTX 4090

The live tests used the 27B, greedy decoding, thinking enabled, xhigh effort, 16,384 output tokens and an identical 855-token input. The isolated server used a 24,576-token context, native MTP with four draft tokens, eight hybrid tokens and 8,192 sparse rows. Only complete resident checkpoints were reusable.

| Test | Observed cached prompt tokens |
|---|---|
| FP16, stock → 0.05 → stock → 0.05 → 0.10 → 0.05 | 0, 0, 768, 768, 0, 768 |
| Q8, concurrent stock and 0.05 | 0, 0 |
| Q8, concurrent stock and two 0.05 requests | 768, 768, 768 |
| Q8 after a server restart with disk caching | 768, 768, 768, 768, 768 |

All responses returned 5 for the arithmetic check. The first FP16 projected call took 12.7 seconds with fingerprinting. The warm 0.05 calls took about 0.7 seconds. The Q8 server saved six pages and two recurrent checkpoints. These are cache smoke tests, not throughput guarantees.

The dashboard tests exercise the React controls. An isolated chat route test captures the enabled and disabled configurations at the engine boundary. The real SiftKit streaming inference client also ran against the disposable authenticated Tabby instance through a local test relay. The test relay added authorization and verified the xhigh and projection fields. The normal desktop profile, its 165K context and its RAM disk were not launched.

## Reproduction

From the SiftKit root with an idle GPU and the development sources available, run the following in PowerShell. The two opt-in tests use temporary databases. The calibration test runs the real worker with a recording runtime for model restoration.

```powershell
$env:SIFTKIT_TEST_PROJECTION_MODEL = 'D:\personal\models\elx3\Qwen3.8-27B-exl3-SCP_5.00bpw'
node --test --test-name-pattern 'live 27B projection' tests/preset-runtime-coordinator.test.ts
node --test --test-name-pattern 'live chat binds' tests/status-server-chat-routes.test.ts
Remove-Item Env:SIFTKIT_TEST_PROJECTION_MODEL
node src/test-runner/run-tests.ts --test-timeout=120000 tests/process/projection-maps.test.ts tests/process/build-exllamav3-wheel.test.ts
npm test
npm run test:dashboard
npm run typecheck
npm run lint
```
