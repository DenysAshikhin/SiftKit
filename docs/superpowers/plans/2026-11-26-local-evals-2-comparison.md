# Local Evals 2: Paired Comparison Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the same frozen samples against two or more variants of a model preset, one variant at a time, and report paired differences with coverage, errors and intervals.

**Architecture:** The bench route accepts a whitelisted set of per-request preset overrides, so a variant is a saved preset plus overrides and saved config is never edited. In Python, one manifest shape and one runner serve both a single-model suite run and a multi-variant experiment; work is split into `(variant, task, repeat)` units written atomically, which is what makes resume duplicate-free. Statistics and comparison are pure functions over normalized records.

**Tech Stack:** As plan 1. No new dependencies; statistics use the standard library.

**Spec:** `docs/superpowers/specs/2026-11-26-local-evals-design.md`
**Depends on:** `docs/superpowers/plans/2026-11-26-local-evals-1-core.md`, complete and green.

## Ground rules for every task

- Do not commit. Do not use worktrees. Temporary files go in `.scratch/local-evals/` and are deleted at the end.
- Before editing `src/` or `packages/contracts/src/`, check whether the status server on :4765 is a watched one (`npm start` without `--stable`, or one the desktop shell spawned): an edit restarts a watched server and kills the run. If it is watched, stop and ask. A server started with `--stable` does not reload on edits; proceed.
- TypeScript: no `any`, no type assertions, no non-null assertions; parse IO with zod; comments one or two lines.
- Python: `pyright` strict, `ruff` clean, no `# type: ignore`. Only `evaluators/inspect_eval.py` and `tasks/inspect_bindings.py` import `inspect_ai`.
- Python commands run from `local-evals/` with the venv active.
- No model is loaded and no dataset is downloaded by a test. Steps that need either say so and are skipped, with the reason recorded, when not authorized.

## Task format

Each task gives the goal, the files, the decisions already made (names, signatures, schemas, formulas, file contents), the failing test and the acceptance criteria. Test code and contracts are exact. Implementation bodies are left to the implementer and must satisfy the tests without widening the stated interfaces. Every task follows the same cycle: write the test, run it and see it fail for the stated reason, implement, run it and see it pass.

## What plan 1 provides

| Name | Where | Used here for |
|---|---|---|
| `BenchClient`, `Identity`, `ChatResponse` | `siftkit.py` | Overrides are added to its calls. |
| `Evaluator`, `TaskRunRequest`, `RawLogRef`, `LiveModel`, `MockModel`, `classify_status` | `evaluators/base.py` | Gains sample listing, metrics, content hashes; `LiveModel` gains overrides. |
| `InspectEvaluator` | `evaluators/inspect_eval.py` | Same. |
| `EvaluatedSample`, `SampleRecord`, `MODEL_OUTCOMES` | `records.py` | `EvaluatedSample` gains `metrics` and `content_hash`; `SampleRecord` inherits them. |
| `ResolvedManifest`, `Suite`, `SuiteTask`, `TaskSpec`, `TaskCatalog` | `config.py` | Replaced or extended as stated in Tasks 6 and 8. |
| `RunStore` | `runstore.py` | Gains unit files and variant directories. |
| `run_suite`, `prepare_target`, `LiveTarget`, `MockTarget` | `runner.py` | Replaced by `run_manifest` in Task 9. |
| `summarize`, `render_markdown`, `render_csv` | `report.py` | Called once per variant. |
| `FakeBench`, `capture_server` | `tests/` | Extended. |

## File map

| File | Responsibility |
|---|---|
| `packages/contracts/src/bench.ts` (modify) | Override header name, override schema, identity carries overrides. |
| `src/lib/model-request-intent.ts` (modify) | `modelPresetOverrides` on the intent. |
| `src/status-server/model-request-context.ts` (modify) | Applies overrides to a clone of the selected preset. |
| `src/status-server/routes/bench.ts` (modify) | Reads the header, rejects unloadable variants with 400. |
| `tests/model-request-context.test.ts`, `tests/bench-route.e2e.test.ts` (modify) | Tests. |
| `local-evals/src/local_evals/siftkit.py` (modify) | Overrides on every call. |
| `local-evals/src/local_evals/evaluators/base.py`, `inspect_eval.py` (modify) | `list_samples`, one task builder, metrics, content hash, variant overrides. |
| `local-evals/src/local_evals/samples.py` (create) | Seeded stratified selection, frozen sample manifests. |
| `local-evals/src/local_evals/config.py` (modify) | `Variant`, experiment file, one resolved manifest for both run kinds. |
| `local-evals/src/local_evals/runner.py` (replace) | `run_manifest`: variants, units, repeats, resume. |
| `local-evals/src/local_evals/tasks/tools.py` (create) | Mock tools, tool-case fixtures and scorer as plain functions. |
| `local-evals/src/local_evals/planning.py` (create) | Planned work, variant diffs, warnings, time range. |
| `local-evals/src/local_evals/stats.py` (create) | Exact McNemar, Wilson interval, paired cluster bootstrap. |
| `local-evals/src/local_evals/compare.py` (create) | Compatibility check and paired comparison. |
| `local-evals/src/local_evals/report.py`, `cli.py` (modify) | Multi-variant report; `freeze`, `plan`, `run --experiment`, `resume`, `compare`. |
| `local-evals/fixtures/tools/v1.jsonl` (create) | Mock-tool cases. |
| `local-evals/manifests/` (create) | Frozen sample manifests: ids and content hashes only. |
| `local-evals/configs/suites/{quick,standard}.yaml`, `configs/experiments/*.yaml`, `configs/estimates.yaml` (create) | Suites, experiments, planning assumptions. |

---

### Task 1: Override schema, request intent and context resolution

**Goal:** A request intent can carry overrides for the model preset it names. They apply to a clone of that preset for this request only.

**Files:**
- Modify: `packages/contracts/src/bench.ts`
- Modify: `src/lib/model-request-intent.ts`
- Modify: `src/status-server/model-request-context.ts`
- Test: `tests/model-request-context.test.ts`

**Decisions:**

Add to `packages/contracts/src/bench.ts`. The schema is derived from the preset schema, so the field types are never restated:

```ts
/** Request header carrying a JSON object of preset overrides for one benchmark request. */
export const BENCH_OVERRIDES_HEADER = 'x-siftkit-bench-overrides';

/** The load-affecting preset fields a benchmark variant may change. Sampling and reasoning fields are not here: the request carries those. */
export const BenchPresetOverridesSchema = ModelRuntimePresetSchema.pick({
  Model: true, ModelPath: true, NumCtx: true, KvCacheQuantization: true, NcpuMoe: true, UBatchSize: true,
  ParallelSlots: true, SpeculativeEnabled: true, SpeculativeDraftMax: true, SpeculativeDynamic: true,
  HybridDraftTokens: true, SparseDraftHead: true, DiskCacheDir: true, RamDiskCache: true,
}).partial();
export type BenchPresetOverrides = z.infer<typeof BenchPresetOverridesSchema>;
```

Change the identity schemas in the same file:

```ts
export const BenchIdentityRequestSchema = z.strictObject({
  model: z.string().min(1),
  overrides: BenchPresetOverridesSchema.optional(),
});
// in BenchIdentityResponseSchema:
  requested: z.strictObject({ presetId: z.string(), overrides: BenchPresetOverridesSchema, settings: ModelRuntimePresetSchema }),
```

`ModelRequestIntentSchema` gains `modelPresetOverrides: BenchPresetOverridesSchema.optional()`.

In `resolveModelRequestContext`, after the preset is selected (all three existing branches) and before the execution config is cloned:
- overrides with at least one key and no `intent.modelPresetId` throw `Model preset overrides require modelPresetId.`;
- otherwise `modelPreset` becomes `{ ...modelPreset, ...intent.modelPresetOverrides }`;
- nothing else changes. The existing `ModelRequestContextSchema.parse` then validates the overridden preset inside the execution config, so a combination the config schema forbids is an error here.

If `pick` on the strict preset schema does not stay strict in this zod version (the unknown-key test below fails), append `.strict()` to the override schema.

**Failing test:** append to `tests/model-request-context.test.ts`:

```ts
test('model preset overrides apply to a clone of the selected preset and never to saved config', () => {
  const config = createPresetRoutingConfig();
  const [selected] = config.Server.ModelPresets.Presets;
  assert.ok(selected);
  const saved = JSON.stringify(config);
  const otherKv = selected.KvCacheQuantization === 'f16' ? 'q8_0' : 'f16';

  const context = resolveModelRequestContext(config, getActiveModelPreset(config), {
    presetId: null,
    model: null,
    modelPresetId: selected.id,
    modelPresetOverrides: { NumCtx: selected.NumCtx + 4096, KvCacheQuantization: otherKv },
  });

  assert.equal(context.modelPreset.id, selected.id);
  assert.equal(context.modelPreset.NumCtx, selected.NumCtx + 4096);
  assert.equal(context.modelPreset.KvCacheQuantization, otherKv);
  assert.equal(context.modelPreset.Temperature, selected.Temperature);
  assert.deepEqual(findModelPreset(context.config, selected.id), context.modelPreset);
  assert.equal(JSON.stringify(config), saved);
});

test('model preset overrides need a named model preset and must keep the config valid', () => {
  const config = createPresetRoutingConfig();
  const [selected] = config.Server.ModelPresets.Presets;
  assert.ok(selected);
  const applied = getActiveModelPreset(config);

  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: null, model: null, modelPresetOverrides: { NumCtx: 8192 } }),
    /require modelPresetId/u,
  );
  assert.throws(
    () => resolveModelRequestContext(config, applied, {
      presetId: null, model: null, modelPresetId: selected.id,
      modelPresetOverrides: { RamDiskCache: true, DiskCacheDir: 'C:\\exl3-cache' },
    }),
    /two disk caches/u,
  );
  const unchanged = resolveModelRequestContext(config, applied, {
    presetId: null, model: null, modelPresetId: selected.id, modelPresetOverrides: {},
  });
  assert.deepEqual(unchanged.modelPreset, selected);
});
```

Run: `npm run typecheck:test` — expected FAIL: `modelPresetOverrides` is not a property of the intent.
After implementing: `node .\src\test-runner\run-tests.ts model-request-context` — expected: all pass.

**Acceptance:** the override schema rejects `{ Temperature: 0.2 }`; saved config is byte-identical after a resolution with overrides; every existing test in the file still passes.

---

### Task 2: Overrides on the bench route

**Goal:** `chat/completions` and `token/encode` read overrides from the request header, `identity` reads them from its body, and a variant that cannot be loaded is a 400 before anything is queued.

**Files:**
- Modify: `src/status-server/routes/bench.ts`
- Test: `tests/bench-route.e2e.test.ts`

**Decisions:**

- `requestJsonWithHeaders(url, options)` in `tests/helpers/dashboard-http.ts` already accepts request `headers`; no helper change is needed.
- New function in `bench.ts`: `readBenchOverrides(req: IncomingMessage): BenchPresetOverrides`. No header returns `{}`. A header that is not JSON, or that fails `BenchPresetOverridesSchema`, throws an `Error` whose message starts with `Invalid X-SiftKit-Bench-Overrides:` followed by the cause.
- `admitBenchRequest(ctx, req, res, presetId, overrides)` builds the intent `{ presetId: null, model: null, modelPresetId: presetId, modelPresetOverrides: overrides }`. Inside its existing preview `try` it also calls `benchResidencyHash(ctx, target.modelPreset)`, so a preset the adapter cannot turn into a load request (a model path outside the model root, a KV mode with no draft cache mode) is answered with 400 and the adapter's message.
- Chat and token-encode handlers call `readBenchOverrides` first and answer 400 with its message on failure.
- Identity takes `overrides` from the parsed body, resolves with the same intent, wraps the residency computation in the same 400 handling, and returns `requested.overrides` (the parsed overrides, `{}` when none).
- The upstream request never carries the header: `proxyStreamingRequest` already forwards only `content-type`, `accept` and `authorization`. No code is needed.
- Overrides do not persist. A following request without the header targets the saved preset and reloads it.

**Failing test:** add `BENCH_OVERRIDES_HEADER` to the contracts import in `tests/bench-route.e2e.test.ts` and append:

```ts
function postBenchWith(
  server: PassthroughServer,
  path: string,
  body: JsonValue,
  overridesHeader: string,
): Promise<HeaderedJsonResponse> {
  return requestJsonWithHeaders(`${server.baseUrl}/bench/v1${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    timeoutMs: BENCH_TIMEOUT_MS,
    headers: { [BENCH_OVERRIDES_HEADER]: overridesHeader },
  });
}

test('bench overrides load a variant of a saved preset without touching saved config', async () => {
  await using server = await startBenchServer();
  const savedBefore = JSON.stringify(readConfig(getConfigPath()).Server.ModelPresets);
  const base = await postBench(server, '/chat/completions', chatBody('default'));
  const launchesBefore = server.launcher.launches.length;

  const variant = await postBenchWith(server, '/chat/completions', chatBody('default'), JSON.stringify({ NumCtx: 16_000 }));

  assert.equal(variant.statusCode, 200, JSON.stringify(variant.body));
  assert.notEqual(variant.headers[BENCH_RESIDENCY_HEADER], base.headers[BENCH_RESIDENCY_HEADER]);
  assert.ok(server.launcher.launches.length > launchesBefore, 'the variant was loaded');
  assert.equal(JSON.stringify(readConfig(getConfigPath()).Server.ModelPresets), savedBefore);

  const asVariant = BenchIdentityResponseSchema.parse(
    (await postBench(server, '/identity', { model: 'default', overrides: { NumCtx: 16_000 } })).body,
  );
  const asSaved = BenchIdentityResponseSchema.parse((await postBench(server, '/identity', { model: 'default' })).body);
  assert.deepEqual(asVariant.requested.overrides, { NumCtx: 16_000 });
  assert.equal(asVariant.requested.settings.NumCtx, 16_000);
  assert.equal(asVariant.resident.matches, true);
  assert.equal(asVariant.resident.card?.max_seq_len, 16_000);
  assert.equal(asVariant.residency.keyHash, variant.headers[BENCH_RESIDENCY_HEADER]);
  assert.deepEqual(asSaved.requested.overrides, {});
  assert.equal(asSaved.resident.matches, false);
});

test('a KV-cache override changes the cache mode the engine reports', async () => {
  await using server = await startBenchServer();
  await postBench(server, '/chat/completions', chatBody('default'));
  const saved = BenchIdentityResponseSchema.parse((await postBench(server, '/identity', { model: 'default' })).body);
  const overrides = { KvCacheQuantization: saved.requested.settings.KvCacheQuantization === 'f16' ? 'q8_0' : 'f16' };

  const chat = await postBenchWith(server, '/chat/completions', chatBody('default'), JSON.stringify(overrides));
  const variant = BenchIdentityResponseSchema.parse(
    (await postBench(server, '/identity', { model: 'default', overrides })).body,
  );

  assert.equal(chat.statusCode, 200, JSON.stringify(chat.body));
  assert.equal(variant.resident.matches, true);
  assert.ok(saved.resident.card);
  assert.ok(variant.resident.card);
  assert.notEqual(variant.resident.card.cache_mode, saved.resident.card.cache_mode);
});

