# local-evals

Measures what a locally served model can do, and what changes when its weights, KV-cache precision,
context or drafting change. It talks only to SiftKit's benchmark route, so the model it measures is
exactly the one SiftKit loaded and verified.

Design: `docs/superpowers/specs/2026-11-26-local-evals-design.md`.

## Setup (Windows)

```powershell
cd local-evals
py -3.14 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r requirements.lock
python -m pip install -e ".[dev]" --no-deps
```

On Linux use `python3 -m venv .venv` and `source .venv/bin/activate`; the remaining commands are the same.
A suite with a dataset-backed task needs `--allow-dataset-download` on every run, not only the first:
tasks pin a dataset revision, and the evaluator contacts Hugging Face to resolve it even when the data
is cached. Without the flag such a suite is refused before anything is loaded (exit code 2). No model
weights are ever downloaded.

Never install into the EXL3 runtime interpreter that SiftKit launches TabbyAPI with.

## Use

Start SiftKit in stable mode from the repository root (`npm run start:status:stable`), then:

```powershell
local-evals list-models
local-evals list-tasks
local-evals doctor --model exl3-3-8-27b-5bpw
local-evals run --suite smoke --model exl3-3-8-27b-5bpw --dry-run
local-evals run --suite smoke --model exl3-3-8-27b-5bpw --allow-dataset-download
local-evals report --run-id <run-id> --format markdown
```

Commands:

```text
local-evals freeze   --suite <name> --seed N [--task <key>] [--count N] [--force] [--allow-dataset-download]
local-evals plan     --experiment <file> [--resolve] [--calibrate-from <run-id>]
local-evals run      (--suite <name> --model <preset> | --experiment <file>) [--dry-run] [--mock]
                     [--allow-dataset-download]          # a suite run also takes --endpoint, --generation
local-evals resume   --run-id <id> [--experiment <file>] [--mock] [--allow-dataset-download]
local-evals compare  --reference <run[:variant]> --candidate <run[:variant]> [--metric <name>]
local-evals compare  --run-id <id> [--metric <name>]     # the run's reference against each other variant
local-evals report   --run-id <id> [--format markdown|csv]
```

`--json` goes before the command and makes the output machine-readable. Exit codes: 0 success,
1 a doctor check failed, 2 configuration, endpoint, run, run-store or compare error.

Every run reads `configs/tasks.yaml`: each entry names the `module:function` factory the adapter
imports to build the task, and the primary metric the report shows. No task runs that is not listed.

`run --mock` uses a mock model. It proves the pipeline and nothing else; its report says so.

`doctor --check-overflow` also sends one prompt about 10% larger than the preset's context and requires
the engine to reject it. A 4xx answer passes; a 5xx answer or an accepted prompt fails.

## Comparing variants

An experiment runs two or more variants over one suite in a single run, then compares each variant
with the reference on the same frozen samples. The flow is freeze, plan, run, compare:

```powershell
local-evals freeze --suite <suite> --seed <seed> [--count N]   # once per suite; quick and standard ship frozen
local-evals plan --experiment configs/experiments/kv_quant.yaml
local-evals plan --experiment configs/experiments/kv_quant.yaml --resolve
local-evals run --experiment configs/experiments/kv_quant.yaml --allow-dataset-download
local-evals compare --run-id <run-id>
```

`run` and `resume` need `--allow-dataset-download` here because `quick` and `standard` hold
dataset-backed tasks (see "Setup"); `plan` and `compare` do not.

- `freeze` writes one sample manifest per suite entry under `manifests/`: the chosen sample ids and their
  content hashes, selected with the seed (stratified when the catalogue names a key). `--count` is the
  number of samples per entry; without it every sample is frozen. An existing manifest is only
  overwritten with `--force`. A dataset-backed entry needs `--allow-dataset-download`.
- `plan` loads no model. Without `--resolve` it compares the variants as the experiment file declares
  them; with `--resolve` it asks the endpoint for each variant's resolved settings. It prints each
  variant's differences from the reference, the tasks, the request count, the model swaps and a time
  range with its basis: `configs/estimates.yaml`, or the per-sample times of an earlier run with
  `--calibrate-from <run-id>`. `run --experiment <file> --dry-run` prints the same plan.
- `run --experiment` runs the reference first, then the other variants in file order, each completely
  before the next. It prints the plan's warnings before it starts.
