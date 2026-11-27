import os
import time
from dataclasses import dataclass, field
from pathlib import Path

import pytest

from local_evals.config import Suite, SuiteTask, TaskCatalog, Variant, load_yaml
from local_evals.evaluators.base import LiveModel, RawLogRef, TaskRunRequest
from local_evals.evaluators.inspect_eval import InspectEvaluator
from local_evals.jsonio import canonical_json
from local_evals.paths import REPO_ROOT
from local_evals.runner import MockTarget, RunContext, RunError, run_manifest, run_unit
from local_evals.samples import freeze
from local_evals.siftkit import OVERRIDES_HEADER
from tests.fake_bench import FakeBench
from tests.run_setup import (
    CAND,
    CATALOG,
    COMPLETED,
    CONFIGS,
    IDS,
    LIMITS,
    NOW,
    VARIANTS,
    experiment,
    frozen,
    issues,
    live,
    overrides_of,
    records,
    run,
    scripted,
    spec,
    status,
    suite_run,
)
from tests.scripted_evaluator import ScriptedEvaluator


def test_two_variants_run_one_after_the_other_in_atomic_units(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-should-be-removed")
    monkeypatch.delenv("SIFTBENCH_BASE_URL", raising=False)
    fake = FakeBench()
    evaluator = scripted()

    store = run(experiment(), evaluator, live(fake), tmp_path)

    assert [(call.task, overrides_of(call)) for call in evaluator.calls] == [
        ("t1", {}),
        ("t2", {}),
        ("t1", CAND),
        ("t2", CAND),
    ]
    assert all(call.sample_ids == IDS[call.task] and call.limit is None for call in evaluator.calls)
    warm_headers = [
        request.headers.get(OVERRIDES_HEADER)
        for request in fake.requests
        if request.url.path.endswith("/chat/completions")
    ]
    assert warm_headers == [None, canonical_json(CAND)]
    assert all(store.has_unit(variant, task, 1) for variant in ("ref", "cand") for task in ("t1", "t2"))
    rows = records(store)
    assert len(rows) == 16
    assert all(row.experiment_id == "exp-1" and row.repeat == 1 and row.seed == 42 for row in rows)
    assert all(len(row.content_hash) == 64 and row.run_id == store.run_id for row in rows)
    ref_hashes = {row.residency_hash for row in rows if row.variant_id == "ref"}
    cand_hashes = {row.residency_hash for row in rows if row.variant_id == "cand"}
    assert len(ref_hashes) == 1 and len(cand_hashes) == 1 and ref_hashes != cand_hashes
    ref_environment = store.variant_environment("ref")
    cand_environment = store.variant_environment("cand")
    assert ref_environment is not None and cand_environment is not None
    ref_identity, cand_identity = ref_environment.identity, cand_environment.identity
    assert ref_identity is not None and ref_identity.requested.overrides == {}
    assert cand_identity is not None and cand_identity.requested.overrides == CAND
    assert store.variant_state("ref") == COMPLETED and store.variant_state("cand") == COMPLETED
    assert status(store) == "completed"
    assert issues(store) == []
    host = store.environment()
    assert host.mocked is False and "OPENAI_API_KEY" in host.scrubbed_env
    assert "SIFTBENCH_BASE_URL" not in os.environ


def test_repeats_get_their_own_seed_unit_and_raw_directory(tmp_path: Path) -> None:
    evaluator = scripted()

    store = run(experiment(repeats=3), evaluator, live(FakeBench()), tmp_path)

    assert [call.generation.seed for call in evaluator.calls] == [42, 43, 44] * 4
    assert len({call.log_dir for call in evaluator.calls}) == 12
    assert evaluator.calls[1].log_dir == store.raw_dir("ref", "scripted", "t1", 2)
    assert all(
        store.has_unit(variant, task, repeat)
        for variant in ("ref", "cand")
        for task in ("t1", "t2")
        for repeat in (1, 2, 3)
    )
    rows = records(store)
    assert len(rows) == 48
    assert sorted({row.repeat for row in rows}) == [1, 2, 3]
    assert all(row.seed == 41 + row.repeat for row in rows)


def test_a_reference_that_cannot_load_creates_no_run(tmp_path: Path) -> None:
    for fake, pattern in ((FakeBench(chat_status=502), "HTTP 502"), (FakeBench(resident=None), "match")):
        evaluator = scripted()
        with pytest.raises(RunError, match=pattern):
            run(experiment(), evaluator, live(fake), tmp_path)
        assert evaluator.calls == []
    assert list(tmp_path.iterdir()) == []


def test_a_candidate_that_cannot_load_is_infeasible_and_the_run_completes(tmp_path: Path) -> None:
    evaluator = scripted()

    store = run(experiment(), evaluator, live(FakeBench(unloadable=frozenset({"NumCtx"}))), tmp_path)

    state = store.variant_state("cand")
    assert state is not None and state.status == "infeasible" and state.detail is not None
    assert "400" in state.detail
    assert {row.variant_id for row in records(store)} == {"ref"} and len(records(store)) == 8
    (issue,) = issues(store)
    assert (issue.variant, issue.task, issue.category) == ("cand", None, "unavailable")
    assert len(evaluator.calls) == 2
    assert status(store) == "completed"


def test_an_evaluator_failure_leaves_its_unit_absent_and_the_run_goes_on(tmp_path: Path) -> None:
    evaluator = scripted()
    evaluator.fail_on_call = {2}

    store = run(experiment(), evaluator, live(FakeBench()), tmp_path)

    assert not store.has_unit("ref", "t2", 1)
    assert store.has_unit("ref", "t1", 1)
    assert store.has_unit("cand", "t1", 1) and store.has_unit("cand", "t2", 1)
    (issue,) = issues(store)
    assert (issue.variant, issue.task, issue.category) == ("ref", "t2", "infra_error")
    assert "Scripted failure" in issue.detail
    assert len(records(store)) == 12
    assert status(store) == "completed"


def test_content_drift_leaves_the_unit_absent_and_names_the_sample(tmp_path: Path) -> None:
    ids = {"t1": ["a", "b", "c", "d"], "t2": ["e", "f", "g", "h"]}
    evaluator = scripted(ids)
    evaluator.drift = {"b"}

    store = run(experiment(ids=ids), evaluator, live(FakeBench()), tmp_path)

    assert not store.has_unit("ref", "t1", 1) and not store.has_unit("cand", "t1", 1)
    assert store.has_unit("ref", "t2", 1) and store.has_unit("cand", "t2", 1)
    found = issues(store)
    assert [(issue.variant, issue.task, issue.category) for issue in found] == [
        ("ref", "t1", "infra_error"),
        ("cand", "t1", "infra_error"),
    ]
    assert all("'b'" in issue.detail and "'a'" not in issue.detail for issue in found)
    assert status(store) == "completed"


@dataclass
class ReloadingEvaluator(ScriptedEvaluator):
    """Reloads the fake's model during every call."""

    fake: FakeBench = field(default_factory=FakeBench)

    def run(self, request: TaskRunRequest) -> RawLogRef:
        self.fake.generation += 1
        return super().run(request)


def test_a_reload_during_a_unit_shows_in_its_generation_numbers(tmp_path: Path) -> None:
    fake = FakeBench()
    evaluator = ReloadingEvaluator(population=scripted().population, fake=fake)

    store = run(experiment(), evaluator, live(fake), tmp_path)

    rows = records(store)
    assert len(rows) == 16
    assert all(
        row.generation_start is not None and row.generation_end == row.generation_start + 1 for row in rows
    )


@dataclass
class EvictingEvaluator(ScriptedEvaluator):
    """Swaps the fake's resident model away during one call."""

    fake: FakeBench = field(default_factory=FakeBench)
    evict_on_call: int = 0

    def run(self, request: TaskRunRequest) -> RawLogRef:
        log = super().run(request)
        if len(self.calls) == self.evict_on_call:
            self.fake.resident_overrides = {"NumCtx": 1024}
        return log


def test_a_variant_no_longer_resident_after_its_last_unit_is_an_issue_and_records_stay(
    tmp_path: Path,
) -> None:
    fake = FakeBench()
    evaluator = EvictingEvaluator(population=scripted().population, fake=fake, evict_on_call=2)

    store = run(experiment(), evaluator, live(fake), tmp_path)

    (issue,) = issues(store)
    assert (issue.variant, issue.task, issue.category) == ("ref", None, "infra_error")
    assert issue.detail == "variant ref was no longer resident after its last sample"
    assert len([row for row in records(store) if row.variant_id == "ref"]) == 8
    assert status(store) == "completed"


def test_a_manual_swap_variant_pauses_the_run_before_it_is_prepared(tmp_path: Path) -> None:
    fake = FakeBench()
    evaluator = scripted()
    manual = Variant(id="cand", preset="preset-a", overrides=CAND, swap="manual")

    store = run(experiment(variants=[VARIANTS[0], manual]), evaluator, live(fake), tmp_path)

    assert status(store) == "paused_manual_swap"
    assert store.variant_state("ref") == COMPLETED
    state = store.variant_state("cand")
    assert state is not None and state.status == "awaiting_manual_swap"
    assert [overrides_of(call) for call in evaluator.calls] == [{}, {}]
    assert len(fake.bodies("/chat/completions")) == 1


def test_a_zero_minute_cap_skips_every_unit(tmp_path: Path) -> None:
    evaluator = scripted()
    capped = LIMITS.model_copy(update={"max_wall_minutes": 0})

    fake = FakeBench()

    store = run(experiment(limits=capped), evaluator, live(fake), tmp_path)

    assert evaluator.calls == []
    assert list(store.directory.glob("units/*/*.jsonl")) == []
    assert sorted((issue.variant, issue.task, issue.category) for issue in issues(store)) == [
        ("cand", None, "skipped"),
        ("ref", "t1", "skipped"),
        ("ref", "t2", "skipped"),
    ]
    assert store.variant_state("ref") is None and store.variant_state("cand") is None
    assert all(request.headers.get(OVERRIDES_HEADER) is None for request in fake.requests)
    assert status(store) == "aborted_wall_cap"


def _not_found(cmd: str) -> None:
    return None


def test_a_sandbox_task_without_docker_is_unavailable_and_the_other_entry_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("shutil.which", _not_found)
    catalog = TaskCatalog(tasks=[spec("t1", sandbox=True), spec("t2")])
    evaluator = scripted()

    store = run(experiment(), evaluator, live(FakeBench()), tmp_path, catalog)

    assert [(issue.variant, issue.task, issue.category) for issue in issues(store)] == [
        ("ref", "t1", "unavailable"),
        ("cand", "t1", "unavailable"),
    ]
    assert [call.task for call in evaluator.calls] == ["t2", "t2"]
    assert store.has_unit("ref", "t2", 1) and store.has_unit("cand", "t2", 1)
    assert not store.has_unit("ref", "t1", 1)


def test_records_name_their_suite_entry_when_one_task_is_listed_twice(tmp_path: Path) -> None:
    entries = [
        SuiteTask(task="t1", name=name, sample_manifest=f"{name}.json", max_tokens=64)
        for name in ("t1-easy", "t1-hard")
    ]
    base = suite_run(entries[0])
    manifest = base.model_copy(
        update={
            "suite": Suite(name="single", tasks=entries),
            "sample_manifests": {entry.key: frozen("t1", IDS["t1"]) for entry in entries},
        }
    )

    store = run(manifest, scripted(), live(FakeBench()), tmp_path)

    rows = records(store)
    assert {row.task_key for row in rows} == {"t1-easy", "t1-hard"}
    assert {row.task for row in rows} == {"t1"}
    assert len(rows) == 8


def test_a_suite_run_with_a_limit_requests_the_limit_and_has_no_experiment(tmp_path: Path) -> None:
    evaluator = scripted()

    manifest = suite_run(SuiteTask(task="t1", limit=2, max_tokens=64))

    store = run(manifest, evaluator, live(FakeBench()), tmp_path)

    (request,) = evaluator.calls
    assert request.limit == 2 and request.sample_ids is None
    rows = records(store)
    assert [row.sample_id for row in rows] == ["a", "b"]
    assert all(row.experiment_id is None and row.variant_id == "preset-a" for row in rows)
    assert status(store) == "completed"


def test_a_mock_run_with_inspect_scores_the_frozen_samples(tmp_path: Path) -> None:
    catalog = load_yaml(CONFIGS / "tasks.yaml", TaskCatalog)
    structured = catalog.get("local_evals/structured_output")
    entry = SuiteTask(task=structured.id, sample_manifest="structured.json", max_tokens=256)
    manifest = suite_run(entry).model_copy(
        update={"sample_manifests": {entry.key: freeze(structured, {}, InspectEvaluator(), None, seed=1)}}
    )

    store = run_manifest(
        manifest,
        catalog,
        {"inspect": InspectEvaluator()},
        MockTarget(evaluator_args={}),
        tmp_path,
        REPO_ROOT,
        NOW,
    )

    rows = records(store)
    assert len(rows) == 6
    assert all(row.residency_hash is None and Path(row.raw_log).is_file() for row in rows)
    assert issues(store) == []
    assert store.environment().mocked is True
    variant = store.variant_environment("preset-a")
    assert (
        variant is not None
        and variant.identity is None
        and variant.model_files is None
        and variant.unavailable == {}
    )
    assert status(store) == "completed"


def test_an_emulated_variant_asks_for_emulated_tool_calling_and_a_native_one_does_not(
    tmp_path: Path,
) -> None:
    evaluator = scripted()
    emulated = Variant(id="cand", preset="preset-a", overrides=CAND, tool_mode="emulated")

    run(experiment(variants=[VARIANTS[0], emulated]), evaluator, live(FakeBench()), tmp_path)

    models = [call.model for call in evaluator.calls]
    assert [model.emulate_tools for model in models if isinstance(model, LiveModel)] == [
        False,
        False,
        True,
        True,
    ]


def test_a_variant_sends_as_many_samples_at_once_as_its_identity_has_parallel_slots(
    tmp_path: Path,
) -> None:
    evaluator = scripted()
    slotted = Variant(id="cand", preset="preset-a", overrides={"ParallelSlots": 3})
    manifest = experiment(variants=[VARIANTS[0], slotted])
    fake = FakeBench()

    store = run(manifest, evaluator, live(fake), tmp_path)

    # The fake reports overrides in the identity's settings; the reference's has no ParallelSlots.
    models = [call.model for call in evaluator.calls]
    assert [model.connections for model in models if isinstance(model, LiveModel)] == [1, 1, 3, 3]
    context = RunContext(manifest, CATALOG, {"inspect": evaluator}, live(fake), store, time.monotonic() + 60)
    with pytest.raises(RunError, match="no verified identity"):
        run_unit(context, slotted, None, manifest.suite.tasks[0], 2)


def test_catalogue_factory_and_primary_metric_reach_the_request(tmp_path: Path) -> None:
    catalog = TaskCatalog(tasks=[spec("t1", primary_metric="scripted"), spec("t2")])
    evaluator = scripted()

    run(experiment(), evaluator, MockTarget(evaluator_args={}), tmp_path, catalog)

    first = evaluator.calls[0]
    assert first.factory == "tests.scripted_tasks:t1" and first.primary_metric == "scripted"
    assert evaluator.calls[1].primary_metric is None