test('bench overrides that are malformed, outside the whitelist or unloadable are rejected before any load', async () => {
  await using server = await startBenchServer();
  await postBench(server, '/chat/completions', chatBody('default'));
  const launchesBefore = server.launcher.launches.length;
  const send = (header: string) => postBenchWith(server, '/chat/completions', chatBody('default'), header);

  const sampling = await send(JSON.stringify({ Temperature: 0.2 }));
  assert.equal(sampling.statusCode, 400);
  assert.match(String(sampling.body.error), /X-SiftKit-Bench-Overrides.*Temperature/isu);
  assert.equal((await send('{not json')).statusCode, 400);
  assert.equal((await send(JSON.stringify({ NumCtx: 'big' }))).statusCode, 400);
  const conflicting = await send(JSON.stringify({ RamDiskCache: true, DiskCacheDir: 'C:\\exl3-cache' }));
  assert.equal(conflicting.statusCode, 400);
  assert.match(String(conflicting.body.error), /two disk caches/u);
  const outside = await send(JSON.stringify({ ModelPath: 'C:\\elsewhere\\model' }));
  assert.equal(outside.statusCode, 400);
  assert.match(String(outside.body.error), /inside ModelRoot/u);
  const identity = await postBench(server, '/identity', { model: 'default', overrides: { Temperature: 0.2 } });
  assert.equal(identity.statusCode, 400);
  const encode = await postBenchWith(server, '/token/encode', { model: 'default', text: 'abcd' }, '{not json');
  assert.equal(encode.statusCode, 400);

  assert.equal(server.launcher.launches.length, launchesBefore);
});
```

Add a fourth test, `every whitelisted override changes the residency identity`, written against the fixture preset:
- Read the saved settings from `identity`. For each row below, request `identity` twice, with the base overrides and with the changed overrides, and assert the two `residency.keyHash` values differ.

| Key under test | Base overrides | Changed overrides |
|---|---|---|
| `Model` | `{}` | `{ Model: 'bench-renamed' }` |
| `NumCtx` | `{}` | `{ NumCtx: saved + 4096 }` |
| `KvCacheQuantization` | `{}` | the other of `f16` / `q8_0` |
| `NcpuMoe` | `{}` | `{ NcpuMoe: saved + 8 }` |
| `UBatchSize` | `{}` | `{ UBatchSize: saved * 2 }` |
| `ParallelSlots` | `{}` | `{ ParallelSlots: saved + 1 }` |
| `SpeculativeEnabled` | `{}` | the negation |
| `SpeculativeDraftMax` | `{}` | `{ SpeculativeDraftMax: saved + 1 }` |
| `HybridDraftTokens` | `{}` | `{ HybridDraftTokens: saved + 1 }` |
| `SpeculativeDynamic` | `{ SpeculativeEnabled: true }` | plus the negated `SpeculativeDynamic` |
| `SparseDraftHead` | `{ SpeculativeEnabled: true }` | plus `SparseDraftHead: saved + 1024` |
| `RamDiskCache` | `{}` | the negation |
| `DiskCacheDir` | `{ RamDiskCache: false }` | plus `DiskCacheDir: 'C:\\exl3-cache-b'` |

- `ModelPath` is covered by the 400 case above; the fixture has one model directory.
- If a row is rejected with 400 because the fixture preset cannot take that value (for example a KV mode without a draft cache mode when drafting is switched on), change the row's values until both requests are accepted; do not drop the row.
- If both requests are accepted and the hashes are equal, the key does not affect what is loaded. Remove it from `BenchPresetOverridesSchema` and from the whitelist in the spec, and report it. A variant that differs only in such a key would be measured against an identical model.

Run: `npm run typecheck:test` then `node .\src\test-runner\run-tests.ts bench-route` — expected before implementing: FAIL on the missing `BENCH_OVERRIDES_HEADER` export.

**Acceptance:** all bench tests pass; saved `ModelPresets` are byte-identical after override requests; no rejected request launches or loads anything.

---

### Task 3: TypeScript gate

- [ ] `npm run typecheck` exits 0 (it runs lint).
- [ ] `npm test` exits 0. Report any failure by test name; do not weaken a test.
- [ ] Add one sentence to the "Benchmark route" section of `README.md`: `A request may carry X-SiftKit-Bench-Overrides, a JSON object of load-affecting preset fields, to run a variant of a saved preset without saving it.`

---

### Task 4: Overrides in the bench client

**Goal:** Every client call can name a variant; the fake route answers for variants the way the real one does.

**Files:**
- Modify: `local-evals/src/local_evals/siftkit.py`
- Modify: `local-evals/tests/fake_bench.py`
- Test: `local-evals/tests/test_siftkit.py`

**Decisions:**

```python
OVERRIDES_HEADER = "x-siftkit-bench-overrides"
Overrides = Mapping[str, JsonValue]

def overrides_headers(overrides: Overrides | None) -> dict[str, str]:
    """The request headers naming a variant; empty when there are no overrides. Keys are sorted, so the value is stable."""

class RequestedIdentity(_Wire):
    presetId: str
    overrides: dict[str, JsonValue]
    settings: RequestedSettings          # as built in plan 1: typed, other preset fields kept

class BenchClient:
    def identity(self, model: str, overrides: Overrides | None = None) -> Identity: ...
    def count_tokens(self, model: str, text: str | list[JsonValue], chat_template_kwargs: dict[str, JsonValue] | None = None,
                     overrides: Overrides | None = None) -> int: ...
    def chat(self, payload: dict[str, JsonValue], overrides: Overrides | None = None) -> ChatResponse: ...
    def stream_chat(self, payload: dict[str, JsonValue], overrides: Overrides | None = None) -> Iterator[StreamFrame]: ...
```

- `identity` sends overrides in the body (`{"model": ..., "overrides": {...}}`, the key omitted when empty); the other three send the header.
- `FakeBench` gains `resident_overrides: dict[str, JsonValue]` (default `{}`) and `unloadable: frozenset[str]` (default empty; override keys the fake rejects with 400, standing for a variant that cannot load).
  - Identity: `matches` is true when `resident == model` and the request's overrides equal `resident_overrides`. `requested.overrides` echoes the request; `requested.settings` is the base settings with the overrides merged in. `residency.keyHash` is `RESIDENCY` for no overrides, otherwise the first 16 hex digits of the SHA-256 of the sorted-key JSON of the overrides.
  - Chat: reads the header; a header key in `unloadable` answers 400 `{"error": "variant cannot be loaded"}`; otherwise it sets `resident_overrides` to the header's overrides (the fake "loads" the variant), increments `generation` when they changed, and returns the matching residency header.

**Failing test** (append to `tests/test_siftkit.py`):

```python
def test_overrides_travel_in_the_header_for_chat_and_in_the_body_for_identity() -> None:
    fake = FakeBench()
    client = client_for(fake)
    variant = {"NumCtx": 32768, "KvCacheQuantization": "f16"}

    assert client.identity("preset-a", variant).resident.matches is False
    loaded = client.chat({"model": "preset-a", "messages": [], "max_tokens": 1}, variant)
    identity = client.identity("preset-a", variant)

    assert loaded.status_code == 200 and loaded.generation == 4
    assert identity.resident.matches is True
    assert identity.requested.overrides == variant
    assert identity.requested.settings.NumCtx == 32768
    assert identity.residency.keyHash == loaded.residency != RESIDENCY
    assert client.identity("preset-a").resident.matches is False
    sent = fake.requests[1]
    assert sent.headers["x-siftkit-bench-overrides"] == '{"KvCacheQuantization":"f16","NumCtx":32768}'
    assert all("x-siftkit-bench-overrides" not in request.headers for request in (fake.requests[0], fake.requests[2]))


def test_an_unloadable_variant_is_a_measured_400_not_an_exception() -> None:
    fake = FakeBench(unloadable=frozenset({"NumCtx"}))
    response = client_for(fake).chat({"model": "preset-a", "messages": [], "max_tokens": 1}, {"NumCtx": 999_999})
    assert response.status_code == 400 and fake.resident_overrides == {}
```

Run: `pytest tests/test_siftkit.py -v` — expected before implementing: FAIL, `identity()` takes no overrides.

**Acceptance:** the existing four client tests still pass unchanged apart from `requested.overrides` being present.

---

### Task 5: Metrics, content hashes and variant overrides in the evaluator boundary

**Goal:** A normalized sample carries every numeric score component, the hash of the content it was scored on, and a named primary metric; a live model reference names its variant, and the adapter sends it.

**Files:**
- Modify: `local-evals/src/local_evals/evaluators/base.py`
- Modify: `local-evals/src/local_evals/evaluators/inspect_eval.py`
- Modify: `local-evals/src/local_evals/records.py`
- Test: `local-evals/tests/test_inspect_evaluator.py`, `local-evals/tests/test_inspect_wire.py`

**Decisions:**

```python
# base.py
@dataclass(frozen=True)
class TaskRunRequest:
    ...                                   # plan 1 fields, unchanged
    primary_metric: str | None            # None: the first scorer's scalar value

@dataclass(frozen=True)
class LiveModel:
    preset: str
    endpoint: Endpoint
    api_key: str | None
    # Preset overrides naming the variant; empty for the saved preset.
    overrides: Mapping[str, JsonValue]

@dataclass(frozen=True)
class RawLogRef:
    evaluator: str
    path: Path
    task: str
    primary_metric: str | None

# records.py (frozen pydantic model; SampleRecord inherits it)
class EvaluatedSample(BaseModel):
    ...                                   # plan 1 fields, unchanged
    metrics: dict[str, float]
    content_hash: str

# base.py

def content_hash(input_text: str, target: Sequence[str], choices: Sequence[str]) -> str:
    """SHA-256 of the canonical JSON of (input, target, choices). Identifies what was asked, independent of the harness."""