- `compare --run-id <id>` compares the run's reference with each other variant. `compare --reference
  <run>:<variant> --candidate <run>:<variant>` compares variants of two runs; a run with one variant can
  be named without `:<variant>`. `--metric <name>` compares that metric instead of each task's primary
  one. The run's `report.md` holds the same comparisons.

### Experiment files

The shipped experiments are in `configs/experiments/`. `weight_quant.example.yaml` needs a model path
on this machine: copy it to `configs/experiments/local/weight_quant.yaml` (gitignored) and fill in the
two marked values. An experiment file holds:

- `name`, `endpoint` (from `configs/models.yaml`), `generation` (a profile in `configs/generation/`) and
  `suite`. Every entry of the suite must name a frozen sample manifest.
- `reference`: the variant id the others are compared with. It must be `swap: auto`.
- `variants`: at least two, each with an `id`, a `preset` (a SiftKit model preset id), and optionally
  `overrides` (preset fields the bench route applies for this variant only), `tool_mode` (`native`, the
  default, or `emulated`), `swap` (`auto`, the default, or `manual`) and a `note`.
- `repeats`: passes over every sample per variant, 1 to 10. Repeat r uses seed + r - 1 when the
  generation profile sets a seed.
- `changed_field`: the one preset field the experiment means to vary, or `null` for a deployment
  comparison between different presets.

### What `plan` warns about

- A variant that is identical to the reference.
- A variant that differs from the reference in more than one field, or in fields other than
  `changed_field`.
- A variant on a different preset: offline only the preset name is known to differ; `--resolve` gives
  the full difference.
- A variant the endpoint cannot load (with `--resolve`).
- A `swap: manual` variant: the run pauses before it.
- Variants that differ in `tool_mode` when the suite has a task that needs tools.
- A task with no frozen manifest and no limit: its request count and time are unknown.
- A variant with more than one slot whose slots times the suite's largest `max_tokens` exceed its
  `NumCtx` (resolved, else its override): its concurrent samples may wait for cache.

Preset fields the bench route never applies (sampling, reasoning, timeouts and idle settings;
`REQUEST_LEVEL_FIELDS` in `planning.py`) are not counted as differences.

### Concurrent samples

A variant sends as many samples at once as its preset's `ParallelSlots`, read from the identity SiftKit
vouches for before the variant runs; a preset without it sends one at a time. Set it per variant as an
override. `plan` divides each variant's per-sample time, assumed or calibrated, by its slots and prints
the slots of a variant that has more than one; `--resolve` takes them from the resolved settings.

The engine's cache (`NumCtx`) is one pool shared by the samples in flight, taken as each one grows
rather than reserved up front. When every slot runs a sample that uses its whole `max_tokens`, they can
need more than the cache holds; samples then wait for cache and the run takes longer than planned.
More slots also need more VRAM at load: in `kv_quant.yaml` f16 gets an 81920-token cache with four
slots and q8 a 122880-token cache with six, which is what fits beside each cache.

### Frozen samples

A comparison pairs the two sides sample by sample, so both must have run the same sample ids with the
same content. The resolved manifest embeds the frozen sample manifests, and every unit's samples are
checked against their frozen content hashes; a unit whose samples differ is not written and is listed
in `errors.jsonl`. Re-freezing a suite (`freeze --force`) changes its manifests, so runs made before it
differ in protocol from runs made after it: they cannot be compared, and the earlier runs can no longer
be resumed.

### Reading a comparison

One row per suite entry:

| Column | Meaning |
|---|---|
| Task | The suite entry's key. |
| Metric | The compared metric: the task's primary one, or the one named with `--metric`. |
| n planned | (sample, repeat) pairs the entry plans: frozen samples times repeats; `a/b` when the sides differ. |
| n matched | Samples with a model outcome on both sides. |
| Reference, Candidate | Mean score over each side's completed pairs; a percentage for binary metrics. |
| Δ | Candidate minus reference over matched samples: percentage points for binary metrics, score units otherwise. |
| 95% CI | Paired bootstrap over matched samples with a fixed seed. It does not cover prompt sensitivity or dataset choice. |
| W/L/T | Matched samples on which the candidate scored higher, lower, or the same. |
| p | Exact McNemar test on matched samples, binary metrics only. With repeats, each sample's repeats are averaged and p is an exact sign test. |

p-values are not adjusted for multiple comparisons. Operational outcomes (`input_too_long`, `timeout`,
`infra_error`) are listed per side and task under the table and are never counted as wrong answers: such
a sample is left out of that side's mean and out of the matched samples. A row is marked infeasible,
with no Δ or tests, when the candidate variant could not be loaded or when no sample of the entry fit
the context.

`compare` refuses two sides that are not comparable and lists every reason: a different generation
profile, suite, repeat count or sample manifests; for a task present on both sides, a different task,
evaluator, task version, scorer or score metric, or a sample whose content hash differs; or a variant
compared with itself. Differences in preset, overrides and backend build are what a comparison measures.

### Resuming a run

A run is made of units, one per (variant, task, repeat). A unit is written whole when it finishes.
`resume --run-id <id>` continues the run in place and runs only the units that are not on disk; a
finished unit is never redone. An interrupted unit runs again from its start, and the logs of the earlier
attempt are kept beside it as `r<n>.interrupted-<k>`. Variants that completed or could not be loaded are
skipped. A run stopped by the wall-clock cap (`configs/limits.yaml`) ends as `aborted_wall_cap`, and
`resume` gives it a new cap.

An experiment run needs `--experiment <file>` again, the file it ran; a mocked run needs `--mock`.
`resume` refuses (exit code 2):

- when today's resolved manifest differs from the stored one; the error names the first field that
  differs;
- when a variant that already started comes back with a different residency than the one it recorded,
  because its remaining samples would run on a different model;
- for a manual swap, when the backend is unchanged since the reference ran.

### Comparing two backend builds

The bench route switches presets and overrides, not the backend itself. To compare two builds of
TabbyAPI or ExLlamaV3:

1. Write an experiment whose candidate has `swap: manual`, usually on the reference's preset, with
   `changed_field: null`.
2. `local-evals run --experiment <file>` runs the reference, then pauses with status
   `paused_manual_swap`.
3. Stop SiftKit, change the backend, start SiftKit again.
4. `local-evals resume --run-id <run-id> --experiment <file>` (with `--allow-dataset-download` for a
   suite with dataset-backed tasks). It refuses when the backend build (the
   engine identity, the TabbyAPI commit and the ExLlamaV3 version) is the one the reference ran on;
   otherwise the candidate runs.
5. `local-evals compare --run-id <run-id>`.

### Tool tasks

`inspect_evals/bfcl` and `local_evals/mock_tools` need tool calls. This engine returns none natively (see
"Verified capabilities"), so on it these tasks need `tool_mode: emulated`: the tools are described in
the prompt and the call is parsed from the reply. A `native` variant runs them as is and they fail.
Every variant of every shipped experiment is `emulated`.

## What a run writes

`runs/<run-id>/`:

| Path | Contents |
|---|---|
| `manifest.resolved.json` | The resolved manifest: endpoint, generation profile, suite, limits, variants, repeats and the embedded frozen sample manifests. |
| `state.json` | The run's status (`running`, `completed`, `aborted_wall_cap`, `paused_manual_swap`), the manifest digest, start and finish times. |
| `environment.json` | The host: OS, CPU, GPU, Python, package versions, the SiftKit commit, scrubbed variable names, whether it was mocked. |
| `variants/<id>/environment.json` | What served the variant: the identity SiftKit vouched for, the TabbyAPI commit, the ExLlamaV3 version, the model's files. |
| `variants/<id>/state.json` | The variant's status (`awaiting_manual_swap`, `ready`, `infeasible`, `completed`) and its reason. |
| `units/<variant>/<key>.r<n>.jsonl` | The sample records of one unit, written whole; a `/` in the task key becomes `__`. |
| `samples.jsonl` | Every unit's records, rebuilt from `units/` after each unit. |
| `errors.jsonl` | Work that produced no samples and why (`skipped`, `unavailable`, `infra_error`); only appended to. |
| `raw/<variant>/<evaluator>/<key>/r<n>/` | The evaluator's own logs, never rewritten; an earlier attempt's logs are in `r<n>.interrupted-<k>`. |
| `summary.json`, `report.md`, `report.csv` | Written from the files above after `run` and `resume`; `report.md` includes the comparisons. |

A sample's status is one of `correct`, `incorrect`, `invalid_format`, `truncated` (model outcomes) or
`input_too_long`, `timeout`, `infra_error` (operational outcomes). Operational outcomes are never
counted as wrong answers.

A task that produced no samples at all (skipped by the wall-clock cap, unavailable, or failed) is
written to `errors.jsonl` and listed in the report under "Tasks that did not produce samples".

A value in either `environment.json` that could not be read is null and its reason is listed under
`unavailable`; the report repeats those reasons.

## How a model is identified

`model` is a SiftKit model preset id. Before a run, the harness loads the preset through the benchmark
route and asks SiftKit what is resident. A run is refused when the resident model does not match. The
report prints context, KV-cache mode and drafting as verified or unverified; an unverified value is
never presented as measured. `configs/models.yaml` holds provenance SiftKit cannot know; leave unknown
values `null`.

Benchmark requests load a preset without changing your saved active preset. The next ordinary SiftKit
request switches back, which reloads the model; avoid using SiftKit for other work during a run.

## Safety

- Only loopback endpoints are accepted. Cloud API keys are removed from the process environment before
  an evaluator runs.
- Tasks that execute model output need a Docker sandbox and are reported unavailable without one.
- Reports contain no prompts or responses; those stay in `raw/`.

## Standard tasks

Checked against `inspect-evals==0.30.0` on 2026-11-26. Every manifest uses seed 20261126; `quick` is a
regression screen, `standard` the comparison suite. Licences come from the downloaded dataset card or data.

| Task | Suites | Dataset | Licence | Frozen (quick / standard) | Primary metric |
|---|---|---|---|---|---|
| `inspect_evals/gpqa_diamond` | quick, standard | `openaipublic.blob.core.windows.net/simple-evals/gpqa_diamond.csv` | not stated | 40 / 198 (all) | `choice` |
| `inspect_evals/mmlu_pro` | quick, standard (`shuffle: false`, zero-shot) | `TIGER-Lab/MMLU-Pro` | MIT | 40 / 200 | `choice` |
| `inspect_evals/bbh` | quick, standard: `bbh-date_understanding`, `bbh-logical_deduction_three_objects`, `bbh-tracking_shuffled_objects_three_objects`, `bbh-word_sorting` (`zero_shot`) | `Joschka/big_bench_hard` | MIT | 10 / 50 per subset | `bbh_scorer` |
| `inspect_evals/bfcl` | quick, standard: the 13 single-turn AST and relevance categories (no `exec_*`, `sql`, `rest`, multi-turn, memory or web search) | `github.com/ShishirPatil/gorilla` at `dac44e7a` | Apache-2.0 | 40 / 200 | `bfcl_scorer` |
| `local_evals/mock_tools` | quick, standard | `fixtures/tools/v1.jsonl` | repository | 12 / 12 (all) | `mock_tools_scorer.correct` |
| `local_evals/structured_output` | quick, standard | `fixtures/structured/v1.jsonl` | repository | 6 / 6 (all) | `structured_scorer` |
| `inspect_evals/math` | none: `judge` (`expression_equivalance` always asks a grader model; no task argument turns it off) | `SevenAIGmbH/MATH-lighteval` | MIT | not frozen | `expression_equivalance` |
| `inspect_evals/ifeval` | none: not runnable in this release (its extra needs `instruction_following_eval` from a git URL, which `pip install "inspect-evals[ifeval]==0.30.0"` cannot resolve); not catalogued | `google/IFEval` (not downloaded) | not checked | not frozen | not set |

No candidate dataset is gated.

One pass per sample: the harness forces one evaluator epoch per unit, so a task that upstream scores
over several epochs (GPQA Diamond: 4) is scored once per repeat here. Use `repeats` in an experiment for
more passes.

Downloaded for this catalogue (2026-11-26; sizes approximate):

- `files.pythonhosted.org`: the `math` and `bfcl` extras, `sympy==1.14.0` (6.3 MB), `mpmath==1.3.0`
  (0.5 MB), `antlr4-python3-runtime==4.11.1` (under 0.2 MB); the failed `ifeval` attempt installed nothing.
- `huggingface.co`, without a token: `TIGER-Lab/MMLU-Pro` (about 8 MB), four `Joschka/big_bench_hard`
  subsets and its few-shot prompts (under 1 MB), `SevenAIGmbH/MATH-lighteval` (about 4 MB).
- `openaipublic.blob.core.windows.net`: `gpqa_diamond.csv` (1.3 MB).
- `github.com`: a sparse clone of the BFCL data in `ShishirPatil/gorilla` (about 12 MB on disk).

## Development

```powershell
python -m pytest
python -m ruff check .
python -m ruff format --check .
python -m pyright
```

Tests never contact a real server: they use an in-process fake of the benchmark route, a local capture
server, and Inspect's mock model. Only `evaluators/inspect_eval.py` and `tasks/inspect_bindings.py`
import `inspect_ai`; everything else depends on the `Evaluator` protocol in `evaluators/base.py`.

## Verified capabilities

Filled in from the gate checks and `doctor` on this machine. A row that was not checked says so.

| Item | Result | Date |
|---|---|---|
| Dependencies install on Python 3.14 | ok: Python 3.14.7, `inspect-ai==0.3.292`, `inspect-evals==0.30.0` | 2026-11-26 |
| Inspect API names match the adapter | ok | 2026-11-26 |
| Pyright strict on the Inspect-facing modules | strict; `reportUnknownVariableType` is off in `evaluators/inspect_eval.py` only, because `inspect_ai.eval` has a partially unknown type | 2026-11-26 |
| Mock model consumes outputs in sample order | ok | 2026-11-26 |
| Generation profile reaches the wire (`extra_body`) | ok: `top_k`, `min_p` and `chat_template_kwargs` arrive in the request body | 2026-11-26 |
| Variant overrides reach the wire (`extra_headers`) | ok: `x-siftkit-bench-overrides` arrives on `chat/completions`; no overrides, no header | 2026-11-26 |
| Bench route reachable, identity matches | ok: `Qwen3.8-27B-exl3-SCP_5.00bpw`, context 165000, chunk 1024 | 2026-11-26 |
| Backend prefill and decode timing in `usage` | ok | 2026-11-26 |
| Reasoning returned separately | ok: `reasoning_content` is separate from `content` | 2026-11-26 |
| Seed honoured | unsupported: two identical seeded requests returned different text; use repeats for variance | 2026-11-26 |
| Native tool calls | unsupported: the model writes the call as `<tool_call>` text in `content`; the engine returns `tool_calls: null` | 2026-11-26 |
| KV cache mode reported by the model card | ok: applied mode `8,8` | 2026-11-26 |
| Drafting confirmed at load | ok | 2026-11-26 |
| Context overflow rejected by the engine | ok: HTTP 400 for a 181,398-token prompt against a 165,000-token context | 2026-11-26 |
| Docker sandbox | unsupported: Docker is not installed | 2026-11-26 |
| Dataset-backed suite without `--allow-dataset-download` | refused before any load, exit code 2 | 2026-11-26 |
| Per-task catalogue verification | ok: each candidate task checked against `inspect-evals==0.30.0`; `ifeval` is not runnable in that release; status per task in "Standard tasks" | 2026-11-26 |
| Gated datasets | none among the candidates; no Hugging Face token is sent | 2026-11-26 |
| Emulated tool calls | ok: in run `20261127T202623Z-2ab511` 39 of 40 `bfcl` samples and 12 of 12 `mock_tools` samples completed per variant; one `bfcl` sample is rejected by the engine (two system messages) | 2026-11-27 |
| Concurrent bench requests | ok: with `ParallelSlots: 4` four requests decode at 243 tok/s in aggregate against 79 tok/s for one (165k q8 cache, thinking off); a probe, not a benchmark | 2026-11-27 |
| Slots against VRAM (24 GB card) | `ParallelSlots: 8` at a 165k q8 cache is refused at load; f16 at 81920 tokens with 4 slots loads and uses about 23.3 GB; q8 at 122880 tokens with 6 slots loads at 22.3 GB and peaks at 23.1 GB | 2026-11-27 |
| Real smoke run | ok: run `20261126T200923Z-b4d08b`, 11 of 11 samples completed (a pipeline check, not a quality measurement). The run directory format changed since: `compare` and `resume` refuse that directory because its manifest no longer validates; `report` still prints the `report.md` it holds | 2026-11-26 |

Preset checked: `exl3-3-8-27b-5bpw`. Re-run `local-evals --json doctor --model <preset> --check-overflow`
after changing the engine, the preset or the pinned evaluator, and update this table.

Per-sample `reasoning_tokens` is null on this engine: its `usage` does not report reasoning tokens
separately, so they are included in `output_tokens`.

## First real comparison

Run `20261127T202623Z-2ab511` on 2026-11-27: `configs/experiments/kv_quant.yaml`, the dense 27B with a q8
KV cache (reference) against an f16 one, `quick` suite, 178 samples per variant, one repeat, thinking on at
`xhigh`. Both variants then had four concurrent samples and an 81920-token cache. It took 93 minutes and
every unit completed.

| Task | n matched | q8 | f16 | Δ (pp) | 95% CI | W/L/T | p |
|---|---|---|---|---|---|---|---|
| `inspect_evals/gpqa_diamond` | 40 | 82.5% | 82.5% | +0.0 | [-7.5, +7.5] | 1/1/38 | 1.0000 |
| `inspect_evals/mmlu_pro` | 40 | 85.0% | 82.5% | -2.5 | [-7.5, +0.0] | 0/1/39 | 1.0000 |
| `bbh-date_understanding` | 10 | 80.0% | 80.0% | +0.0 | [+0.0, +0.0] | 0/0/10 | 1.0000 |
| the other three `bbh` subsets | 10 each | 100.0% | 100.0% | +0.0 | [+0.0, +0.0] | 0/0/10 | 1.0000 |
| `inspect_evals/bfcl` | 39 | 64.1% | 61.5% | -2.6 | [-12.8, +5.1] | 1/2/36 | 1.0000 |
| `local_evals/mock_tools` | 12 | 91.7% | 91.7% | +0.0 | [-25.0, +25.0] | 1/1/10 | 1.0000 |
| `local_evals/structured_output` | 6 | 100.0% | 100.0% | +0.0 | [+0.0, +0.0] | 0/0/6 | 1.0000 |

No task shows a difference between the two cache precisions. With 40 samples a task the intervals are
wide, so this run rules out a large effect, not a small one; `standard` has five times the samples.

What the run showed about the harness and the engine:

- One BFCL sample per variant is an `infra_error`: the engine answers HTTP 400 when the sample's own
  system message and the emulated-tool instructions make two system messages.
- Five q8 and seven f16 samples used the whole 32768-token limit and are `truncated`. An earlier pass of
  the q8 variant at a 16384-token limit (run `20261127T194300Z-ac6e68`, a different protocol, so not
  comparable) truncated 10 of 40 GPQA Diamond and 4 of 40 MMLU-Pro samples.
- No sample timed out. One waited long enough for cache to take 1096 seconds.

### Does capacity change q8 scores?

Run `20261127T220338Z-c670f5` repeated the q8 variant on the same frozen samples with a 122880-token
cache and six concurrent samples, once with the preset's drafting and once with
`SpeculativeDraftMax: 6` under `DraftMaxRows: 30`.

| q8 pass | Correct of 178 | GPQA | MMLU-Pro | BFCL | Mock tools | Truncated | Timeout | Minutes |
|---|---|---|---|---|---|---|---|---|
| 81920 tokens, 4 slots (`kv-q8` above) | 147 | 33/40 | 34/40 | 25/39 | 11/12 | 5 | 0 | 47 |
| 122880 tokens, 6 slots | 147 | 34/40 | 33/40 | 26/39 | 10/12 | 5 | 0 | 40 |
| 122880 tokens, 6 slots, draft 6, 30 rows | 147 | 33/40 | 34/40 | 25/39 | 11/12 | 6 | 0 | 35 |

The `bbh` subsets and `structured_output` are identical in all three. Each pair of passes differs by at
most two samples a task, every p-value is 1.0, and the same BFCL sample is an `infra_error` each time,
so capacity is treated as not affecting scores. Minutes run from the end of the previous variant to the
variant's last unit and include the model load; they come from one pass each, and the harness does not
measure speed. In the third pass the engine ended one GPQA sample with its own `repetition` stop, which
the harness records as finish reason `unknown`.

Since then `kv_quant.yaml` gives q8 the 122880-token cache and six slots with the preset's drafting,
and f16 keeps 81920 tokens and four slots; `plan` lists the three fields that differ.

To repeat it, with SiftKit running in stable mode:

```powershell
local-evals doctor --model exl3-3-8-27b-5bpw
local-evals plan --experiment configs/experiments/kv_quant.yaml --resolve
local-evals run --experiment configs/experiments/kv_quant.yaml --allow-dataset-download
local-evals compare --run-id <run-id>
```

`plan` prints a time range; check it before starting the run. On the assumed estimates the range is
wide (every sample may use its whole token limit); `--calibrate-from <run-id>` narrows it.
