"""Shared test setup: a two-entry experiment, its frozen samples, a fake bench, records and identities."""

from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path

from pydantic import JsonValue

from local_evals.config import (
    Endpoint,
    GenerationProfile,
    Limits,
    Suite,
    SuiteTask,
    TaskCatalog,
    TaskSpec,
    Variant,
    load_yaml,
)
from local_evals.environment import VariantEnvironment
from local_evals.evaluators.base import LiveModel, SampleInfo, TaskRunRequest, content_hash
from local_evals.manifest import ResolvedManifest
from local_evals.paths import PROJECT_ROOT, REPO_ROOT
from local_evals.records import RunIssue, SampleRecord, SampleStatus
from local_evals.runner import LiveTarget, MockTarget, run_manifest
from local_evals.runstore import RunStatus, RunStore, VariantState
from local_evals.samples import FrozenSample, SampleManifest
from local_evals.siftkit import BenchClient, Identity
from tests.fake_bench import FakeBench
from tests.scripted_evaluator import ScriptedEvaluator

CONFIGS = PROJECT_ROOT / "configs"
NOW = datetime(2026, 11, 26, 12, 0, 0, tzinfo=UTC)
ENDPOINT = Endpoint(base_url="http://127.0.0.1:4765/bench/v1", api_key_env=None)
GENERATION = load_yaml(CONFIGS / "generation" / "fixed-v1.yaml", GenerationProfile)
LIMITS = Limits(max_wall_minutes=60, max_retries=1, request_timeout_seconds=60, allow_cloud=False)
CAND: dict[str, JsonValue] = {"NumCtx": 32768}
IDS = {"t1": ["a", "b", "c", "d"], "t2": ["a", "b", "c", "d"]}
VARIANTS = [Variant(id="ref", preset="preset-a"), Variant(id="cand", preset="preset-a", overrides=CAND)]
COMPLETED = VariantState(status="completed", detail=None)


def spec(task_id: str, *, sandbox: bool = False, primary_metric: str | None = None) -> TaskSpec:
    return TaskSpec(
        id=task_id,
        evaluator="inspect",
        factory=f"tests.scripted_tasks:{task_id}",
        sandbox=sandbox,
        judge=False,
        tools=False,
        extras=[],
        dataset=None,
        gated=False,
        license=None,
        primary_metric=primary_metric,
        report_metrics=[],
        stratify_by=None,
        verified_with="scripted",
    )


CATALOG = TaskCatalog(tasks=[spec("t1"), spec("t2")])


def infos(task: str, ids: list[str]) -> list[SampleInfo]:
    return [SampleInfo(sample_id, content_hash(f"{task}:{sample_id}", [], []), None) for sample_id in ids]


def frozen(task: str, ids: list[str]) -> SampleManifest:
    samples = [FrozenSample(id=info.sample_id, content_hash=info.content_hash) for info in infos(task, ids)]
    return SampleManifest(
        task=task,
        task_args={},
        evaluator="scripted",
        verified_with="scripted",
        seed=1,
        stratify_by=None,
        population=len(ids),
        samples=samples,
    )


def experiment(
    *,
    variants: list[Variant] = VARIANTS,
    repeats: int = 1,
    ids: dict[str, list[str]] = IDS,
    limits: Limits = LIMITS,
) -> ResolvedManifest:
    """Reference `ref` and candidate `cand` over two entries, each with a frozen manifest."""
    return ResolvedManifest(
        kind="experiment",
        name="exp-1",
        endpoint_name="siftkit-local",
        endpoint=ENDPOINT,
        generation=GENERATION,
        suite=Suite(
            name="pair",
            tasks=[SuiteTask(task=key, sample_manifest=f"{key}.json", max_tokens=64) for key in ids],
        ),
        limits=limits,
        reference="ref",
        variants=variants,
        repeats=repeats,
        changed_field="NumCtx",
        provenance={"preset-a": None},
        sample_manifests={key: frozen(key, task_ids) for key, task_ids in ids.items()},
    )