```

- `SampleRecord` inherits `metrics` and `content_hash` from `EvaluatedSample`; declare them once, there.
- Metric names: `<scorer>` for a scalar score, `<scorer>.<key>` for each numeric entry of a dict-valued score. Values go through the harness's own float conversion, so `C`/`I` become 1.0/0.0. Non-numeric entries are skipped.
- `score` is `metrics[primary_metric]` when a primary metric is named, else the first scorer's scalar value. A named primary metric that is absent from a sample makes that sample `infra_error` with `error` naming the missing metric and listing the available ones.
- Inspect input normalization for the hash: a string input is used as is; a message list becomes the JSON of `[[role, text], ...]`. Target is always a list of strings. Choices is the sample's choices or `[]`.
- A variant belongs to the model reference, not to the request: `TaskRunRequest` gets no header field. The Inspect adapter turns `request.model.overrides` into request headers with `overrides_headers` from `siftkit.py` (the one place that knows the header name) and passes them through Inspect's generation config (`extra_headers`); no overrides means no header. Gate before coding: `python -c "from inspect_ai.model import GenerateConfig; print('extra_headers' in GenerateConfig.model_fields)"`. If it prints `False`, pass them as `model_args={"default_headers": ...}` beside the API key instead. Either way the wire test below is the proof. If neither reaches the wire, stop and report: the spec's fallback (overrides in `extra_body`) needs a route change.
- Plan 1 call sites and tests are updated for the new required fields: `primary_metric=None` on the request and `overrides={}` on every `LiveModel`.

**Failing tests:**

Append to `tests/test_inspect_evaluator.py`:

```python
def test_samples_carry_metrics_and_a_content_hash_that_follows_the_content(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    first = sorted(evaluator.read_samples(evaluator.run(request(tmp_path / "a", ["{}", "{}"], limit=2))),
                   key=lambda sample: sample.sample_id)
    again = sorted(evaluator.read_samples(evaluator.run(request(tmp_path / "b", ["{}", "{}"], limit=2))),
                   key=lambda sample: sample.sample_id)

    assert first[0].metrics == {"structured_scorer": 0.0}
    assert len(first[0].content_hash) == 64 and first[0].content_hash != first[1].content_hash
    assert [sample.content_hash for sample in first] == [sample.content_hash for sample in again]


def test_a_missing_primary_metric_is_an_infrastructure_error_that_names_what_exists(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    wanted = dataclasses.replace(request(tmp_path / "log", ["{}"], limit=1), primary_metric="structured_scorer.absent")
    sample = next(iter(evaluator.read_samples(evaluator.run(wanted))))
    assert sample.status == "infra_error" and sample.score is None
    assert sample.error is not None and "structured_scorer.absent" in sample.error and "structured_scorer" in sample.error
```

A dict-valued score is first produced by Task 11's mock-tool scorer, so the dict-valued normalization test is written there.

Append to `tests/test_inspect_wire.py`:

```python
def test_variant_overrides_reach_the_endpoint_as_a_header(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SIFTBENCH_BASE_URL", raising=False)
    monkeypatch.delenv("SIFTBENCH_API_KEY", raising=False)
    with capture_server() as server:
        endpoint = Endpoint(base_url=server.base_url, api_key_env=None)
        InspectEvaluator().run(TaskRunRequest(
            task="local_evals/structured_output", task_args={},
            model=LiveModel(preset="preset-a", endpoint=endpoint, api_key=None, overrides={"NumCtx": 32768}),
            sample_ids=["so-001"], limit=None, generation=GENERATION, max_tokens=256, max_retries=1,
            timeout_seconds=60, log_dir=tmp_path / "log", primary_metric=None,
        ))
    assert server.chat_requests()[0].headers["x-siftkit-bench-overrides"] == '{"NumCtx":32768}'
```

Run: `pytest tests/test_inspect_evaluator.py tests/test_inspect_wire.py -v` — expected before implementing: FAIL, unexpected keyword `primary_metric`.

**Acceptance:** the override header is observed on the wire; two runs of the same samples produce equal content hashes; record the header mechanism used (`extra_headers` or `default_headers`) in the README capability table.

**As built after review.** Tasks 4-5: canonical JSON, digests, indented JSON and fixture reading live in `jsonio.py` (`canonical_json`, `digest_of`, `indented_json`, `read_jsonl_models`). `input_text` is public and rejects a non-text input part. A missing named primary metric is `infra_error` only after the limit statuses, through `classify_status`. A sample also records `score_metric`, the metric its score was read from.

---

### Task 6: Catalogue fields and sample listing

**Goal:** The catalogue says how to build each task and which metric is primary; the adapter builds every task one way; an evaluator can list a task's samples without calling a model.

**Files:**
- Modify: `local-evals/src/local_evals/config.py` (`TaskSpec`)
- Modify: `local-evals/src/local_evals/evaluators/base.py`, `inspect_eval.py`
- Modify: `local-evals/src/local_evals/runner.py` (the one `TaskRunRequest` call site)
- Modify: `local-evals/configs/tasks.yaml`, `local-evals/README.md` (where catalogue entries are described)
- Test: `local-evals/tests/test_inspect_evaluator.py`, `local-evals/tests/test_config.py`, `local-evals/tests/test_runner.py`

**Decisions:**

```python
class TaskSpec(Strict):
    id: str
    evaluator: Literal["inspect"]
    # "module:function" of the task factory. Every task, upstream or in this package, is built by importing it.
    factory: str
    sandbox: bool
    judge: bool
    # Needs native or emulated tool calling.
    tools: bool
    extras: list[str]
    dataset: str | None
    # The dataset needs accepted terms and a Hugging Face token.
    gated: bool
    license: str | None
    primary_metric: str | None
    # Further metrics a report shows beside the primary one.
    report_metrics: list[str]
    # Sample metadata key used for stratified selection; null selects without strata.
    stratify_by: str | None
    verified_with: str

# base.py
@dataclass(frozen=True)
class TaskRunRequest:
    task: str
    factory: str                          # from the catalogue entry
    ...                                   # the other fields, unchanged

@dataclass(frozen=True)
class SampleInfo:
    sample_id: str
    content_hash: str
    stratum: str | None

class Evaluator(Protocol):
    name: str
    def list_samples(self, task: str, task_args: Mapping[str, JsonValue], factory: str,
                     stratify_by: str | None) -> list[SampleInfo]: ...
    def run(self, request: TaskRunRequest) -> RawLogRef: ...
    def read_samples(self, log: RawLogRef) -> Iterator[EvaluatedSample]: ...
```

- **As built, replacing the earlier `LOCAL_TASKS` design:** there is one way to build a task. The adapter imports the factory's module, takes the function, calls it with `**task_args` and requires an Inspect `Task`. Both `run` and `list_samples` use that one builder. Plan 1's two paths go away completely: the registry-name path for upstream tasks (`tasks="inspect_evals/..."` with `task_args=` handed to Inspect) and the hardcoded `local_evals/structured_output` branch (`_resolve_task`, `LOCAL_PREFIX`, the adapter's imports of `structured_output` and `DEFAULT_FIXTURE`). `run` always passes the built `Task` and no `task_args` to Inspect. There is no id-to-function mapping in Python: the catalogue is the only place that names factories.
- Build failures are an `EvaluatorError` naming the task id and the factory: a factory string that is not `module:function`, a module that does not import, a missing or non-callable attribute, a result that is not a `Task`, and anything the factory call raises (it is third-party code that may load a dataset, so that one call is wrapped broadly and the cause is chained).
- `list_samples` builds the task, reads its dataset, and returns one `SampleInfo` per sample using the same `content_hash`, `input_text` and target normalization `read_samples` uses (make the target helper take the target value, so both callers share it). A sample without an id is an `EvaluatorError`: an unstable id cannot be frozen.
- `stratum` is `str(sample.metadata[stratify_by])`, or `None` when `stratify_by` is null. A sample lacking the key is an `EvaluatorError` naming the key.
- The runner's `TaskRunRequest` takes `factory` and `primary_metric` from the catalogue entry it already looks up (`catalog.get(...)`); the hardcoded `primary_metric=None` goes.
- `configs/tasks.yaml`: the two plan-1 entries gain `factory` (`inspect_evals.gsm8k:gsm8k` and `local_evals.tasks.inspect_bindings:structured_output`; both import paths are confirmed), `tools: false`, `gated: false`, `primary_metric: null`, `report_metrics: []`, `stratify_by: null`.

**Failing tests:**

`tests/test_inspect_evaluator.py` (the `request` helper gains the structured task's factory):

```python
FACTORY = "local_evals.tasks.inspect_bindings:structured_output"


def test_list_samples_matches_what_a_run_scores_and_calls_no_model(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    listed = evaluator.list_samples(TASK, {}, FACTORY, None)
    assert [info.sample_id for info in listed] == [case.id for case in CASES]
    assert all(info.stratum is None for info in listed)

    scored = {sample.sample_id: sample.content_hash
              for sample in evaluator.read_samples(evaluator.run(request(tmp_path / "log", ["{}"] * 6, limit=None)))}
    assert {info.sample_id: info.content_hash for info in listed} == scored
```

One further test, every case an `EvaluatorError` whose message names the task id: a factory without a colon; `not.a.module:task` (message also names `not.a.module`); `local_evals.tasks.inspect_bindings:absent`; `builtins:dict` (the result is not a `Task`); the structured factory called with an unknown task argument; `stratify_by="difficulty"` on the structured task (message names `difficulty`); and `run` with an unbuildable factory raises the same error as `list_samples`. The existing unknown-local-task assertion is replaced by these.

`tests/test_config.py`: the shipped catalogue loads with the new fields, and a catalogue entry missing `factory` is a `ConfigError`.

`tests/test_runner.py`: the request the runner hands the evaluator carries the catalogue entry's `factory` and `primary_metric` (use a catalogue built in the test with a non-null `primary_metric`).

Run: `pytest tests/test_inspect_evaluator.py tests/test_config.py tests/test_runner.py -v`.

**Acceptance:** listed and scored content hashes are equal for the same samples; listing makes no model call; `_resolve_task`, `LOCAL_PREFIX` and the string `local_evals/structured_output` no longer appear in `evaluators/inspect_eval.py`.

---

### Task 7: Seeded stratified selection and frozen sample manifests

**Goal:** Choose a sample subset once, reproducibly, and freeze it as ids plus content hashes.

**Files:**
- Create: `local-evals/src/local_evals/samples.py`
- Test: `local-evals/tests/test_samples.py`

**Decisions:**

```python
class SampleManifestError(Exception): ...

class FrozenSample(Strict):
    id: str
    content_hash: str

class SampleManifest(Strict):
    task: str
    task_args: dict[str, JsonValue]
    evaluator: str
    verified_with: str          # copied from the catalogue entry
    seed: int
    stratify_by: str | None
    population: int
    samples: list[FrozenSample]

    def digest(self) -> str: ...             # digest_of (jsonio.py) over the dumped model
    def ids(self) -> list[str]: ...

def select_samples(population: Sequence[SampleInfo], count: int, seed: int) -> list[SampleInfo]: ...
def freeze(spec: TaskSpec, task_args: Mapping[str, JsonValue], evaluator: Evaluator, count: int | None, seed: int) -> SampleManifest: ...
def load_manifest(path: Path) -> SampleManifest: ...
def write_manifest(path: Path, manifest: SampleManifest) -> None: ...
def verify(manifest: SampleManifest, scored: Mapping[str, str]) -> list[str]:
    """Ids whose scored content hash differs from the frozen one, or that were not scored at all."""
```

Selection algorithm, stated so two implementations agree:
1. Order key of a sample: `digest_of([seed, sample_id])` from `jsonio.py` (the one place that hashes). It depends on nothing but the seed and the id, so reordering the population changes nothing.
2. `count >= len(population)` selects everything.
3. Without strata (every `stratum` is `None`): take the `count` smallest order keys.
4. With strata: quota for stratum `s` is `count * size(s) / len(population)`. Give each stratum the floor of its quota, then give the remaining seats one at a time to the largest fractional parts, ties broken by stratum name. Then, while `count >= number of strata` and some stratum has zero seats, move one seat to it from the stratum that currently has the most seats (ties by name). Within a stratum take the smallest order keys.
5. Mixed `None` and non-`None` strata is a `SampleManifestError`.
6. The result is sorted by sample id.

`freeze` with `count=None` freezes the whole population. A duplicate sample id in the population is a `SampleManifestError`.

Manifest files live at `manifests/<suite>/<task-key>.json` (key with `/` replaced by `__`), written as indented JSON with sorted keys. They hold ids and hashes only, never prompt or answer text.

**Failing test:** `tests/test_samples.py`:

```python
import pytest

from local_evals.evaluators.base import SampleInfo
from local_evals.samples import SampleManifestError, select_samples


def population(sizes: dict[str | None, int]) -> list[SampleInfo]:
    people: list[SampleInfo] = []
    for stratum, size in sizes.items():
        start = len(people)
        people += [SampleInfo(f"s{index:03d}", f"hash-{index}", stratum) for index in range(start, start + size)]
    return people


def counts(selected: list[SampleInfo]) -> dict[str | None, int]:
    result: dict[str | None, int] = {}
    for sample in selected:
        result[sample.stratum] = result.get(sample.stratum, 0) + 1
    return result


def test_selection_is_deterministic_and_independent_of_population_order() -> None:
    people = population({None: 100})
    first = select_samples(people, 10, seed=7)
    assert len(first) == 10 and first == sorted(first, key=lambda sample: sample.sample_id)
    assert select_samples(list(reversed(people)), 10, seed=7) == first
    assert select_samples(people, 10, seed=8) != first
    assert select_samples(people, 500, seed=7) == people


@pytest.mark.parametrize(("sizes", "count", "expected"), [
    ({"a": 60, "b": 30, "c": 10}, 10, {"a": 6, "b": 3, "c": 1}),
    ({"a": 50, "b": 30, "c": 20}, 7, {"a": 4, "b": 2, "c": 1}),
    ({"a": 97, "b": 2, "c": 1}, 5, {"a": 3, "b": 1, "c": 1}),
    ({"a": 97, "b": 2, "c": 1}, 2, {"a": 2}),
])
def test_strata_get_proportional_seats_and_none_is_left_empty_when_seats_allow(
        sizes: dict[str | None, int], count: int, expected: dict[str | None, int]) -> None:
    assert counts(select_samples(population(sizes), count, seed=1)) == expected


def test_a_growing_sample_keeps_the_smaller_one_within_a_stratum() -> None:
    people = population({None: 50})
    small = {sample.sample_id for sample in select_samples(people, 5, seed=3)}
    large = {sample.sample_id for sample in select_samples(people, 20, seed=3)}
    assert small <= large


def test_mixed_strata_are_rejected() -> None:
    with pytest.raises(SampleManifestError):
        select_samples(population({"a": 3, None: 3}), 2, seed=1)
```

Add tests for: `freeze` through a scripted evaluator (Task 9's helper is not needed; a five-line stub class with `list_samples` suffices) producing a manifest whose `digest()` is stable and changes when one content hash changes; `write_manifest`/`load_manifest` round trip; a malformed manifest file is a `SampleManifestError` naming the path; `verify` returns exactly the ids that drifted or are missing; duplicate ids are rejected.

Run: `pytest tests/test_samples.py -v` — expected before implementing: `ModuleNotFoundError: local_evals.samples`.

**Acceptance:** the four parametrized allocations pass exactly; a manifest file contains no prompt text.

**As built after review.** Task 7: `select_samples` clamps the count instead of branching for take-all; `load_manifest` has one error path.

---

### Task 8: One manifest for suite runs and experiments

**Goal:** A suite run is an experiment with one variant. Replace the suite-only manifest; do not keep both.

**Files:**
- Modify: `local-evals/src/local_evals/config.py` (file schemas: `Variant`, `SuiteTask`, `Suite`, `ExperimentFile`; `ResolvedManifest` and `resolve_manifest` leave it)
- Create: `local-evals/src/local_evals/manifest.py` (`ResolvedManifest`, `resolve_manifest`, `resolve_experiment`)
- Modify: `local-evals/src/local_evals/runstore.py`
- Modify: `local-evals/src/local_evals/runner.py`, `local-evals/src/local_evals/cli.py` (call sites only, see below)
- Test: `local-evals/tests/test_config.py`, `local-evals/tests/test_manifest.py` (new), `local-evals/tests/test_runstore.py`; other tests only where an import or a call site moved

**Decisions:**

```python
# config.py
VARIANT_ID = r"^[a-z0-9][a-z0-9._-]*$"

class Variant(Strict):
    id: str                                   # matches VARIANT_ID
    preset: str
    overrides: dict[str, JsonValue] = {}
    tool_mode: Literal["native", "emulated"] = "native"
    # manual: the backend itself is changed by hand between variants; the runner pauses before it.
    swap: Literal["auto", "manual"] = "auto"
    note: str | None = None

class SuiteTask(Strict):
    task: str
    # Labels this entry when a suite lists one task more than once.
    name: str | None = None
    limit: int | None = None
    # Path under the manifests directory of the frozen sample manifest. Exclusive with `limit`.
    sample_manifest: str | None = None
    max_tokens: int
    task_args: dict[str, JsonValue] = {}

    @property
    def key(self) -> str: ...                 # name or task

class Suite(Strict):
    name: str
    tasks: list[SuiteTask]                    # keys unique; validated

class ExperimentFile(Strict):
    name: str                                 # matches VARIANT_ID
    endpoint: str
    generation: str
    suite: str
    reference: str
    variants: list[Variant]                   # at least two, ids unique, reference among them
    repeats: int = 1                          # 1..10
    # The single field this experiment means to vary; null for a deployment comparison.
    changed_field: str | None

# manifest.py
class ResolvedManifest(Strict):
    kind: Literal["suite", "experiment"]
    name: str
    endpoint_name: str
    endpoint: Endpoint
    generation: GenerationProfile
    suite: Suite
    limits: Limits
    reference: str
    variants: list[Variant]
    repeats: int
    changed_field: str | None
    provenance: dict[str, ModelProvenance | None]      # by preset id
    # Task key -> the frozen sample manifest itself; only tasks that have one.
    sample_manifests: dict[str, SampleManifest]

    def digest(self) -> str: ...
    def protocol_digest(self) -> str:
        """Digest of what two runs must share to be compared: generation, suite, repeats, sample manifests."""
    def variant(self, variant_id: str) -> Variant: ...  # ConfigError when absent

def resolve_manifest(config_dir: Path, manifests_dir: Path, *, endpoint: str, model: str, suite: str,
                     generation: str) -> ResolvedManifest: ...
def resolve_experiment(config_dir: Path, manifests_dir: Path, path: Path) -> ResolvedManifest: ...
```

- **As built, differing from the first draft of this task:**
  - `ResolvedManifest` and the resolvers live in the new `manifest.py`, because they need `SampleManifest` from `samples.py`, which itself imports `config.py`. `config.py` keeps only what is read from config files. Importers are updated; nothing is re-exported from `config.py`.
  - The resolved manifest embeds the frozen sample manifests (ids and content hashes), not just their digests. The planned ids therefore travel in `manifest.resolved.json`, both digests cover them, and nobody loads a sample manifest a second time: later tasks take no separate `sample_manifests` argument and write no `samples.manifest.json`.
  - `RunStore` reads its manifest back with `manifest()` (not `load_manifest`, which is the sample-manifest reader in `samples.py`), and asks `has_unit(...)` for one unit instead of listing completed units, so a file name never has to be decoded back into a task key.
- Both digests use `digest_of` from `jsonio.py`. `protocol_digest` covers generation, suite, repeats and sample manifests; it excludes endpoint, variants, provenance, limits, name, kind, reference and changed field.
- `resolve_manifest` yields `kind="suite"`, `name=<suite>`, one variant `Variant(id=<model>, preset=<model>)`, `reference=<model>`, `repeats=1`, `changed_field=None`. A preset id that does not match `VARIANT_ID` is a `ConfigError` telling the user to run it through an experiment file with an explicit variant id.
- Both resolvers load every `sample_manifest` named by the suite with `samples.load_manifest`, check its `task` and `task_args` against the suite entry (a mismatch is a `ConfigError` naming both), and embed it. A named manifest file that does not exist is a `ConfigError` that says to run `local-evals freeze`; any other `SampleManifestError` becomes a `ConfigError` with its message.
- A suite entry with both `limit` and `sample_manifest` is a `ConfigError`. An experiment whose suite has an entry without `sample_manifest` is a `ConfigError`: a comparison needs frozen samples.
- Every validation failure of an experiment file (variant count, duplicate ids, bad id, reference not among the variants, repeats out of range) is a `ConfigError` naming the offending value. Put each rule in the model that owns the field, so loading the file through `load_yaml` reports it.
- `RunStatus` gains `"paused_manual_swap"`. `RunStore.create` keeps its signature and writes the new manifest.
- `RunStore` members:

```python
    def manifest(self) -> ResolvedManifest: ...                            # from manifest.resolved.json
    def unit_path(self, variant: str, task_key: str, repeat: int) -> Path: ...   # units/<variant>/<file key>.r<n>.jsonl
    def write_unit(self, variant: str, task_key: str, repeat: int, records: Sequence[dict[str, JsonValue]]) -> None: ...
    def has_unit(self, variant: str, task_key: str, repeat: int) -> bool: ...
    def rebuild_samples(self) -> None: ...                                 # samples.jsonl := all unit files, atomically
    def variant_dir(self, variant: str) -> Path: ...                       # variants/<variant>/
    def raw_dir(self, variant: str, evaluator: str, task_key: str, repeat: int) -> Path: ...   # .../<file key>/r<n>
```

- One private function in `runstore.py` turns a task key into a file-name part (today's `/` to `__`); `raw_dir` and `unit_path` both use it.
- A unit file is written whole with the atomic write, so a unit either exists completely or not at all. `samples.jsonl` is derived from the unit files (sorted by path) and nothing appends to it once the runner is rewritten in Task 9.
- `raw_dir` gains the repeat; the three-argument form is removed and its call sites updated.
- Call sites, kept mechanical because Task 9 replaces the runner and Tasks 13 and 16 the CLI output: `runner.py` and `cli.py` read the reference variant (`manifest.variant(manifest.reference)`), its preset and that preset's provenance wherever they read `manifest.model` or `manifest.provenance` today; the runner passes repeat `1` to `raw_dir` and keeps appending to `samples.jsonl` until Task 9. The CLI gains a global `--manifests-dir` option beside `--config-dir` (default `manifests`) and passes it to the resolver; `report` reads the manifest with `store.manifest()`. No output shape changes in this task.

**Failing tests:**

`tests/test_config.py` keeps the file-schema tests and gains: a suite with duplicate task keys, and a suite entry with both `limit` and `sample_manifest`, are `ConfigError`s naming the entry.

`tests/test_manifest.py` (the plan-1 manifest assertions move here from `tests/test_config.py`), one test per scenario:

1. `resolve_manifest(..., model="exl3-3-8-27b-5bpw", suite="smoke", ...)` has `kind == "suite"`, one variant whose id and preset are the model, `reference` equal to it, `repeats == 1`, `sample_manifests == {}`, and provenance for that preset with `nominal_bpw == 5.0`; a preset without a provenance entry resolves with `None` for it; a preset id `Bad Id` is a `ConfigError` mentioning an experiment file.
2. Two resolutions with different generation profiles have different `protocol_digest()`; two resolutions that differ only in `model` have equal `protocol_digest()` and different `digest()`.
3. An experiment file in `tmp_path` with two variants over a suite (also in `tmp_path`) whose only entry names a manifest written by `write_manifest` resolves with `kind == "experiment"`, both variants, and `sample_manifests == {<key>: <that manifest>}`; rewriting the manifest file with one changed content hash changes both `digest()` and `protocol_digest()`.
4. Each of these is a `ConfigError` naming the offending value: reference not among variants; duplicate variant ids; one variant; variant id `Bad Id`; `repeats: 0`; experiment over a suite entry without a manifest; manifest file missing (message contains `freeze`); manifest `task_args` differing from the suite entry; manifest `task` differing from the suite entry.

`tests/test_runstore.py` adds: `write_unit` then `has_unit` and `rebuild_samples()` produce exactly the unit's rows, and a unit that was not written is not there; writing the same unit twice leaves one copy; a `.tmp` file left in `units/` is ignored; `manifest()` round-trips the manifest; `raw_dir` separates repeats.

Run: `pytest tests/test_config.py tests/test_manifest.py tests/test_runstore.py -v`, then the whole suite.

**Acceptance:** no code path refers to `ResolvedManifest.model` or `.provenance` as a single value (`grep -rn "manifest\.model\b" src` prints nothing); `config.py` does not import `samples.py`; the whole suite is green, including the CLI mock round trip.

**As built after review.** Task 8: one private assembler serves both resolvers. `ResolvedManifest` also has `reference_variant`, `run_order()`, `planned_samples()` and `planned_pairs()`. JSONL lines are canonical JSON. An empty suite entry `name` and a reference variant with `swap: manual` are rejected.

---

### Task 9a: Run records, issues and environment, shaped for variants

**Goal:** Everything the variant runner writes has a shape before the runner is rewritten: a record's repeat is run context, an issue names its variant, and the environment is split into the host (once per run) and what served one variant.

**Files:**
- Modify: `local-evals/src/local_evals/records.py`, `local-evals/src/local_evals/environment.py`, `local-evals/src/local_evals/siftkit.py` (`RequestedSettings`), `local-evals/src/local_evals/runstore.py`
- Modify (call sites only): `local-evals/src/local_evals/evaluators/inspect_eval.py`, `local-evals/src/local_evals/runner.py`, `local-evals/src/local_evals/report.py`, `local-evals/src/local_evals/cli.py`
- Test: `local-evals/tests/test_environment.py`, `local-evals/tests/test_classify.py`, `local-evals/tests/test_runstore.py`, `local-evals/tests/test_report.py`, `local-evals/tests/test_runner.py`

**Decisions:**

```python
# records.py
class EvaluatedSample(BaseModel):
    ...                                   # as built, minus `repeat`

class SampleRecord(EvaluatedSample):
    ...                                   # as built
    repeat: int                           # run context, set by the runner: 1..repeats

IssueCategory = Literal["skipped", "unavailable", "infra_error"]

class RunIssue(BaseModel):                # one errors.jsonl row; replaces TaskIssue
    variant: str
    task: str | None                      # the task key; None when the issue concerns the whole variant
    category: IssueCategory
    detail: str

# runstore.py
VariantStatus = Literal["awaiting_manual_swap", "ready", "infeasible", "completed"]

class VariantState(BaseModel):            # variants/<id>/state.json
    status: VariantStatus
    detail: str | None

class RunStore:
    def write_variant_state(self, variant: str, state: VariantState) -> None: ...
    def variant_state(self, variant: str) -> VariantState | None: ...     # None when the file does not exist

# environment.py
class Environment(Strict):                # environment.json: the host, once per run
    started_at_utc: str
    os: str
    cpu: str | None
    python: str
    gpu: Gpu | None
    packages: dict[str, str | None]
    siftkit: GitState | None
    unavailable: dict[str, str]
    scrubbed_env: list[str]
    mocked: bool

class ModelFile(Strict):
    name: str
    size: int
    modified_utc: str
    # Only for .json files up to HASHED_FILE_LIMIT_BYTES; weight files are listed, never read.
    sha256: str | None

class VariantEnvironment(Strict):         # variants/<id>/environment.json: what served one variant
    identity: Identity | None
    tabbyapi: GitState | None
    exllamav3_version: str | None
    model_files: list[ModelFile] | None
    unavailable: dict[str, str]

HASHED_FILE_LIMIT_BYTES = 1024 * 1024

def collect_host(repo_root: Path, started_at: datetime, *, scrubbed_env: list[str], mocked: bool) -> Environment: ...
def collect_variant(identity: Identity | None) -> VariantEnvironment: ...
def model_files(model_path: Path) -> list[ModelFile] | Unavailable: ...
```

- `repeat` is no longer something an evaluator reports (it ran one repeat and cannot know which); the adapter stops setting it and `to_record` takes it. The plan-1 runner passes `1` until Task 9b.
- `TaskIssue` and `TaskIssueCategory` are renamed everywhere (`RunIssue`, `IssueCategory`); no alias stays. The plan-1 runner writes the reference variant's id on every issue. The report's section for work that produced no samples shows the variant beside the task.
- `collect_environment` is replaced by `collect_host` and `collect_variant`; the fields move as shown and each `unavailable` map holds only its own probes. `collect_variant(None)` (a mock run) has every field `None` and an empty `unavailable`, as plan 1 does for a mock run today.
- `model_files` lists the top-level files of the directory, sorted by name, with size and modification time; it hashes only `.json` files no larger than the limit. A missing directory is `Unavailable` with a reason, recorded under `unavailable["model_files"]`. The directory is `identity.requested.settings.ModelPath`; `RequestedSettings` gains `ModelPath: str | None = None`, and an identity without it is also recorded as unavailable with a reason. Hashing file bytes uses `hashlib` here: it is a file hash, not a digest of a JSON value.
- The plan-1 runner writes `environment.json` (host) and `variants/<reference id>/environment.json`; `report.py` and `cli.py` read both. `render_markdown` takes the host environment and the reference variant's environment as two arguments. Nothing else about the report changes in this task.
- The runner catches `EvaluatorError` only around an evaluator call. Since Task 6 a task's dataset is loaded when the task is built, inside the adapter's own error handling, so the plan-1 `ValueError`/`OSError` clauses have nothing left to catch; anything else an evaluator raises is a defect and must surface.

**Failing tests:**

- `tests/test_environment.py`: `model_files` on a `tmp_path` directory holding `config.json` and a sparse 3 MiB `model.safetensors` lists both with sizes, hashes only `config.json`, and returns `Unavailable` for a missing directory; `collect_variant` for an identity whose `ModelPath` is that directory carries the files, and for an identity without `ModelPath` records the reason under `unavailable["model_files"]`; `collect_host` holds no identity and `collect_variant(None)` is all `None`.
- `tests/test_classify.py`: a `SampleRecord` carries `repeat`; an `EvaluatedSample` has no such field.
- `tests/test_runstore.py`: a variant state round-trips; a variant without one reads as `None`.
- `tests/test_report.py`: an issue row with a variant and no task renders under its variant.
- `tests/test_runner.py`: the mock run writes both environment files and the reference variant's id on its issue rows.

Run the whole suite.

**Acceptance:** `grep -rn "TaskIssue\|collect_environment" src tests` prints nothing; the CLI mock round trip passes.

**As built after review.** Task 9a: `SampleStatus` has seven values (`unavailable` and `skipped` are issue categories only). Records also carry `task_key`, the suite entry they belong to. The report lists the uncaptured facts of both environments. `RunStore` owns every run file through typed methods (`state`, `manifest`, `samples`, `environment`, `issues`, `variant_state`, `variant_environment`).

---

### Task 9b: The runner, rewritten around variants and units

**Goal:** `run_manifest` replaces `run_suite`. It evaluates one variant completely before the next, verifies what is loaded before and after, and writes each `(variant, task, repeat)` unit atomically.

**Files:**
- Replace: `local-evals/src/local_evals/runner.py`
- Modify: `local-evals/src/local_evals/cli.py` (the `run_suite` call site)
- Create: `local-evals/tests/scripted_evaluator.py`
- Replace: `local-evals/tests/test_runner.py`
- Modify: `local-evals/tests/test_samples.py` (its own stub evaluator is replaced by the shared one)

**Decisions:**

```python
@dataclass(frozen=True)
class LiveTarget:                        # as built
    client: BenchClient
    api_key: str | None

@dataclass(frozen=True)
class MockTarget:                        # as built: one set of mock-model arguments for every variant
    evaluator_args: Mapping[str, object]

def run_manifest(manifest: ResolvedManifest, catalog: TaskCatalog, evaluators: Mapping[str, Evaluator], target: Target,
                 runs_root: Path, repo_root: Path, now: datetime) -> RunStore: ...
```

There is no `resume` parameter and no `sample_manifests` argument: the frozen samples are in the manifest (Task 8), and Task 10 adds resuming.

Order of work:
1. Scrub cloud keys; check every suite task is catalogued.
2. Variants run in this order: the reference, then the others in manifest order.
3. Per variant, *prepare*. Live target: a one-token warm chat carrying the variant's overrides, then `identity(preset, overrides)`, which must report `matches`. Mock target: no identity. The result is written to `variants/<id>/environment.json` with `collect_variant`.
4. The run directory is created after the reference variant prepared successfully. If that prepare fails, raise `RunError` and create nothing. `environment.json` is written once with `collect_host`.
5. A non-reference variant whose warm chat answers an HTTP error, or whose identity does not match, is *infeasible*: its variant state is `infeasible` with the detail, one issue row with category `unavailable` and no task names it, and the run goes on to the next variant. It is never scored as zero.
6. A `swap: manual` variant: before preparing it, if its variant state is not `ready`, write `awaiting_manual_swap`, finish the run as `paused_manual_swap` and return. Resuming (Task 10) confirms the backend changed.
7. Per suite entry, per repeat `r` in `1..repeats`: skip if `store.has_unit(...)`. Otherwise read the runtime generation, run the evaluator, read its samples, read the generation again, verify content hashes against the frozen manifest, write the unit, rebuild `samples.jsonl`.
   - The request's `sample_ids` are the frozen manifest's ids when the entry has one (`limit=None`), else `None` with the entry's `limit`.
   - The request's generation profile for repeat `r` carries seed `generation.seed + r - 1` (or `None` when the profile has no seed). The record carries that seed and `repeat = r`.
   - The request's model is `LiveModel(variant.preset, manifest.endpoint, target.api_key, overrides=variant.overrides)` or the mock model; `factory` and `primary_metric` come from the catalogue entry; the log directory is `store.raw_dir(variant.id, evaluator.name, entry.key, r)`.
   - Records carry `variant_id = variant.id`, `experiment_id = manifest.name` for an experiment and `None` for a suite run, and the residency hash of the identity the variant was prepared with.
   - `Variant.tool_mode` is not acted on in this task: emulated tools are wired in Task 11, where a task with tools exists to prove it on the wire.
   - Content-hash drift (`samples.verify` returns ids): the unit is not written; one issue row with category `infra_error` names the ids; the run continues.
   - An `EvaluatorError`: one issue row with category `infra_error`, the unit is not written, the run continues.
   - Wall-clock cap and sandbox without Docker: as plan 1 (`skipped`, `unavailable`), checked before each unit; a capped run finishes `aborted_wall_cap`.
8. After a variant's last unit, `identity` again. If `matches` is false, append an issue row with category `infra_error` and detail `variant <id> was no longer resident after its last sample`; the records stay, already carrying the generation numbers that show where it changed.
9. The variant state ends as `completed`. The run finishes `completed`, `aborted_wall_cap` or `paused_manual_swap`.

Keep the functions small and named for what they do (prepare a variant, run one unit); do not pass callbacks between them.

`tests/scripted_evaluator.py` is the one evaluator test double; `tests/test_samples.py` and `tests/test_runner.py` both use it and their own stubs go.

```python
@dataclass
class ScriptedEvaluator:
    """Implements the Evaluator protocol without Inspect: scripted outcomes, chosen failures."""
    name: str = "scripted"
    # (canonical JSON of the request model's overrides, "{}" for none or for the mock model; sample id)
    # -> a score in [0, 1], or a SampleStatus for an operational outcome. Unscripted samples score 1.0.
    outcomes: dict[tuple[str, str], float | SampleStatus] = field(default_factory=lambda: {})
    population: dict[str, list[SampleInfo]] = field(default_factory=lambda: {})   # by task id
    fail_on_call: set[int] = field(default_factory=lambda: set())     # 1-based call numbers that raise EvaluatorError
    interrupt_on_call: int | None = None                              # raises KeyboardInterrupt
    calls: list[TaskRunRequest] = field(default_factory=lambda: [])
    drift: set[str] = field(default_factory=lambda: set())            # sample ids scored with a changed content hash
```

`run` writes a JSON file of the request's results into `log_dir`; `read_samples` reads it back; `list_samples` returns `population[task]`. The catalogue used by runner tests marks its tasks `evaluator: inspect` and the tests pass `{"inspect": ScriptedEvaluator()}`.

**Failing test:** `tests/test_runner.py`, one test per scenario. Shared setup: a suite with two entries (`t1`, `t2`) each with a frozen manifest of four ids (`a`..`d`) built in `tmp_path`; an experiment manifest with reference variant `ref` and candidate `cand` with overrides `{"NumCtx": 32768}`; `FakeBench`; `ScriptedEvaluator`.

1. **Two variants, units and order.** `ref` runs both entries before `cand` starts (assert on `evaluator.calls` order and on each call's `model.overrides`). Unit files exist for all four units. `samples.jsonl` has 16 rows; every row has `variant_id`, `experiment_id` equal to the manifest name, `repeat == 1`, `seed == 42`, a 64-character `content_hash`, and `residency_hash` differing between the two variants. `variants/ref/environment.json` holds an identity with `overrides == {}` and `variants/cand/environment.json` one with `overrides == {"NumCtx": 32768}`. Both variant states are `completed`; the run state is `completed`.
2. **Repeats.** `repeats=3` gives three calls per unit with seeds 42, 43, 44 on the request's generation profile, three unit files per entry and three separate raw directories; records carry `repeat` 1..3.
3. **Reference cannot load.** `FakeBench(chat_status=502)`: `RunError`, `runs_root` is empty.
4. **Candidate cannot load.** `FakeBench(unloadable=frozenset({"NumCtx"}))`: the run completes; the candidate's variant state is `infeasible`; `samples.jsonl` has only `ref` rows; `errors.jsonl` has one `unavailable` row with `variant == "cand"` and no task.
5. **Evaluator failure.** `fail_on_call={2}`: the second unit is absent, one `infra_error` row naming its variant and task key, the remaining units exist, state `completed`.
6. **Content drift.** `drift={"b"}` on one entry: that unit is absent and the issue row names `b`.
7. **Reload mid-unit.** A `ScriptedEvaluator` subclass whose `run` bumps the fake's `generation`: the unit's records have `generation_start != generation_end`.
8. **No longer resident after the last unit.** The same kind of subclass changes the fake's resident overrides during the variant's last call: one `infra_error` row with the detail from step 8, and the records stay.
9. **Manual swap.** A second variant with `swap="manual"`: the run returns with state `paused_manual_swap`, `ref` complete, the manual variant's state `awaiting_manual_swap`, no calls made for it.
10. **Wall-clock cap.** Limits with a cap of zero minutes: no unit is written, every unit has a `skipped` row, state `aborted_wall_cap`.
11. **Sandbox without Docker.** A catalogue entry with `sandbox: true` while `shutil.which` finds no `docker`: an `unavailable` row for that entry, the other entry runs.
12. **Suite run with a limit.** A suite manifest (one variant, no frozen samples, `limit: 2`): the request carries `limit == 2` and `sample_ids is None`; records have `experiment_id is None`.
13. **Mock target.** `MockTarget` with the real `InspectEvaluator` and the structured task over a frozen manifest of its six ids: six rows, `environment.json` `mocked: true`, and the variant's environment has `identity: null`.
14. **Catalogue fields reach the request.** A catalogue entry with a non-null `primary_metric`: the request carries its `factory` and `primary_metric`.

Run: `pytest tests/test_runner.py -v` — expected before implementing: `ImportError: cannot import name 'run_manifest'`.

**Acceptance:** `run_suite` no longer exists (`grep -rn "run_suite" src tests` prints nothing); a unit file is either complete or absent in every scenario; the CLI mock round trip passes through `run_manifest`.

**As built after review.** Task 9b: past the wall-clock cap a later variant is not prepared (one variant-level `skipped` row), and a variant the cap cut short gets no `completed` state.

---

### Task 10: Resume

**Goal:** An interrupted, capped or paused run continues in place, redoing only incomplete units, and only when nothing about it changed.

**Files:**
- Modify: `local-evals/src/local_evals/runner.py`, `local-evals/src/local_evals/runstore.py`, `local-evals/src/local_evals/environment.py` (`VariantEnvironment` only)
- Modify: `local-evals/src/local_evals/cli.py` only where it reads `state.json`
- Test: `local-evals/tests/test_resume.py` (new), `local-evals/tests/test_runstore.py`

**Decisions:**

```python
# runstore.py
RunStatus = Literal["running", "completed", "aborted_wall_cap", "paused_manual_swap"]   # "failed" was never written; it goes

class RunState(Strict):                   # state.json
    status: RunStatus
    manifest_digest: str
    started_at_utc: str
    finished_at_utc: str | None

class RunStore:
    def state(self) -> RunState: ...                     # RunStoreError when the file does not validate
    def reopen(self) -> None: ...                        # status back to "running", finished_at_utc None
    def set_aside_raw(self, variant: str, evaluator: str, task_key: str, repeat: int) -> None:
        """Moves a unit's earlier evaluator logs to r<n>.interrupted-<k>, k the first free number; no-op when there are none."""

# environment.py
class VariantEnvironment(Strict):
    ...
    def backend(self) -> tuple[EngineIdentity | None, GitState | None, str | None]:
        """What identifies the backend build: the engine block of the identity, the Tabby commit, the ExLlamaV3 version."""

# runner.py
def resume_run(store: RunStore, catalog: TaskCatalog, evaluators: Mapping[str, Evaluator], target: Target,
               *, current: ResolvedManifest) -> RunStore: ...
```

- `state.json` is read and written only through `RunState`; `create`, `finish` and the CLI use it. No code reads it as a bare dict.
- `current` is the manifest resolved again from today's config files. Resume is refused with `RunError` when `current.digest()` differs from the stored `manifest_digest`; the message names the first top-level manifest field whose value differs between `store.manifest()` and `current`. The frozen sample manifests are inside the manifest, so a re-frozen manifest is refused by the same check and the message names `sample_manifests`.
- A run whose state is `completed` is returned unchanged, with no model request. Any other state is resumable: the state becomes `running`, a new wall-clock deadline starts, and the run ends in one of the usual final states.
- One loop serves a fresh run and a resumed one. `run_manifest` creates the store and then hands over to the same variant loop `resume_run` uses; there is no second copy of the per-variant logic. The difference is only what the loop finds on disk:
  - A variant whose state is `completed` or `infeasible` is not prepared and not run.
  - A unit that exists is skipped (as today). A unit that does not exist is run whole; before the evaluator is called, `set_aside_raw` moves any earlier logs of that unit aside and keeps them.
  - A variant that was started before (it has a recorded `VariantEnvironment`) and is prepared again must come back with the residency hash that was recorded; a different hash is a `RunError`, since its remaining samples would run on a different model than the earlier ones. The recorded environment is kept, not overwritten.
  - A `swap: manual` variant in state `awaiting_manual_swap`: prepare it and collect its environment; its `backend()` must differ from the reference variant's recorded `backend()`. If it is identical, raise `RunError("The backend is unchanged since the reference variant ran; change it, then resume.")`. Otherwise mark it `ready` and run it. A manual variant with no state yet pauses the run, exactly as in a fresh run.
  - The reference variant is prepared first on resume too when it is not `completed`; if that fails it is a `RunError`, as in a fresh run.
- The wall-clock-cap message is built in one place (it is spelled twice in runner.py today).
- `errors.jsonl` rows from the earlier attempt are kept; rows for units that then complete are not removed.

Resume works on `(variant, task, repeat)` units, not single samples, as the spec states.

**Failing test:** `tests/test_resume.py`, one test per scenario, with the same setup helpers as `tests/test_runner.py` (move what both need into a shared test module instead of copying it):

1. **Interrupted mid-run.** `interrupt_on_call=3` raises `KeyboardInterrupt` out of `run_manifest`; state on disk is still `running`, two units exist. `resume_run` makes exactly two more evaluator calls (units 3 and 4), state `completed`, `samples.jsonl` has 16 rows and no `(variant_id, task, sample_id, repeat)` key twice. The two completed unit files are byte-identical and keep their modification times; the fake received no warm chat for a variant that was already `completed`.
2. **Changed generation profile.** `current` with another profile: `RunError` naming `generation`; no evaluator call, state unchanged.
3. **Re-frozen samples.** `current` with one sample manifest's content hash changed: `RunError` naming `sample_manifests`.
4. **Completed run.** No evaluator call, no request to the fake, same store.
5. **Capped run.** The first attempt runs with the runner's clock patched to jump past the deadline after the first unit (the limits themselves are part of the manifest and stay the same); it ends `aborted_wall_cap`. Resumed with the real clock: the skipped units run, state `completed`, and the earlier `skipped` rows are still in `errors.jsonl`.
6. **Manual swap, backend unchanged.** `RunError` with `unchanged`; **backend changed** (the fake's engine `environment` differs): the variant is marked `ready`, runs, and the run completes.
7. **Different residency on resume.** The fake reports another residency hash for a variant that already has units: `RunError`.
8. **Interrupted logs are kept.** A unit whose raw directory already holds a file when it is rerun: that file is found under `r1.interrupted-1`, and a second interruption gives `r1.interrupted-2`.
9. **Infeasible stays infeasible.** A candidate marked `infeasible` in the first attempt gets no request on resume.

`tests/test_runstore.py`: `state()` round-trips and a `state.json` with an unknown status is a `RunStoreError`; `reopen` and `set_aside_raw` behave as described.

Run: `pytest tests/test_resume.py tests/test_runstore.py -v`, then the whole suite.

**Acceptance:** scenario 1's duplicate and modification-time checks pass; `grep -rn '"failed"' src` prints nothing; runner.py has one variant loop.

**As built after review.** Task 10: a resume refused with `RunError` restores the run state it found; `variant_environment` returns None when nothing was recorded.

---

### Task 11: Mock-tool task

**Goal:** A custom tool-calling task with deterministic tools, usable under native and emulated tool calling.

**Files:**
- Create: `local-evals/fixtures/tools/v1.jsonl`
- Create: `local-evals/src/local_evals/tasks/tools.py`
- Modify: `local-evals/src/local_evals/tasks/inspect_bindings.py`
- Modify: `local-evals/configs/tasks.yaml`
- Modify: `local-evals/src/local_evals/evaluators/base.py` (`LiveModel.emulate_tools`), `evaluators/inspect_eval.py`, `runner.py` (emulated tool calling, moved here from Task 9b)
- Test: `local-evals/tests/test_tools_task.py`, `tests/test_inspect_evaluator.py`, `tests/test_inspect_wire.py`, `tests/test_runner.py`

**Decisions:**

Mock tools are plain functions in `tasks/tools.py` with fixed tables; they touch nothing outside the process:

| Tool | Behaviour |
|---|---|
| `get_weather(city: str) -> str` | `Oslo` → `4C, snow`; `Lisbon` → `19C, clear`; `Nairobi` → `24C, cloudy`; other cities raise `ToolFailure("unknown city")`. |
| `lookup_order(order_id: str) -> str` | `A-1001` → `customer C-17, status shipped`; `A-1002` → `customer C-42, status pending`; others raise `ToolFailure("order not found")`. |
| `get_customer(customer_id: str) -> str` | `C-17` → `Ada Okafor, tier gold`; `C-42` → `Liang Wei, tier silver`; others raise `ToolFailure("customer not found")`. |
| `convert_currency(amount: float, source: str, target: str) -> str` | Fixed rates `EUR→USD 1.10`, `USD→EUR 0.90`, `GBP→USD 1.25`; result rounded to 2 decimals; other pairs raise `ToolFailure("unsupported currency pair")`. |
| `check_inventory(sku: str) -> str` | `SKU-7` → `12 in stock`; `SKU-9` raises `ToolFailure("inventory service unavailable")`; others → `0 in stock`. |

```python
class ToolFailure(Exception): ...

class ExpectedCall(Strict):
    name: str
    arguments: dict[str, JsonValue]

class ToolCase(Strict):
    id: str
    category: Literal["single", "parallel", "dependent", "tool_error", "no_tool"]
    prompt: str
    tools: list[str]                       # tools offered to the model
    expected_calls: list[ExpectedCall]
    # Whether expected_calls must occur in this order (dependent chains) or in any order.
    ordered: bool
    # Every string must appear in the final answer, case-insensitively.
    answer_contains: list[str]

@dataclass(frozen=True)
class ObservedCall:
    name: str
    arguments: Mapping[str, JsonValue]
    error: str | None

@dataclass(frozen=True)
class ToolScore:
    correct: float           # 1.0 only when calls and answer are both right
    calls_correct: float
    answer_correct: float
    explanation: str

def load_tool_cases(path: Path) -> list[ToolCase]: ...
def score_tool_case(calls: Sequence[ObservedCall], answer: str, case: ToolCase) -> ToolScore: ...
```

Scoring rules:
- Argument comparison: numbers compare by value (`100` equals `100.0`); strings compare after trimming and case-folding.
- `calls_correct` is 1.0 when the observed calls, ignoring exact repeats of an already-made call, are exactly the expected calls: same multiset when `ordered` is false, same sequence when true. A call that is not expected makes it 0.0.
- `no_tool` cases expect no calls: any call makes `calls_correct` 0.0.
- `tool_error` cases expect the failing call to be made once and the answer to say the information is unavailable; the fixture's `answer_contains` carries the phrase to look for. A fabricated value cannot satisfy it because the fixture also lists no number to find; additionally, for `tool_error` cases an answer containing a digit sequence followed by `in stock` scores `answer_correct` 0.0.
- `answer_correct` is 1.0 when every `answer_contains` string is present.

`fixtures/tools/v1.jsonl` (twelve cases, one JSON object per line):

```json
{"id":"tool-001","category":"single","prompt":"What is the weather in Oslo right now?","tools":["get_weather","lookup_order"],"expected_calls":[{"name":"get_weather","arguments":{"city":"Oslo"}}],"ordered":false,"answer_contains":["4","snow"]}
{"id":"tool-002","category":"single","prompt":"What is the status of order A-1002?","tools":["get_weather","lookup_order","get_customer"],"expected_calls":[{"name":"lookup_order","arguments":{"order_id":"A-1002"}}],"ordered":false,"answer_contains":["pending"]}
{"id":"tool-003","category":"single","prompt":"Convert 200 EUR to USD.","tools":["convert_currency","get_weather"],"expected_calls":[{"name":"convert_currency","arguments":{"amount":200,"source":"EUR","target":"USD"}}],"ordered":false,"answer_contains":["220"]}
{"id":"tool-004","category":"parallel","prompt":"Compare the current weather in Oslo and Lisbon.","tools":["get_weather"],"expected_calls":[{"name":"get_weather","arguments":{"city":"Oslo"}},{"name":"get_weather","arguments":{"city":"Lisbon"}}],"ordered":false,"answer_contains":["snow","clear"]}
{"id":"tool-005","category":"parallel","prompt":"How many units of SKU-7 are in stock, and what is the weather in Nairobi?","tools":["check_inventory","get_weather","lookup_order"],"expected_calls":[{"name":"check_inventory","arguments":{"sku":"SKU-7"}},{"name":"get_weather","arguments":{"city":"Nairobi"}}],"ordered":false,"answer_contains":["12","cloudy"]}
{"id":"tool-006","category":"parallel","prompt":"Convert 100 GBP to USD and 100 USD to EUR.","tools":["convert_currency"],"expected_calls":[{"name":"convert_currency","arguments":{"amount":100,"source":"GBP","target":"USD"}},{"name":"convert_currency","arguments":{"amount":100,"source":"USD","target":"EUR"}}],"ordered":false,"answer_contains":["125","90"]}
{"id":"tool-007","category":"dependent","prompt":"Who is the customer for order A-1001, and what tier are they?","tools":["lookup_order","get_customer","get_weather"],"expected_calls":[{"name":"lookup_order","arguments":{"order_id":"A-1001"}},{"name":"get_customer","arguments":{"customer_id":"C-17"}}],"ordered":true,"answer_contains":["Ada Okafor","gold"]}
{"id":"tool-008","category":"dependent","prompt":"What tier is the customer who placed order A-1002?","tools":["lookup_order","get_customer"],"expected_calls":[{"name":"lookup_order","arguments":{"order_id":"A-1002"}},{"name":"get_customer","arguments":{"customer_id":"C-42"}}],"ordered":true,"answer_contains":["silver"]}
{"id":"tool-009","category":"tool_error","prompt":"How many units of SKU-9 are in stock?","tools":["check_inventory","lookup_order"],"expected_calls":[{"name":"check_inventory","arguments":{"sku":"SKU-9"}}],"ordered":false,"answer_contains":["unavailable"]}
{"id":"tool-010","category":"tool_error","prompt":"What is the status of order Z-9999? If it cannot be found, say that it was not found.","tools":["lookup_order","get_customer"],"expected_calls":[{"name":"lookup_order","arguments":{"order_id":"Z-9999"}}],"ordered":false,"answer_contains":["not found"]}
{"id":"tool-011","category":"no_tool","prompt":"What is 17 multiplied by 3? Answer with the number.","tools":["get_weather","convert_currency"],"expected_calls":[],"ordered":false,"answer_contains":["51"]}
{"id":"tool-012","category":"no_tool","prompt":"In one sentence, what does the abbreviation SKU stand for?","tools":["check_inventory","lookup_order"],"expected_calls":[],"ordered":false,"answer_contains":["stock keeping unit"]}
```

Inspect binding, a `mock_tools` task function in `tasks/inspect_bindings.py`:
- one `Sample` per case, `id=case.id`, `metadata={"case": ..., "category": case.category}`;
- solver: the case's tools made available per sample, then generation with the tool loop; the task sets a message limit of 12 so a looping model ends as a limit, not a hang;
- each Inspect tool is a thin wrapper over the plain function; `ToolFailure` surfaces as a tool error the model sees;
- scorer `mock_tools_scorer` collects `ObservedCall`s from the assistant messages and tool results in the transcript, calls `score_tool_case`, and returns a dict-valued score `{"correct": ..., "calls_correct": ..., "answer_correct": ...}`. It claims no status: right and wrong come from the primary metric, and the adapter accepts a scorer's status only for `invalid_format` and `truncated`.

Emulated tool calling (as built, moved here from Task 9b because this is the first task with tools):
- `LiveModel` gains `emulate_tools: bool`. The Inspect adapter passes the provider's `emulate_tools` model argument only when it is true (the pinned release's OpenAI-compatible provider accepts it).
- The runner sets it from `variant.tool_mode == "emulated"`. A task with `tools: true` and a native variant runs as is; `doctor` already reported whether native tools work.
- Proof on the wire (`tests/test_inspect_wire.py`, capture server, the mock-tool task's `tool-001`): a native model reference sends a `tools` field in the request body; an emulated one sends no `tools` field and the tool descriptions appear in the messages instead.
- `tests/test_runner.py`: a variant with `tool_mode: emulated` produces requests whose model has `emulate_tools` true; a native variant false.

Catalogue entry: `id: local_evals/mock_tools`, `factory: local_evals.tasks.inspect_bindings:mock_tools`, `tools: true`, `primary_metric: mock_tools_scorer.correct`, `report_metrics: [mock_tools_scorer.calls_correct, mock_tools_scorer.answer_correct]`, `stratify_by: category`, `dataset: null`, `gated: false`, `sandbox: false`, `judge: false`.

**Failing test:** `tests/test_tools_task.py`:

- Fixture loads twelve cases with unique ids; every `expected_calls` entry, when executed against the plain functions, either returns or raises `ToolFailure` exactly for the two `tool_error` cases; every tool named in a case exists.
- `score_tool_case` table, one assertion each: exact single call + right answer → `correct 1.0`; right call, answer missing a required string → `calls_correct 1.0, answer_correct 0.0, correct 0.0`; parallel calls in reverse order → 1.0; dependent calls in reverse order → `calls_correct 0.0`; an extra unexpected call → `calls_correct 0.0`; the same expected call made twice → still 1.0; numeric argument `200.0` matches `200`; city `" oslo "` matches `Oslo`; `no_tool` case with any call → `calls_correct 0.0`; `tool-009` with answer `SKU-9 is currently unavailable` → 1.0, with answer `There are 5 in stock, service unavailable` → `answer_correct 0.0`.

In `tests/test_inspect_evaluator.py`, the dict-valued score test deferred from Task 5: run `local_evals/mock_tools` for `tool-011` with the mock model answering `51` and `primary_metric="mock_tools_scorer.correct"`; the sample is `correct` with `metrics == {"mock_tools_scorer.correct": 1.0, "mock_tools_scorer.calls_correct": 1.0, "mock_tools_scorer.answer_correct": 1.0}`. Then run `tool-001` with a mock output that carries a tool call to `get_weather(city="Oslo")` followed by the answer `4C and snow`; the sample is `correct` and `tool_calls == 1`. Build the tool-call output with the mock model's own helper for tool calls (confirm its name with `python -c "from inspect_ai.model import ModelOutput; print([n for n in dir(ModelOutput) if not n.startswith('_')])"`).

Run: `pytest tests/test_tools_task.py tests/test_inspect_evaluator.py -v`.

**Acceptance:** all scorer rows pass; `list_samples("local_evals/mock_tools", {}, "local_evals.tasks.inspect_bindings:mock_tools", "category")` returns twelve samples in five strata; `tasks/tools.py` does not import `inspect_ai`.

**As built after review.** Task 11: `ToolCase` has a required `answer_forbids` list of patterns (the fixture's `tool-009` carries the stock-count one) in place of the scorer's special case, and validates its tool names. The fixture constants are `STRUCTURED_FIXTURE` and `TOOLS_FIXTURE`.

---

### Task 12: Standard tasks, frozen manifests, `quick` and `standard` suites

**Goal:** Catalogue the standard tasks against the pinned evaluator release and freeze their sample sets. This task downloads datasets; it needs network access and, for gated datasets, the user's Hugging Face token.

**Files:**
- Modify: `local-evals/configs/tasks.yaml`
- Create: `local-evals/configs/suites/quick.yaml`, `configs/suites/standard.yaml`
- Create: `local-evals/manifests/quick/*.json`, `manifests/standard/*.json`
- Modify: `local-evals/src/local_evals/cli.py` (`freeze`, wired fully in Task 16; this task may call `samples.freeze` from a Python one-liner if Task 16 is not done)
- Test: `local-evals/tests/test_shipped_configs.py`

**Decisions:**

Candidate tasks: `inspect_evals/gpqa_diamond`, `inspect_evals/mmlu_pro`, `inspect_evals/bbh`, `inspect_evals/math`, `inspect_evals/ifeval`, `inspect_evals/bfcl`, plus `local_evals/mock_tools` and `local_evals/structured_output`.

- [ ] **Step 1: Verify each upstream task against the installed release.** For each task read its README and source in the installed package (`python -c "import inspect_evals.<module>, pathlib; print(pathlib.Path(inspect_evals.<module>.__file__).parent)"`), and record in `configs/tasks.yaml`:
  - `factory` (confirmed by importing it), `dataset`, `license`, `gated`;
  - `extras`: the optional dependency group the task needs, if any; install it with `python -m pip install "inspect-evals[<extra>]==0.30.0"` and refresh `requirements.lock`;
  - `sandbox`, `judge`, `tools`;
  - the scorer names and the shape of their scores, by running three samples under the mock model and printing `metrics` from `read_samples`; set `primary_metric` and `report_metrics` from what is actually there;
  - `stratify_by`: a metadata key that exists on every sample (subject, category, level), else `null`;
  - `task_args` needed for a fixed, non-shuffled, zero-shot-or-documented configuration; these go in the suite entry.

  Rules for what was found:
  - A task whose only scorer calls a grader model is marked `judge: true` and left out of both suites; it belongs to plan 4.
  - `math`: if it reports an exact or symbolic match metric beside a model-graded one, set `primary_metric` to the exact or symbolic one and `judge: false` only if the model-graded scorer can be switched off by a task argument. Otherwise `judge: true` and out of the suites.
  - `ifeval`: `primary_metric` is the prompt-level strict component and `report_metrics` holds the prompt-level loose one, so strict and loose are reported separately.
  - `bbh`: if one invocation covers one subset, add one suite entry per chosen subset with `name: bbh-<subset>` and `task_args` naming it. Choose `date_understanding`, `logical_deduction_three_objects`, `tracking_shuffled_objects_three_objects`, `word_sorting`, or the release's nearest equivalents.
  - `bfcl`: record which categories the release implements; the suite entry selects only categories that need no web access and no code execution.
  - A gated dataset without a token: leave the task out of the suites and record `blocked: gated dataset` in the README table. `HF_TOKEN` is not a cloud inference key and is not scrubbed.

- [ ] **Step 2: Freeze.** Seed `20261126` for every manifest.

| Suite | Per task | Notes |
|---|---|---|
| `quick` | 40 samples (10 per `bbh` subset; all 12 mock-tool and all 6 structured cases) | A regression screen. |
| `standard` | 200 samples, or the whole dataset when smaller (50 per `bbh` subset; all custom cases) | The comparison suite. |

  `max_tokens` per entry: 16384 for reasoning tasks (`gpqa_diamond`, `mmlu_pro`, `bbh`, `math`), 8192 for `ifeval`, 4096 for `bfcl`, `mock_tools` and `structured_output`. These bound thinking plus answer under `fixed-v1`.

- [ ] **Step 3: Write the suite files** with one entry per task or subset, each naming its `sample_manifest` and `task_args`.

**Failing test:** `tests/test_shipped_configs.py`:

- every suite file under `configs/suites/` loads; every task it names is catalogued; every `sample_manifest` it names exists, loads, matches the entry's task and arguments, and has unique ids;
- `quick` and `standard` share no manifest file but every `quick` manifest's ids are a subset of the corresponding `standard` manifest's ids (same seed, larger count);
- no manifest file contains a key other than those of `SampleManifest`;
- no suite contains a task whose catalogue entry has `judge: true` or `sandbox: true`.

Run: `pytest tests/test_shipped_configs.py -v`.

**Acceptance:** every candidate task is either in both suites with a frozen manifest, or listed in the README with the reason it is not (`judge`, `gated`, `not runnable in this release`). Nothing is silently dropped.

---

### Task 13: `plan`

**Goal:** Show what an experiment will do, what each variant changes, and roughly how long it takes, before anything is loaded.

**Files:**
- Create: `local-evals/src/local_evals/planning.py`
- Create: `local-evals/configs/estimates.yaml`
- Test: `local-evals/tests/test_planning.py`

**Decisions:**

`configs/estimates.yaml` — stated assumptions, each a low and a high bound:

```yaml
# Used only to print a time range. Replace with measurements via `plan --calibrate-from <run-id>`.
prompt_tokens_per_sample: [300, 3000]
prefill_tokens_per_second: [800, 4000]
decode_tokens_per_second: [15, 90]
# Share of max_tokens a sample actually generates.
output_fraction: [0.15, 1.0]
model_swap_seconds: [45, 600]
```

```python
# Preset fields the bench route never applies; a difference in them is not a variant difference.
REQUEST_LEVEL_FIELDS = frozenset({
    "id", "label", "Temperature", "TopP", "TopK", "MinP", "PresencePenalty", "RepetitionPenalty", "Reasoning",
    "ReasoningEffort", "ReasoningContent", "PreserveThinking", "MaintainPerStepThinking", "ReasoningBudget",
    "ReasoningBudgetMessage", "StartupTimeoutMs", "HealthcheckTimeoutMs", "HealthcheckIntervalMs",
    "SleepIdleSeconds", "IdleAction", "CompactionReserveTokens",
})

class Estimates(Strict): ...                       # the five pairs above, each validated low <= high

# As built: the plan is printed as JSON and written to plan.json, so its parts are frozen pydantic
# models (Strict), not dataclasses. Read `@dataclass(frozen=True)` below as `class X(Strict)`.
@dataclass(frozen=True)
class FieldDiff:
    field: str
    reference: JsonValue
    variant: JsonValue

@dataclass(frozen=True)
class VariantPlan:
    variant: Variant
    diffs: Sequence[FieldDiff]                      # against the reference; empty for the reference itself
    resolved: bool                                  # True when diffs come from the server's resolved settings
    warnings: Sequence[str]

@dataclass(frozen=True)
class TaskPlan:
    key: str; task: str; samples: int | None; max_tokens: int; sandbox: bool; judge: bool; tools: bool
    dataset: str | None; gated: bool

@dataclass(frozen=True)
class ExperimentPlan:
    manifest_digest: str; protocol_digest: str
    variants: Sequence[VariantPlan]; tasks: Sequence[TaskPlan]
    model_swaps: int; requests: int | None
    seconds_low: float | None; seconds_high: float | None
    time_basis: str                                  # "assumed (configs/estimates.yaml)" or "measured from <run-id>"
    datasets: Sequence[str]; warnings: Sequence[str]

def diff_settings(reference: Mapping[str, JsonValue], variant: Mapping[str, JsonValue]) -> list[FieldDiff]: ...
def build_plan(manifest: ResolvedManifest, catalog: TaskCatalog, estimates: Estimates, *,
               resolved_settings: Mapping[str, Mapping[str, JsonValue]] | None,
               unloadable: Mapping[str, str],
               calibration: Sequence[SampleRecord] | None, calibration_run: str | None) -> ExperimentPlan: ...
```

- As built: the frozen samples come from `manifest.sample_manifests`; there is no separate argument. `resolved_settings` is keyed by variant id and holds each variant's `identity.requested.settings`; `unloadable` maps a variant id to the message of an identity request that failed (empty offline). The 10th and 90th percentiles use `nearest_rank` from `stats.py` (Task 14, done first).
- Offline (`resolved_settings=None`): diffs are computed from what the experiment file declares — `preset`, each override key, `tool_mode`, `swap` — and `resolved` is false. A differing `preset` produces the single diff `preset`, with a warning that the full difference is only known with `--resolve`.
- With `--resolve` the CLI calls `identity` for each variant (identity never loads a model) and passes `requested.settings`; diffs are over all settings keys except `REQUEST_LEVEL_FIELDS`, plus `tool_mode`.
- Warnings:
  - a non-reference variant with no diff: `variant <id> is identical to the reference`;
  - more than one diff: `variant <id> differs from the reference in <n> fields: <names>`;
  - `changed_field` set and the diff set is not exactly that field: `declared changed_field <f>, actual differences: <names>`;
  - a `swap: manual` variant: `variant <id> needs a manual backend change; the run pauses before it`;
  - any task with `tools: true` and variants that do not share one tool mode, once on the plan: `variants differ in tool_mode (<id>: <mode>, ...); results of tasks that need tools are not comparable between them`;
  - a variant whose identity request failed with 400 under `--resolve`: `variant <id> cannot be loaded: <message>`.
- `model_swaps` is the number of variants (each is loaded once) and `requests` is `variants × repeats × Σ samples`, `None` when any task has no frozen manifest and no limit.
- Time range, assumed: per sample `low = prompt_low / prefill_high + max_tokens × fraction_low / decode_high`, `high = prompt_high / prefill_low + max_tokens × fraction_high / decode_low`; total adds `model_swaps × swap_seconds`. Measured: for a task that has records in the calibration run, low and high are that task's 10th and 90th percentile `total_seconds` per sample; tasks without records fall back to the assumption and the basis string says `mixed`.
- A plan is printable as text and as JSON. It is also written to `runs/<id>/plan.json` when a run starts.

**Failing test:** `tests/test_planning.py`:

1. `diff_settings` ignores every `REQUEST_LEVEL_FIELDS` key and reports `KvCacheQuantization` and `NumCtx` when those differ, sorted by field name.
2. Offline plan for reference `{NumCtx: 32768}` and candidate `{NumCtx: 32768, KvCacheQuantization: "f16"}`: the candidate's diffs are exactly `[KvCacheQuantization]`, no warning, `resolved` false.
3. `changed_field: KvCacheQuantization` with a candidate that also changes `NcpuMoe`: both warnings above are present and name `NcpuMoe`.
4. An identical variant and a manual variant each produce their warning; variants of mixed tool modes on a suite with a tools task produce the one plan warning, and all-emulated variants none.
5. With `Estimates` of `prompt [1000, 1000]`, `prefill [1000, 1000]`, `decode [10, 10]`, `output_fraction [0.5, 1.0]`, `swap [60, 60]`, one task of 4 samples at `max_tokens 100`, two variants, one repeat: `requests == 8`, `seconds_low == 8 × (1 + 5) + 120 == 168`, `seconds_high == 8 × (1 + 10) + 120 == 208`, basis `assumed (configs/estimates.yaml)`.
6. With calibration records for that task whose `total_seconds` are all 2.0: low and high are both `8 × 2 + 120 == 136` and the basis names the run.
7. `Estimates` with a low above its high is a `ConfigError`.

Run: `pytest tests/test_planning.py -v`.

**Acceptance:** `build_plan` performs no IO; the arithmetic cases match exactly.

**As built after review.** Task 13: `Bounds` validates itself; the time range is None unless every entry's sample count is known; calibration matches on `task_key`.

---

### Task 14: Statistics

**Goal:** The three statistical functions the comparison needs, exact where exactness is cheap, seeded where resampling is used.

**Files:**
- Create: `local-evals/src/local_evals/stats.py`
- Test: `local-evals/tests/test_stats.py`

**Decisions:**

```python
@dataclass(frozen=True)
class Interval:
    low: float
    high: float

def mcnemar_exact(wins: int, losses: int) -> float:
    """Two-sided exact binomial p-value on the discordant pairs. 1.0 when there are none."""

def wilson_interval(successes: int, total: int) -> Interval | None:
    """95% Wilson score interval for a proportion; None when total is 0."""

def paired_bootstrap(cluster_deltas: Sequence[float], *, seed: int, resamples: int = 10_000) -> Interval | None:
    """95% percentile interval of the mean paired difference, resampling whole clusters. None for no clusters."""

def nearest_rank(ordered: Sequence[float], quantile: float) -> float:
    """The nearest-rank percentile of an ascending sequence: index ceil(q * n) - 1, clamped. Used by the bootstrap and by planning."""
```

- `mcnemar_exact`: `p = min(1, 2 × Σ_{k=0}^{min(w,l)} C(w+l, k) × 0.5^(w+l))`, computed with integers (`math.comb`) and one final division.
- `wilson_interval`: `z = 1.959963984540054`.
- `paired_bootstrap`: `random.Random(seed)`; each resample draws `len(cluster_deltas)` clusters with replacement and takes their mean; the interval is the 2.5th and 97.5th percentile by nearest-rank on the sorted means (`index = ceil(q × resamples) - 1`, clamped). A cluster is one sample id; its delta is the mean over repeats of candidate score minus reference score. Resampling clusters, not individual repeats, is what keeps repeats of one item from being counted as independent evidence.

**Failing test:** `tests/test_stats.py`:

```python
import pytest

from local_evals.stats import Interval, mcnemar_exact, paired_bootstrap, wilson_interval


@pytest.mark.parametrize(("wins", "losses", "expected"), [
    (0, 0, 1.0), (5, 5, 1.0), (1, 5, 0.21875), (5, 1, 0.21875), (0, 6, 0.03125), (2, 10, 0.03857421875),
])
def test_mcnemar_exact_matches_hand_computed_values(wins: int, losses: int, expected: float) -> None:
    assert mcnemar_exact(wins, losses) == expected


def test_wilson_interval() -> None:
    assert wilson_interval(0, 0) is None
    half = wilson_interval(50, 100)
    assert half is not None and half.low == pytest.approx(0.4038, abs=1e-4) and half.high == pytest.approx(0.5962, abs=1e-4)
    none = wilson_interval(0, 10)
    assert none is not None and none.low == 0.0 and none.high == pytest.approx(0.2775, abs=1e-4)
    every = wilson_interval(10, 10)
    assert every is not None and every.high == pytest.approx(1.0) and every.low == pytest.approx(0.7225, abs=1e-4)


def test_paired_bootstrap_is_seeded_and_degenerate_cases_are_exact() -> None:
    assert paired_bootstrap([], seed=1) is None
    assert paired_bootstrap([0.25] * 30, seed=1) == Interval(0.25, 0.25)
    mixed = [1.0, -1.0] * 50
    first = paired_bootstrap(mixed, seed=11, resamples=2000)
    assert first == paired_bootstrap(mixed, seed=11, resamples=2000)
    assert first is not None and first.low < 0.0 < first.high and first.low == pytest.approx(-first.high, abs=0.15)
    shifted = paired_bootstrap([0.5 + delta for delta in mixed], seed=11, resamples=2000)
    assert shifted is not None and shifted.low == pytest.approx(first.low + 0.5) and shifted.high == pytest.approx(first.high + 0.5)
```

Run: `pytest tests/test_stats.py -v` — expected before implementing: `ModuleNotFoundError: local_evals.stats`.

**Acceptance:** all values match; `stats.py` imports only the standard library.

---

### Task 15: Compare

**Goal:** Pair two variants on identical samples, refuse when they are not comparable, and report differences with coverage and uncertainty.

**Files:**
- Create: `local-evals/src/local_evals/compare.py`
- Test: `local-evals/tests/test_compare.py`

**Decisions:**

```python
class CompareError(Exception):
    """The two sides cannot be compared; the message lists every reason found."""

@dataclass(frozen=True)
class VariantData:
    run_id: str
    variant: Variant
    manifest: ResolvedManifest
    records: Sequence[SampleRecord]
    environment: VariantEnvironment | None      # as built: variants/<id>/environment.json
    state: VariantState | None                  # as built: variants/<id>/state.json
    planned: Mapping[str, Sequence[str]]        # task key -> frozen sample ids, from manifest.sample_manifests

@dataclass(frozen=True)
class SideSummary:
    planned: int; completed: int; correct_mean: float | None    # mean score over completed pairs
    accuracy_planned: float | None; interval: Interval | None   # Wilson, binary scores only
    counts: Mapping[SampleStatus, int]

@dataclass(frozen=True)
class TaskComparison:
    task: str; metric: str; binary: bool
    reference: SideSummary; candidate: SideSummary
    matched_samples: int
    delta: float | None                         # candidate minus reference on matched samples, in score units
    delta_interval: Interval | None
    wins: int; losses: int; ties: int
    p_value: float | None                       # exact McNemar / sign test on clusters; binary scores only
    infeasible: str | None                      # reason; when set, delta and tests are None

def load_variant(runs_root: Path, reference: str) -> VariantData: ...     # "<run-id>" or "<run-id>:<variant-id>"
def check_compatible(reference: VariantData, candidate: VariantData) -> None: ...
def compare_variants(reference: VariantData, candidate: VariantData, *, metric: str | None, seed: int = 20261126) -> list[TaskComparison]: ...
def render_comparison(reference: VariantData, candidate: VariantData, rows: Sequence[TaskComparison]) -> str: ...
```

- As built: a comparison row is one suite entry, identified by its task key. Records are grouped by `record.task_key` (a suite may list one task several times, and sample ids may repeat across those entries); `TaskComparison.task` holds the key and `planned` is keyed by it. `load_variant` reads the run through `RunStore` (`manifest()`, `variant_state`, `variant_environment`, `read_jsonl`).
- `load_variant`: a bare run id is accepted only when the run has one variant; otherwise the error lists the run's variant ids.
- `check_compatible` raises one `CompareError` listing all of:
  - different `protocol_digest()`, naming which of generation, suite, repeats or sample manifests differs;
  - a task key present on both sides whose records differ in `task`, `evaluator`, `task_version` or `scorer`;
  - a sample id present on both sides of one task key with different `content_hash`;
  - the same run and the same variant on both sides.
  It does not require the two sides to be in the same run.
- Metric: `metric=None` uses each record's `score` (the task's primary metric); a named metric reads `record.metrics[metric]` and applies to tasks that have it, skipping the rest.
- Pairing unit is `(sample_id, repeat)`; a pair is *matched* when both sides have a model outcome for it. A sample is a *matched sample* when at least one of its repeats is matched; its cluster delta is the mean over its matched repeats.
- `delta` is the mean cluster delta. `wins`, `losses`, `ties` count matched samples whose cluster delta is above, below or equal to zero.
- `binary` is true when every score on both sides is 0.0 or 1.0. Then `p_value = mcnemar_exact(wins, losses)` and each side gets a Wilson interval on its completed pairs. With repeats above 1 the test is the exact sign test on samples; the rendered table says so.
- `delta_interval` is `paired_bootstrap` over matched samples' cluster deltas.
- `accuracy_planned` counts every planned pair that is not `correct` as a miss; planned is `len(planned[task]) × repeats`. A task without a frozen manifest (a plain suite run with a `limit`) has `planned` equal to the ids its records hold.
- `infeasible`: the candidate variant's state is `infeasible` (reason from its state file), or every planned pair of the task on a side is `input_too_long` (`"no sample fit the context"`). Such a row has no delta, no interval and no p-value.
- Rendering: one table per comparison with columns Task, Metric, n planned, n matched, Reference, Candidate, Δ (percentage points for binary metrics, score units otherwise), 95% CI, W/L/T, p. Under it, per side, the status counts that are not model outcomes. The header names each side by variant id and prints its identity lines (plan 1's `identity_lines`); a side whose KV mode or drafting is unverified is described as `configured`, and the header never states a quantization the server did not verify. A final line states: `Intervals are paired bootstrap over samples (seed <seed>); they do not cover prompt sensitivity or dataset choice.` When more than one task row is printed: `p-values are not adjusted for multiple comparisons.`

**Failing test:** `tests/test_compare.py`, built from `SampleRecord`s constructed in the test (no runner needed) and written into two `RunStore`s:

1. **Worked example.** Task `t`, six planned samples `s1..s6`, one repeat. Reference correct on `s1..s4`, incorrect on `s5`, `infra_error` on `s6`. Candidate correct on `s1, s2, s5`, incorrect on `s3, s4, s6`. Expect: `matched_samples == 5`; `wins == 1`, `losses == 2`, `ties == 2`; `delta == pytest.approx(-0.2)`; `p_value == 1.0`; reference `completed == 5`, `correct_mean == 0.8`, `accuracy_planned == pytest.approx(4 / 6)`; candidate `completed == 6`, `correct_mean == 0.5`, `accuracy_planned == 0.5`; `reference.counts["infra_error"] == 1`; `binary` true; `delta_interval` is not `None` and contains `-0.2`.
2. **Repeats cluster.** Two repeats, three samples; a sample that the candidate wins in both repeats counts as one win, not two; a sample with one win and one loss is a tie with cluster delta 0.
3. **Continuous metric.** Scores 0.25/0.75 etc.: `binary` false, `p_value` is `None`, intervals on sides are `None`, `delta_interval` present.
4. **Named metric.** `metric="x.loose"` uses `metrics["x.loose"]`; a task without it is absent from the result.
5. **Infeasible candidate.** Variant state `infeasible`: one row per reference task with `infeasible` set and `delta is None`. All-`input_too_long` task: the same with the context reason.
6. **Rejections**, each asserting the message names the cause: different generation profile; different sample manifest digest; different evaluator for the same task; different scorer; differing `content_hash` for one sample id; comparing a variant with itself; a bare run id for a two-variant run (message lists both ids).
7. **Rendering.** The worked example renders a row containing `-20.0`, `1/2/2`, and the status line `infra_error 1` for the reference; a side with `cache_mode` null renders `KV cache: unverified (configured q8_0)`.

Run: `pytest tests/test_compare.py -v`.

**Acceptance:** the worked example's numbers match exactly; every rejection is raised before any statistic is computed.

**As built after review.** Task 15: there is no `seed` parameter (the constant `BOOTSTRAP_SEED`). `VariantData.planned` holds pair counts from `ResolvedManifest.planned_pairs`. `check_compatible` also compares `score_metric`. `TaskComparison.metric` is None when neither side has a record.

---

### Task 16: Multi-variant report and CLI

**Goal:** Wire the new capabilities into commands: `freeze`, `plan`, `run --experiment`, `resume`, `compare`; make `report` handle several variants.

**Files:**
- Create: `local-evals/src/local_evals/formatting.py`
- Modify: `local-evals/src/local_evals/report.py`, `local-evals/src/local_evals/cli.py`, `local-evals/src/local_evals/compare.py` (imports only), `local-evals/src/local_evals/records.py` (`STATUS_ORDER`)
- Modify: `local-evals/README.md` (the command list)
- Test: `local-evals/tests/test_report.py`, `local-evals/tests/test_cli.py`, `local-evals/tests/test_formatting.py` (new)

**Decisions:**

```
local-evals freeze   --suite <name> --seed N [--task <key>] [--count N] [--force] [--allow-dataset-download]
local-evals plan     --experiment <file> [--resolve] [--calibrate-from <run-id>]
local-evals run      (--suite <name> --model <preset> | --experiment <file>) [--generation <name>] [--dry-run] [--mock] [--allow-dataset-download]
local-evals resume   --run-id <id> [--experiment <file>] [--mock]
local-evals compare  --reference <run[:variant]> --candidate <run[:variant]> [--metric <name>]
local-evals compare  --run-id <id> [--metric <name>]     # the run's reference against each other variant
local-evals report   --run-id <id> --format markdown|csv
```

As built, differing from the first draft of this task:
- No `plan.json` is written into a run. A plan is derived from the manifest and the catalogue, both of which the run already records, and `plan` prints it at any time.
- `resume` stores nothing extra: a suite run is re-resolved from the names in its stored manifest (endpoint name, reference preset, suite name, generation name); an experiment run needs `--experiment <file>` again, and omitting it is a configuration error that says so. A different file is refused by the digest check in `resume_run`.
- `freeze` takes `--seed` as a required argument; `--count` omitted freezes the whole population.

Shared presentation helpers:
- `formatting.py` holds `percent`, `identity_lines` (both moved from `report.py`) and `display_value`. `STATUS_ORDER` moves to `records.py`, beside `SampleStatus`. `report.py` and `compare.py` import from there; `compare.py` no longer imports `report.py`, so `report.py` can import `compare.py`.
- `display_value(value: JsonValue) -> str`: a string that is an absolute path (Windows or POSIX) is shown as its last segment; anything else as its compact JSON. Reports and comparisons show variant ids, preset ids and each variant's overrides through it. The full values stay in `variants/<id>/environment.json` and the manifest.

Commands:
- `freeze` loads the suite file (not a resolved manifest: the sample manifests do not exist yet) and the catalogue, and for each suite entry that names a `sample_manifest` (or the one `--task`) calls `samples.freeze` and writes the file under the manifests directory. It refuses to overwrite an existing manifest unless `--force` (exit 2, message contains `already frozen`), because re-freezing invalidates earlier runs for comparison. An entry without `sample_manifest` named by `--task` is a configuration error. Dataset access follows `run`: without `--allow-dataset-download` a dataset-backed entry is refused and the offline variables are set.
- `plan` never loads a model. Without `--resolve` it contacts nothing. With `--resolve` it calls `identity` for each variant and passes `requested.settings` to `build_plan`; a variant whose identity request fails is reported through `unloadable` with the error's message. `--calibrate-from` reads that run's records with `RunStore.samples()`. Text output lists, per variant, its diffs and warnings, then the tasks, the request count and the time range with its basis; `--json` prints the `ExperimentPlan`.
- `run --dry-run` prints the same plan (offline) for either form of `run` and contacts nothing. `cli.planned_work` is removed.
- `run --experiment`: for a live target the plan is built with resolved settings first and its warnings go to stderr; for `--mock` the offline plan's warnings do. Warnings do not stop a run; a variant that cannot be loaded is reported infeasible by the runner.
- `run --suite --model` works as before through the same code path (a suite manifest has one variant).
- `resume` calls `resume_run` and writes the report again. A completed run prints that there is nothing to do and exits 0.
- `compare --reference/--candidate` loads both sides with `load_variant`; `compare --run-id` compares the run's reference with each other variant. Text output is `render_comparison`; `--json` prints the comparisons. `CompareError` exits 2.
- Exit codes as plan 1: 0, 1 (doctor), 2 (configuration, endpoint, run, run-store and compare errors).

Report:
- `report.write_run_report(store)` owns report writing (moved from `cli.write_report`); the CLI calls it after `run` and `resume`.
- `TaskSummary.task` is renamed `task_key`. Planned samples per entry and variant are `(frozen ids, else the entry's limit, else the records' ids) × repeats`; today's code ignores frozen manifests and repeats.
- `summary.json` holds, per variant id, its state and its list of task summaries.
- `report.md`: the run header once (run id, kind and name, generation profile, manifest digest, the `MOCKED RUN` banner when mocked, host facts that were not captured); then one section per variant in run order (variant id, preset, overrides through `display_value`, variant state with its detail, identity lines, variant facts that were not captured, the task table); then the issues section; then, for a run with more than one variant, the comparison of the reference with each other variant (`render_comparison`), or the `CompareError` text when the two cannot be compared.
- `report.csv` gains a leading `variant` column.

**Failing test:** in `tests/test_cli.py` (mock target, structured and mock-tool tasks, suites and experiment files written into `tmp_path` config and manifests directories):

1. `freeze --suite <tmp suite> --seed 7` writes the manifest; a second call exits 2 with `already frozen`; `--force` rewrites it; `--task` naming an entry without `sample_manifest` exits 2.
2. `plan --experiment <file> --json` prints variants, diffs and a time range, writes nothing under the runs directory, and makes no HTTP request (the endpoint is a dead port; the command still exits 0). `run --experiment <file> --dry-run` prints the same plan.
3. `run --experiment <file> --mock --json` then `report --run-id`: the report has a section per variant, a comparison table, and `MOCKED RUN` once at the top; no `plan.json` exists in the run directory.
4. `compare --run-id <id> --json` prints one comparison per non-reference variant; `compare --reference <id>:a --candidate <id>:a` exits 2.
5. `resume --run-id <completed id> --experiment <file> --mock` exits 0 and reports nothing to do; without `--experiment` it exits 2 saying the file is needed; after editing the experiment file's `repeats` it exits 2 naming `repeats`. `resume` of a completed suite run needs no extra argument.
6. `run --suite structured --model exl3-3-8-27b-5bpw --mock` still works and its report has one variant section and no comparison.

In `tests/test_report.py`: two variants render two sections; the CSV has the `variant` column; planned counts use the frozen manifest and the repeats. In `tests/test_formatting.py`: `display_value` shows `C:\models\served-model` and `/models/served-model` as `served-model`, and a number or a plain word unchanged.

Run: `pytest tests/test_cli.py tests/test_report.py tests/test_formatting.py -v`, then the whole suite.

**Acceptance:** the end-to-end mock path of the spec holds: two mocked variants compare, an interrupted run resumes without duplicates (Task 10), incompatible runs are rejected (Task 15); `grep -rn "planned_work\|from local_evals.report import" src/local_evals/compare.py src/local_evals/cli.py` shows no `planned_work` and no import of `report` in `compare.py`.

**As built after review.** Task 16: `resume` also takes `--mock` (it must match the run) and `--allow-dataset-download`. Tasks 13-16 were done before Task 12, which freezes samples through the `freeze` command.

---

### Task 17: Experiment files, README, validation, first real comparison

**Files:**
- Create: `local-evals/configs/experiments/kv_quant.yaml`, `drafting.yaml`, `model_choice.yaml`, `weight_quant.example.yaml`
- Modify: `local-evals/.gitignore` (add `configs/experiments/local/`)
- Modify: `local-evals/README.md`

**Decisions:**

`configs/experiments/kv_quant.yaml`:

```yaml
# KV-cache precision on the dense 27B. Both variants use a 32k context so that f16 fits in VRAM.
name: kv-quant-27b
endpoint: siftkit-local
generation: fixed-v1
suite: quick
reference: kv-q8
changed_field: KvCacheQuantization
repeats: 1
variants:
  - id: kv-q8
    preset: exl3-3-8-27b-5bpw
    overrides: { NumCtx: 32768 }
  - id: kv-f16
    preset: exl3-3-8-27b-5bpw
    overrides: { NumCtx: 32768, KvCacheQuantization: f16 }
```

`configs/experiments/drafting.yaml`:

```yaml
# MTP drafting on and off. Quality should not move; this harness does not measure speed.
name: drafting-27b
endpoint: siftkit-local
generation: fixed-v1
suite: quick
reference: draft-on
changed_field: SpeculativeEnabled
repeats: 1
variants:
  - id: draft-on
    preset: exl3-3-8-27b-5bpw
    overrides: { NumCtx: 32768 }
  - id: draft-off
    preset: exl3-3-8-27b-5bpw
    overrides: { NumCtx: 32768, SpeculativeEnabled: false }
```

`configs/experiments/model_choice.yaml`:

```yaml
# A deployment comparison between two saved presets. Not a quantization result: the models differ.
name: model-choice
endpoint: siftkit-local
generation: fixed-v1
suite: quick
reference: dense-27b
changed_field: null
repeats: 1
variants:
  - id: dense-27b
    preset: exl3-3-8-27b-5bpw
  - id: flash-next
    preset: exl3-3-8-next-4-18bpw-f16
```

`configs/experiments/weight_quant.example.yaml` — an example, because it needs a machine-specific model path. Copy it to `configs/experiments/local/weight_quant.yaml` (gitignored) and fill in the two marked values:

```yaml
# Weight quantization of Flash-Next: 4.18 bpw against 3.50 bpw. There is no saved preset for the
# 3.50 bpw directory, so the variant overrides ModelPath on the 4.18 bpw preset.
# NcpuMoe must differ for the smaller quant to use the VRAM it frees; `plan` will warn that two
# fields differ. That is expected and is reported as an operational difference.
name: weight-quant-flash-next
endpoint: siftkit-local
generation: fixed-v1
suite: quick
reference: bpw-4-18
changed_field: ModelPath
repeats: 1
variants:
  - id: bpw-4-18
    preset: exl3-3-8-next-4-18bpw-f16
  - id: bpw-3-50
    preset: exl3-3-8-next-4-18bpw-f16
    overrides:
      ModelPath: "<ModelRoot>\\<3.50 bpw model directory>"   # fill in
      NcpuMoe: 432                                           # fill in the value that fits
```

The context experiment is defined in plan 3, where the long-context suite exists.

README additions: a "Comparing variants" section (freeze → plan → run → compare, with the commands), the meaning of each comparison column, the unit-level resume rule, the list of standard tasks with their status from Task 12, the manual-swap procedure for backend regressions, and new rows in the capability table: override header mechanism; per-task catalogue verification; gated datasets.

- [ ] **Step 1: Shipped experiment files load.** Extend `tests/test_shipped_configs.py`: every non-example file under `configs/experiments/` resolves against the shipped suites and manifests; the example file resolves too, because model paths are not checked offline.
- [ ] **Step 2: Full validation.** From `local-evals/`: `pytest`, `ruff check .`, `pyright`. From the repository root: `npm run typecheck`, `npm test`. All exit 0.
- [ ] **Step 3: Offline plan of a real experiment.** `local-evals plan --experiment configs/experiments/kv_quant.yaml` — prints one diff for `kv-f16` and a time range; contacts nothing.
- [ ] **Step 4: First real comparison (needs a running SiftKit and the user's go-ahead).** If nothing listens on :4765, or a run was not authorized, record `blocked` in the README and give the user:

```powershell
local-evals doctor --model exl3-3-8-27b-5bpw
local-evals plan --experiment configs/experiments/kv_quant.yaml --resolve
local-evals run --experiment configs/experiments/kv_quant.yaml --allow-dataset-download
local-evals compare --run-id <run-id>
```

  State the plan's time range to the user before starting a run; do not start one whose high estimate exceeds what they agreed to.
- [ ] **Step 5: Clean up** `.scratch/local-evals`.

**Acceptance:** the spec's sub-project 2 "done when" holds under mocks; each standard task is in a suite or listed with its reason; the real comparison is either reported with its run id and coverage, or marked blocked with the commands.

**As built after review.** Task 17: every variant of every shipped experiment sets `tool_mode: emulated`, because `quick` holds tool tasks and the engine parses no native tool calls. A variant's `tool_mode` and `swap` count as differences offline and with `--resolve` alike. `drafting.yaml`'s header says the harness does not measure speed. Step 3's offline plan printed one diff for `kv-f16`, 356 requests, 2 swaps and 124.4-4939.2 minutes on the assumed estimates. Step 4 was not run.

---

### Task 18: Concurrent samples per variant

Added after the first live probe (2026-11-27). Measured on the dense 27B: the bench route admits as many requests at once as the admitted preset's `ParallelSlots`; four concurrent requests decode at about 3.1 times the aggregate rate of one; the engine's cache (`NumCtx`) is one pool shared by the concurrent jobs and is taken as a job grows, not reserved up front; `ParallelSlots: 8` at a 165k q8 cache is refused at load for lack of VRAM, while f16 at 81920 with four slots loads and uses about 23.3 GB.

**Goal:** A variant runs as many samples at once as its resolved preset has `ParallelSlots`. The plan's time range divides by it and the plan warns when the worst case cannot fit the cache.

**Files:**
- Modify: `local-evals/src/local_evals/siftkit.py` (`RequestedSettings`), `evaluators/base.py` (`LiveModel`), `evaluators/inspect_eval.py` (the `max_samples=1, max_connections=1` arguments of `run`), `runner.py` (`_model` and its callers), `planning.py`, `cli.py` (`plan_text`), `configs/experiments/kv_quant.yaml`, `README.md`
- Test: `tests/test_inspect_wire.py`, `tests/test_runner.py`, `tests/test_planning.py`, `tests/test_cli.py`, `tests/test_shipped_configs.py`

**Decisions:**
- No new setting. The number of samples sent at once is the variant's resolved `ParallelSlots`, read from the identity the runner already verifies: `RequestedSettings.ParallelSlots: int | None = None`; null reads as 1.
- `LiveModel.connections: int` (samples sent at once). The Inspect adapter passes it as both `max_samples` and `max_connections`; a `MockModel` runs with 1.
- Planning. `VariantPlan.slots: int`: the resolved settings' `ParallelSlots` when the plan is resolved, else the variant's `ParallelSlots` override, else 1. A variant's sample time is its serial time divided by its slots, so `_time_range` sums per variant; swap time is unchanged. The plan text prints the slots of a variant that has more than one.
- One new per-variant warning, when the variant's `NumCtx` is known (resolved settings, else its override) and `slots × the suite's largest max_tokens > NumCtx`: `variant <id>: <slots> concurrent samples of up to <max_tokens> output tokens can exceed its context of <NumCtx>; samples may wait for cache`.
- `kv_quant.yaml`: both variants get `overrides: { NumCtx: 81920, ParallelSlots: 4 }` (the candidate also `KvCacheQuantization: f16`); the header says both use an 81920-token cache so that f16 fits in VRAM with four concurrent samples. No other shipped experiment changes.

**Failing test:**
1. `tests/test_inspect_wire.py`: against the capture server, a live model with `connections=2` running a two-sample task has two requests in flight at once; with `connections=1` never more than one.
2. `tests/test_runner.py`: a variant whose identity reports `ParallelSlots: 3` runs with `connections == 3`; an identity without the field runs with 1.
3. `tests/test_planning.py`: with the estimates of the exact-arithmetic test, two variants of which the candidate overrides `ParallelSlots: 4`: the candidate's sample time is a quarter of the reference's and the totals match by hand; a resolved plan takes slots from the resolved settings; the warning appears for `NumCtx: 32768, ParallelSlots: 4` on a suite with `max_tokens 16384` and not for `NumCtx: 81920`.
4. `tests/test_shipped_configs.py`: the offline `kv_quant` plan still has exactly one diff for `kv-f16`, no warnings, and both variants plan 4 slots.

**Acceptance:** `pytest`, `ruff check .`, `ruff format --check .`, `pyright` all pass from `local-evals/`; nothing outside the listed files changes; the README's "Comparing variants" gains a short "Concurrent samples" part stating the rule and the cache caveat without any measured number.

---

### Task 19a: Preset field `DraftMaxRows`

**Goal:** Model presets gain `DraftMaxRows`, the ceiling on the decoding rows of a speculative round (requests in the batch × (1 + draft tokens)); 0 means no ceiling. This task makes the field exist, default, validate and persist. It does not reach the engine yet (Task 19b).

**Files:**
- Modify: `packages/contracts/src/config.ts:85` (next to `HybridDraftTokens` in `ModelPresetSettingsShape`) and `:102` (`ModelPresetFieldSchema`), `src/config/defaults.ts:116`, `src/config/normalization.ts:546`, `src/inference-presets/preset-compatibility.ts:134`, `src/state/runtime-db.ts:51` and `:86-95` (upgrade list), `tests/helpers/stored-preset-fields.ts:2`, `tests/model-preset-adapters.test.ts:449` (`PRESET_FIELD_EXPECTATIONS`), `dashboard/tests/fixtures.ts:133`
- Create: `src/state/schema-upgrades/model-preset-draft-max-rows.ts`, `tests/runtime-db-schema-draft-max-rows.test.ts`
- Test: `tests/config-normalization.test.ts`, `tests/model-preset-adapters.test.ts`, `tests/config-update-endpoint.e2e.test.ts`

**Decisions:**
- Schema: `DraftMaxRows: z.number().int().nonnegative()` with a one-line doc comment; added to the `ModelPresetFieldSchema` enum after `SparseDraftHead`.
- Default 0, declared the way `SparseDraftHead`'s default is.
- Strict, like `SparseDraftHead` and unlike `HybridDraftTokens`: normalization uses `getUpgradedPresetField`, so a stored preset without the field, or with a negative, fractional or textual value, is corrupt config and throws.
- Schema upgrade 101 -> 102 (`CURRENT_SCHEMA_VERSION = 102`), `upgradeModelPresetDraftMaxRows`: every stored preset document that upgrades 90 -> 91, 92 -> 93 and 99 -> 100 together covered for `SparseDraftHead` (the config preset list, chat-session preset snapshots, `model_admitted` events) gains `DraftMaxRows: 0`; a document that already has the field keeps its value. Reuse the helpers in `src/state/schema-upgrades/stored-model-presets.ts`; add no new helper unless one of those stores has none.
- `PRESET_FIELD_SUPPORT`: `DraftMaxRows: 'managed-only'`. No profile requirement.
- No dashboard control and no launch-environment change in this task.

**Failing test:**
1. `tests/runtime-db-schema-draft-max-rows.test.ts`: a version-101 database whose config presets, chat-session snapshot and `model_admitted` event lack the field reads `DraftMaxRows: 0` in each after opening; a stored `DraftMaxRows: 12` survives; the database reports version 102.
2. `tests/config-normalization.test.ts`: a fresh config has `DraftMaxRows` 0 and a persisted 12 is kept; a preset where it is missing, `-1`, `2.5` or `"x"` throws naming `DraftMaxRows`.
3. `tests/model-preset-adapters.test.ts`: the preset schema rejects `DraftMaxRows: -1`; `PRESET_FIELD_EXPECTATIONS` has `DraftMaxRows: MANAGED_ONLY` and the completeness test passes.
4. `tests/config-update-endpoint.e2e.test.ts`: `PUT /config` round-trips `DraftMaxRows` 0 -> 12.

Run one file through the project runner, which sets up what the database tests need: `node .\src\test-runner\run-tests.ts <file name without .test.ts>`. Plain `node --test` fails the database tests with `SQLITE_CANTOPEN`.

**Acceptance:** the four test files above pass; `npm run typecheck` and `npm run lint` exit 0; `tests/model-preset-adapters.test.ts`, `tests/managed-tabby.test.ts` and `tests/bench-route.e2e.test.ts` still pass (the launch environment is unchanged).

---

### Task 19b: `DraftMaxRows` reaches the engine and the benchmark overrides

**Goal:** The managed engine is launched with `TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS`, a change of the field relaunches it, and a benchmark variant may override it.

**Files:**
- Modify: `src/inference-presets/exl3-preset-adapter.ts:52` (`Exl3BaseLaunchEnvironmentSchema`) and `:185` (`buildLaunchEnvironment`), `packages/contracts/src/bench.ts:14-18`, `README.md` (the override list near line 215, if it names the fields)
- Test: `tests/model-preset-adapters.test.ts`, `tests/managed-tabby.test.ts`, `tests/bench-route.e2e.test.ts`

**Decisions:**
- The engine applies the ceiling to MTP drafts and to hybrid drafts, and hybrid drafting works with speculation off. So the variable is always emitted, like `TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS`: `TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS: NonNegativeIntegerEnv` (required), value `String(preset.DraftMaxRows)`, placed after the hybrid line.
- `BenchPresetOverridesSchema` picks `DraftMaxRows: true` (after `HybridDraftTokens`).
- No change to the residency key code: the launch environment is already part of it.

**Failing test:**
1. `tests/model-preset-adapters.test.ts`: the full launch environment of the managed EXL3 test preset contains `TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS: '0'`; with `DraftMaxRows: 12` it is `'12'`, with speculation on and off.
2. `tests/managed-tabby.test.ts`: the complete-environment test expects the new variable; managed Tabby relaunches when `DraftMaxRows` changes (model it on the `SparseDraftHead` relaunch test at `:322`).
3. `tests/bench-route.e2e.test.ts`, `every whitelisted override changes the residency identity`: a row `[{}, { DraftMaxRows: s.DraftMaxRows + 1 }]`.

**Acceptance:** the three test files pass; `npm run typecheck` and `npm run lint` exit 0.

---

### Task 19c: Dashboard control for `DraftMaxRows`

**Goal:** The model preset editor shows and edits `DraftMaxRows`.

**Files:**
- Modify: `dashboard/src/settings-sections.ts:29` and `:163`, `dashboard/src/settings-draft-editor.ts:50-71` (`ModelIntegerField`), `dashboard/src/tabs/settings/ModelPresetsSection.tsx:438`, `tests/settings-sections.test.ts`
- Create: `dashboard/tests/draft-max-rows-preset-control.test.tsx`

**Decisions:**
- `export const DRAFT_MAX_ROWS_LABEL = 'Draft max rows';` Help text: `Ceiling on the decoding rows of a speculative round, requests in the batch times (1 + draft tokens) (TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS). The draft window shrinks as more requests run at once; a lone request keeps the full draft. 0 means no ceiling.`
- A `PresetIntegerControl` right after the hybrid draft one, outside the `SpeculativeEnabled` conditional, because the ceiling also trims hybrid drafts.

**Failing test:** `dashboard/tests/draft-max-rows-preset-control.test.tsx`, modelled on `dashboard/tests/hybrid-draft-preset-control.test.tsx`: the input shows the preset value with speculation off; editing it writes `['DraftMaxRows', 12]`; it is inert for an external inference server. `tests/settings-sections.test.ts`: the tooltip labels include `DRAFT_MAX_ROWS_LABEL`.

**Acceptance:** `npm run test:dashboard` passes; `node .\src\test-runner\run-tests.ts settings-sections` passes; `npm run typecheck` and `npm run lint` exit 0.

---

## Handoff contents

Files changed; commands executed; test results; which override keys survived the residency test; the header mechanism Inspect needed; the catalogue status of each standard task; the plan output for `kv_quant`; anything blocked and why.
