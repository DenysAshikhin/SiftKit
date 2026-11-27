import time
from dataclasses import dataclass
from pathlib import Path

import pytest

from local_evals.config import Variant
from local_evals.evaluators.base import RawLogRef, TaskRunRequest
from local_evals.jsonio import canonical_json
from local_evals.manifest import ResolvedManifest
from local_evals.runner import RunError, resume_run
from local_evals.runstore import RunStore
from local_evals.samples import FrozenSample
from local_evals.siftkit import OVERRIDES_HEADER
from tests.fake_bench import RESIDENCY, FakeBench
from tests.run_setup import (
    CAND,
    CATALOG,
    COMPLETED,
    GENERATION,
    IDS,
    VARIANTS,
    experiment,
    frozen,
    issues,
    live,
    overrides_of,
    records,
    run,
    scripted,
    status,
)
from tests.scripted_evaluator import ScriptedEvaluator


def resume(
    store: RunStore, evaluator: ScriptedEvaluator, fake: FakeBench, current: ResolvedManifest
) -> RunStore:
    return resume_run(store, CATALOG, {"inspect": evaluator}, live(fake), current=current)


def interrupted(runs_root: Path, fake: FakeBench, manifest: ResolvedManifest, on_call: int) -> RunStore:
    """A first attempt stopped by KeyboardInterrupt on the given evaluator call."""
    evaluator = scripted()
    evaluator.interrupt_on_call = on_call
    with pytest.raises(KeyboardInterrupt):
        run(manifest, evaluator, live(fake), runs_root)
    (directory,) = runs_root.iterdir()
    return RunStore.open(runs_root, directory.name)


def warm_headers(fake: FakeBench, since: int) -> list[str | None]:
    return [
        request.headers.get(OVERRIDES_HEADER)
        for request in fake.requests[since:]
        if request.url.path.endswith("/chat/completions")
    ]


def test_an_interrupted_run_resumes_only_its_missing_units(tmp_path: Path) -> None:
    fake = FakeBench()
    manifest = experiment()
    store = interrupted(tmp_path, fake, manifest, on_call=3)
    assert status(store) == "running"
    assert len(list(store.directory.glob("units/*/*.jsonl"))) == 2
    done = [store.unit_path("ref", task, 1) for task in ("t1", "t2")]
    before = [(path.read_bytes(), path.stat().st_mtime_ns) for path in done]
    sent = len(fake.requests)
    evaluator = scripted()

    resumed = resume(store, evaluator, fake, manifest)

    assert resumed.directory == store.directory
    assert [(call.task, overrides_of(call)) for call in evaluator.calls] == [("t1", CAND), ("t2", CAND)]
    assert status(store) == "completed"
    rows = records(store)
    keys = {(row.variant_id, row.task, row.sample_id, row.repeat) for row in rows}
    assert len(rows) == 16 and len(keys) == 16
    assert [(path.read_bytes(), path.stat().st_mtime_ns) for path in done] == before
    assert warm_headers(fake, sent) == [canonical_json(CAND)]
    assert store.variant_state("ref") == COMPLETED and store.variant_state("cand") == COMPLETED


def test_a_changed_generation_profile_is_refused_and_names_the_field(tmp_path: Path) -> None:
    fake = FakeBench()
    manifest = experiment()
    store = interrupted(tmp_path, fake, manifest, on_call=3)
    state, sent = store.state(), len(fake.requests)
    evaluator = scripted()
    changed = manifest.model_copy(update={"generation": GENERATION.model_copy(update={"temperature": 0.5})})

    with pytest.raises(RunError, match="'generation'"):
        resume(store, evaluator, fake, changed)

    assert evaluator.calls == [] and len(fake.requests) == sent and store.state() == state


def test_re_frozen_samples_are_refused_and_name_the_sample_manifests(tmp_path: Path) -> None:
    fake = FakeBench()
    manifest = experiment()
    store = interrupted(tmp_path, fake, manifest, on_call=3)
    original = frozen("t1", IDS["t1"])
    refrozen = original.model_copy(
        update={"samples": [FrozenSample(id="a", content_hash="0" * 64), *original.samples[1:]]}
    )
    changed = manifest.model_copy(update={"sample_manifests": {**manifest.sample_manifests, "t1": refrozen}})

    with pytest.raises(RunError, match="'sample_manifests'"):
        resume(store, scripted(), fake, changed)


def test_a_completed_run_is_returned_unchanged(tmp_path: Path) -> None:
    fake = FakeBench()
    manifest = experiment()
    store = run(manifest, scripted(), live(fake), tmp_path)
    state, sent = store.state(), len(fake.requests)
    evaluator = scripted()

    assert resume(store, evaluator, fake, manifest) is store

    assert evaluator.calls == [] and len(fake.requests) == sent and store.state() == state