def suite_run(entry: SuiteTask) -> ResolvedManifest:
    """A suite run: one variant whose id and preset are `preset-a`, one entry, one repeat."""
    return ResolvedManifest(
        kind="suite",
        name="single",
        endpoint_name="siftkit-local",
        endpoint=ENDPOINT,
        generation=GENERATION,
        suite=Suite(name="single", tasks=[entry]),
        limits=LIMITS,
        reference="preset-a",
        variants=[Variant(id="preset-a", preset="preset-a")],
        repeats=1,
        changed_field=None,
        provenance={"preset-a": None},
        sample_manifests={},
    )


def scripted(ids: dict[str, list[str]] = IDS) -> ScriptedEvaluator:
    return ScriptedEvaluator(population={task: infos(task, task_ids) for task, task_ids in ids.items()})


def live(fake: FakeBench) -> LiveTarget:
    return LiveTarget(client=BenchClient(ENDPOINT, None, transport=fake.transport()), api_key=None)


def run(
    manifest: ResolvedManifest,
    evaluator: ScriptedEvaluator,
    target: LiveTarget | MockTarget,
    runs_root: Path,
    catalog: TaskCatalog = CATALOG,
) -> RunStore:
    return run_manifest(manifest, catalog, {"inspect": evaluator}, target, runs_root, REPO_ROOT, NOW)


def records(store: RunStore) -> list[SampleRecord]:
    return store.samples()


def issues(store: RunStore) -> list[RunIssue]:
    return store.issues()


def overrides_of(request: TaskRunRequest) -> Mapping[str, JsonValue]:
    assert isinstance(request.model, LiveModel)
    return request.model.overrides


def status(store: RunStore) -> RunStatus:
    return store.state().status


def sample_record(
    sample_id: str,
    status: SampleStatus,
    *,
    task: str = "t1",
    key: str | None = None,
    variant: str = "ref",
    repeat: int = 1,
    score: float | None = None,
    metrics: dict[str, float] | None = None,
    evaluator: str = "inspect",
    scorer: str = "s",
    score_metric: str | None = None,
    content: str | None = None,
    seconds: float = 1.0,
    generation_end: int = 1,
) -> SampleRecord:
    """One record; score defaults to 1.0 when correct else 0.0, metrics to {scorer: score}."""
    value = score if score is not None else (1.0 if status == "correct" else 0.0)
    return SampleRecord(
        run_id="run-1",
        experiment_id=None,
        variant_id=variant,
        evaluator=evaluator,
        task=task,
        task_key=key if key is not None else task,
        task_version="1",
        sample_id=sample_id,
        dataset_revision=None,
        repeat=repeat,
        seed=42,
        raw_log="raw.eval",
        scorer=scorer,
        score_metric=score_metric if score_metric is not None else scorer,
        score=value,
        status=status,
        prompt_tokens=10,
        output_tokens=5,
        reasoning_tokens=None,
        total_seconds=seconds,
        working_seconds=1.0,
        finish_reason="stop",
        model_calls=1,
        tool_calls=0,
        retries=None,
        error=None,
        metrics=metrics if metrics is not None else {scorer: value},
        content_hash=content_hash(content if content is not None else f"{task}:{sample_id}", [], []),
        residency_hash="abc",
        generation_start=1,
        generation_end=generation_end,
    )


# Context verified, KV cache mode unverified (configured q8_0), drafting off and unverified.
IDENTITY = Identity.model_validate(
    {
        "requested": {
            "presetId": "preset-a",
            "overrides": {},
            "settings": {"KvCacheQuantization": "q8_0", "NumCtx": 32000},
        },
        "resident": {
            "matches": True,
            "card": {
                "id": "served-model",
                "max_seq_len": 32000,
                "cache_size": 32000,
                "chunk_size": 2048,
                "cache_mode": None,
            },
        },
        "drafting": {"configured": False, "verified": None},
        "engine": {
            "managed": True,
            "pythonPath": "C:\\engine\\python.exe",
            "workingDirectory": "C:\\engine\\tabby",
            "entrypoint": "main.py",
            "environment": {},
        },
        "residency": {"keyHash": "abc", "generation": 9},
    }
)


def variant_environment(
    identity: Identity | None, unavailable: dict[str, str] | None = None
) -> VariantEnvironment:
    return VariantEnvironment(
        identity=identity,
        tabbyapi=None,
        exllamav3_version=None,
        model_files=None,
        unavailable=unavailable or {},
    )