def test_a_capped_run_resumes_its_skipped_units_and_keeps_the_skipped_rows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = FakeBench()
    manifest = experiment()
    first = scripted()
    real = time.monotonic

    def jumping() -> float:
        """Past any deadline once the first unit has been evaluated."""
        return real() + (10.0**9 if first.calls else 0.0)

    monkeypatch.setattr(time, "monotonic", jumping)
    store = run(manifest, first, live(fake), tmp_path)
    monkeypatch.undo()
    assert status(store) == "aborted_wall_cap" and len(first.calls) == 1
    skipped = issues(store)
    assert [(issue.variant, issue.task, issue.category) for issue in skipped] == [
        ("ref", "t2", "skipped"),
        ("cand", None, "skipped"),
    ]
    evaluator = scripted()

    resume(store, evaluator, fake, manifest)

    assert [(call.task, overrides_of(call)) for call in evaluator.calls] == [
        ("t2", {}),
        ("t1", CAND),
        ("t2", CAND),
    ]
    assert status(store) == "completed" and len(records(store)) == 16
    assert issues(store) == skipped


def test_a_manual_swap_resumes_only_once_the_backend_changed(tmp_path: Path) -> None:
    fake = FakeBench()
    manual = Variant(id="cand", preset="preset-a", overrides=CAND, swap="manual")
    manifest = experiment(variants=[VARIANTS[0], manual])
    store = run(manifest, scripted(), live(fake), tmp_path)
    assert status(store) == "paused_manual_swap"
    paused = store.state()
    assert paused.finished_at_utc is not None
    evaluator = scripted()

    with pytest.raises(RunError, match="unchanged"):
        resume(store, evaluator, fake, manifest)
    assert evaluator.calls == [] and store.state() == paused
    waiting = store.variant_state("cand")
    assert waiting is not None and waiting.status == "awaiting_manual_swap"

    fake.engine_environment = {"CUDA_VISIBLE_DEVICES": "1"}
    resume(store, evaluator, fake, manifest)

    assert [(call.task, overrides_of(call)) for call in evaluator.calls] == [("t1", CAND), ("t2", CAND)]
    environment = store.variant_environment("cand")
    identity = environment.identity if environment is not None else None
    assert identity is not None and identity.engine.environment == {"CUDA_VISIBLE_DEVICES": "1"}
    assert store.variant_state("cand") == COMPLETED and status(store) == "completed"


def test_a_variant_with_units_that_comes_back_with_another_residency_is_refused(tmp_path: Path) -> None:
    fake = FakeBench()
    manifest = experiment()
    store = interrupted(tmp_path, fake, manifest, on_call=2)
    assert store.has_unit("ref", "t1", 1)
    before = store.state()
    fake.residency_key = "fedcba9876543210"
    evaluator = scripted()

    with pytest.raises(RunError, match="residency"):
        resume(store, evaluator, fake, manifest)

    assert evaluator.calls == [] and store.state() == before
    environment = store.variant_environment("ref")
    identity = environment.identity if environment is not None else None
    assert identity is not None and identity.residency.keyHash == RESIDENCY


@dataclass
class PartialLogEvaluator(ScriptedEvaluator):
    """Leaves a partial log in the unit's raw directory before it is interrupted."""

    def run(self, request: TaskRunRequest) -> RawLogRef:
        if len(self.calls) + 1 == self.interrupt_on_call:
            request.log_dir.mkdir(parents=True, exist_ok=True)
            (request.log_dir / "partial.log").write_text("interrupted", encoding="utf-8")
        return super().run(request)


def test_logs_of_an_interrupted_unit_are_kept_under_numbered_names(tmp_path: Path) -> None:
    fake = FakeBench()
    manifest = experiment()
    population = scripted().population
    first = PartialLogEvaluator(population=population, interrupt_on_call=1)
    with pytest.raises(KeyboardInterrupt):
        run(manifest, first, live(fake), tmp_path)
    (directory,) = tmp_path.iterdir()
    store = RunStore.open(tmp_path, directory.name)
    raw = store.raw_dir("ref", "scripted", "t1", 1)
    assert (raw / "partial.log").is_file()

    with pytest.raises(KeyboardInterrupt):
        resume(store, PartialLogEvaluator(population=population, interrupt_on_call=1), fake, manifest)
    assert (raw.parent / "r1.interrupted-1" / "partial.log").is_file()
    resume(store, scripted(), fake, manifest)

    assert (raw.parent / "r1.interrupted-2" / "partial.log").is_file()
    assert sorted(path.name for path in raw.iterdir()) == ["results.json"]
    assert sorted(path.name for path in raw.parent.iterdir()) == [
        "r1",
        "r1.interrupted-1",
        "r1.interrupted-2",
    ]
    assert status(store) == "completed" and len(records(store)) == 16


def test_an_infeasible_variant_gets_no_request_on_resume(tmp_path: Path) -> None:
    fake = FakeBench(unloadable=frozenset({"NumCtx"}))
    third = Variant(id="third", preset="preset-a", overrides={"KvCacheQuantization": "q4_0"})
    manifest = experiment(variants=[*VARIANTS, third])
    store = interrupted(tmp_path, fake, manifest, on_call=3)
    infeasible = store.variant_state("cand")
    assert infeasible is not None and infeasible.status == "infeasible"
    sent, identities = len(fake.requests), len(fake.bodies("/identity"))
    evaluator = scripted()

    resume(store, evaluator, fake, manifest)

    assert [overrides_of(call) for call in evaluator.calls] == [third.overrides, third.overrides]
    assert canonical_json(CAND) not in warm_headers(fake, sent)
    assert all(body.get("overrides") != CAND for body in fake.bodies("/identity")[identities:])
    assert store.variant_state("cand") == infeasible and status(store) == "completed"
