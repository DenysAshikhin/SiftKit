from pathlib import Path

import pytest
from pydantic import JsonValue

from local_evals.config import ConfigError, Suite, SuiteTask, TaskCatalog, Variant, load_yaml
from local_evals.manifest import ResolvedManifest
from local_evals.paths import PROJECT_ROOT
from local_evals.planning import (
    REQUEST_LEVEL_FIELDS,
    Estimates,
    FieldDiff,
    VariantPlan,
    build_plan,
    diff_settings,
)
from tests.run_setup import CATALOG, VARIANTS, experiment, frozen, sample_record, spec

ASSUMED = "assumed (configs/estimates.yaml)"
ESTIMATES = Estimates(
    prompt_tokens_per_sample=(1000, 1000),
    prefill_tokens_per_second=(1000, 1000),
    decode_tokens_per_second=(10, 10),
    output_fraction=(0.5, 1.0),
    model_swap_seconds=(60, 60),
)
ONE_TASK = {"t1": ["a", "b", "c", "d"]}


def offline(manifest: ResolvedManifest, catalog: TaskCatalog = CATALOG) -> list[VariantPlan]:
    return build_plan(
        manifest,
        catalog,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=None,
        calibration_run=None,
    ).variants


def test_diff_settings_ignores_request_level_fields_and_sorts() -> None:
    reference: dict[str, JsonValue] = {
        "NumCtx": 1,
        "Temperature": 0.1,
        "KvCacheQuantization": "q8",
        "id": "a",
    }
    variant: dict[str, JsonValue] = {"NumCtx": 2, "Temperature": 0.9, "KvCacheQuantization": "f16", "id": "b"}
    assert "Temperature" in REQUEST_LEVEL_FIELDS
    assert diff_settings(reference, variant) == [
        FieldDiff(field="KvCacheQuantization", reference="q8", variant="f16"),
        FieldDiff(field="NumCtx", reference=1, variant=2),
    ]


def test_offline_plan_diffs_come_from_the_experiment_file() -> None:
    reference = Variant(id="ref", preset="preset-a", overrides={"NumCtx": 32768})
    candidate = Variant(
        id="cand", preset="preset-a", overrides={"NumCtx": 32768, "KvCacheQuantization": "f16"}
    )
    manifest = experiment(variants=[reference, candidate]).model_copy(
        update={"changed_field": "KvCacheQuantization"}
    )
    plans = offline(manifest)
    assert plans[0].diffs == []
    assert plans[1].diffs == [FieldDiff(field="KvCacheQuantization", reference=None, variant="f16")]
    assert plans[1].warnings == []
    assert not plans[1].resolved


def test_changed_field_mismatch_and_multiple_diffs_warn() -> None:
    candidate = Variant(id="cand", preset="preset-a", overrides={"KvCacheQuantization": "f16", "NcpuMoe": 4})
    manifest = experiment(variants=[Variant(id="ref", preset="preset-a"), candidate]).model_copy(
        update={"changed_field": "KvCacheQuantization"}
    )
    warnings = offline(manifest)[1].warnings
    assert "variant cand differs from the reference in 2 fields: KvCacheQuantization, NcpuMoe" in warnings
    assert (
        "declared changed_field KvCacheQuantization, actual differences: KvCacheQuantization, NcpuMoe"
        in warnings
    )


def test_identical_and_manual_variants_warn() -> None:
    reference = Variant(id="ref", preset="preset-a")
    identical = Variant(id="same", preset="preset-a")
    manual = Variant(id="hand", preset="preset-a", overrides={"NumCtx": 1}, swap="manual")
    plans = {plan.variant.id: plan for plan in offline(experiment(variants=[reference, identical, manual]))}
    assert "variant same is identical to the reference" in plans["same"].warnings
    assert "variant hand needs a manual backend change; the run pauses before it" in plans["hand"].warnings


TOOLS_CATALOG = TaskCatalog(tasks=[spec("t1").model_copy(update={"tools": True}), spec("t2")])


def plan_warnings(variants: list[Variant], catalog: TaskCatalog) -> list[str]:
    return build_plan(
        experiment(variants=variants),
        catalog,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=None,
        calibration_run=None,
    ).warnings


def test_tool_mode_warning_is_one_plan_warning_only_when_modes_differ_on_a_tools_suite() -> None:
    emulated = [
        Variant(id="ref", preset="preset-a", tool_mode="emulated"),
        Variant(id="emu", preset="preset-a", overrides={"NumCtx": 1}, tool_mode="emulated"),
    ]
    assert plan_warnings(emulated, TOOLS_CATALOG) == []
    assert all(plan.warnings == [] for plan in offline(experiment(variants=emulated), TOOLS_CATALOG))
    mixed = [Variant(id="ref", preset="preset-a"), *emulated[1:]]
    assert plan_warnings(mixed, TOOLS_CATALOG) == [
        "variants differ in tool_mode (ref: native, emu: emulated); "
        "results of tasks that need tools are not comparable between them"
    ]
    assert plan_warnings(mixed, CATALOG) == []


def test_differing_preset_is_one_diff_with_a_resolve_warning() -> None:
    plans = offline(experiment(variants=[VARIANTS[0], Variant(id="cand", preset="preset-b")]))
    assert plans[1].diffs == [FieldDiff(field="preset", reference="preset-a", variant="preset-b")]
    assert any("--resolve" in warning for warning in plans[1].warnings)


def test_resolved_settings_and_unloadable_variants() -> None:
    plan = build_plan(
        experiment(variants=[*VARIANTS, Variant(id="big", preset="preset-b")]),
        CATALOG,
        ESTIMATES,
        resolved_settings={
            "ref": {"NumCtx": 1, "Temperature": 0.1},
            "cand": {"NumCtx": 2, "Temperature": 0.9},
        },
        unloadable={"big": "does not fit"},
        calibration=None,
        calibration_run=None,
    )
    ref, cand, big = plan.variants
    assert cand.resolved
    assert cand.diffs == [FieldDiff(field="NumCtx", reference=1, variant=2)]
    assert not big.resolved
    assert big.diffs == []
    assert big.warnings == ["variant big cannot be loaded: does not fit"]
    assert ref.diffs == []


def test_manual_swap_on_the_same_settings_is_a_swap_diff_offline_and_resolved() -> None:
    manual = Variant(id="hand", preset="preset-a", swap="manual")
    manifest = experiment(variants=[Variant(id="ref", preset="preset-a"), manual]).model_copy(
        update={"changed_field": None}
    )
    same = {"NumCtx": 1}
    plans = [offline(manifest)[1]]
    plans.append(
        build_plan(
            manifest,
            CATALOG,
            ESTIMATES,
            resolved_settings={"ref": same, "hand": same},
            unloadable={},
            calibration=None,
            calibration_run=None,
        ).variants[1]
    )
    for plan in plans:
        assert plan.diffs == [FieldDiff(field="swap", reference="auto", variant="manual")]
        assert plan.warnings == ["variant hand needs a manual backend change; the run pauses before it"]


def hundred_token_manifest() -> ResolvedManifest:
    base = experiment(ids=ONE_TASK)
    entry = SuiteTask(task="t1", sample_manifest="t1.json", max_tokens=100)
    return base.model_copy(update={"suite": Suite(name="pair", tasks=[entry])})


def test_assumed_time_matches_the_plan_arithmetic_exactly() -> None:
    manifest = hundred_token_manifest()
    plan = build_plan(
        manifest,
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=None,
        calibration_run=None,
    )
    assert plan.manifest_digest == manifest.digest()
    assert plan.protocol_digest == manifest.protocol_digest()
    assert plan.model_swaps == 2
    assert plan.tasks[0].samples == 4
    assert plan.requests == 8
    assert plan.seconds_low == 8 * (1 + 5) + 120 == 168
    assert plan.seconds_high == 8 * (1 + 10) + 120 == 208
    assert plan.time_basis == ASSUMED


def test_a_variant_s_sample_time_is_divided_by_its_concurrent_samples() -> None:
    candidate = Variant(id="cand", preset="preset-a", overrides={"ParallelSlots": 4})
    manifest = hundred_token_manifest().model_copy(update={"variants": [VARIANTS[0], candidate]})
    plan = build_plan(
        manifest,
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=None,
        calibration_run=None,
    )
    assert [entry.slots for entry in plan.variants] == [1, 4]
    assert plan.requests == 8
    # Four samples each: the reference at 6s to 11s per sample, the candidate at a quarter of that.
    assert plan.seconds_low == 4 * 6 + 4 * 1.5 + 120 == 150
    assert plan.seconds_high == 4 * 11 + 4 * 2.75 + 120 == 175
    records = [sample_record("a", "correct", seconds=2.0) for _ in range(5)]
    calibrated = build_plan(
        manifest,
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=records,
        calibration_run="old-run",
    )
    assert calibrated.seconds_low == calibrated.seconds_high == 4 * 2 + 4 * 0.5 + 120 == 130
    resolved = build_plan(
        manifest,
        CATALOG,
        ESTIMATES,
        resolved_settings={"ref": {"NumCtx": 32000}, "cand": {"NumCtx": 32000, "ParallelSlots": 2}},
        unloadable={},
        calibration=None,
        calibration_run=None,
    )
    assert [entry.slots for entry in resolved.variants] == [1, 2]
    assert resolved.seconds_low == 4 * 6 + 4 * 3 + 120 == 156
    none = Variant(id="cand", preset="preset-a", overrides={"ParallelSlots": 0})
    with pytest.raises(ConfigError, match="'cand' has settings that cannot be read"):
        offline(manifest.model_copy(update={"variants": [VARIANTS[0], none]}))


def test_concurrent_samples_that_can_outgrow_the_context_warn() -> None:
    entry = SuiteTask(task="t1", sample_manifest="t1.json", max_tokens=16384)
    base = experiment(ids=ONE_TASK).model_copy(update={"suite": Suite(name="pair", tasks=[entry])})
    for context, expected in (
        (
            32768,
            [
                "variant cand: 4 concurrent samples of up to 16384 output tokens can exceed its context "
                "of 32768; samples may wait for cache"
            ],
        ),
        (81920, []),
    ):
        candidate = Variant(id="cand", preset="preset-a", overrides={"NumCtx": context, "ParallelSlots": 4})
        reference = Variant(id="ref", preset="preset-a", overrides={"NumCtx": context})
        manifest = base.model_copy(update={"variants": [reference, candidate], "changed_field": None})
        plans = offline(manifest)
        assert plans[0].warnings == []
        assert [warning for warning in plans[1].warnings if "concurrent" in warning] == expected


def test_measured_time_uses_calibration_percentiles_and_mixed_falls_back() -> None:
    records = [sample_record("a", "correct", seconds=2.0) for _ in range(5)]
    plan = build_plan(
        hundred_token_manifest(),
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=records,
        calibration_run="old-run",
    )
    assert plan.seconds_low == plan.seconds_high == 8 * 2 + 120 == 136
    assert "old-run" in plan.time_basis
    assert "mixed" not in plan.time_basis
    two_tasks = experiment(ids={"t1": ["a", "b"], "t2": ["a", "b"]})
    mixed = build_plan(
        two_tasks,
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=records,
        calibration_run="old-run",
    )
    assert "mixed" in mixed.time_basis
    assert "old-run" in mixed.time_basis


def test_calibration_of_one_entry_does_not_affect_another_entry_of_the_same_task() -> None:
    entries = [
        SuiteTask(task="t1", name=name, sample_manifest=f"{name}.json", max_tokens=100)
        for name in ("easy", "hard")
    ]
    manifest = experiment(ids=ONE_TASK).model_copy(
        update={
            "suite": Suite(name="pair", tasks=entries),
            "sample_manifests": {entry.key: frozen("t1", ONE_TASK["t1"]) for entry in entries},
        }
    )
    records = [sample_record("a", "correct", key="easy", seconds=2.0) for _ in range(5)]
    plan = build_plan(
        manifest,
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=records,
        calibration_run="old-run",
    )
    # Easy measures 2s per sample, hard stays assumed at 6s to 11s: 8 passes each, plus two swaps.
    assert plan.seconds_low == 8 * 2 + 8 * 6 + 120
    assert plan.seconds_high == 8 * 2 + 8 * 11 + 120
    assert "mixed" in plan.time_basis


def test_task_without_samples_or_limit_leaves_totals_unknown() -> None:
    base = experiment()
    open_ended = SuiteTask(task="t1", max_tokens=64)
    manifest = base.model_copy(
        update={"suite": Suite(name="pair", tasks=[open_ended]), "sample_manifests": {}}
    )
    plan = build_plan(
        manifest,
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=None,
        calibration_run=None,
    )
    assert plan.tasks[0].samples is None
    assert plan.requests is None
    assert plan.seconds_low is None
    assert plan.seconds_high is None
    limited = base.model_copy(
        update={
            "suite": Suite(name="pair", tasks=[SuiteTask(task="t1", limit=3, max_tokens=64)]),
            "sample_manifests": {},
        }
    )
    counted = build_plan(
        limited,
        CATALOG,
        ESTIMATES,
        resolved_settings=None,
        unloadable={},
        calibration=None,
        calibration_run=None,
    )
    assert counted.requests == 6


def test_estimates_reject_a_low_above_its_high(tmp_path: Path) -> None:
    path = tmp_path / "estimates.yaml"
    path.write_text(
        "prompt_tokens_per_sample: [3000, 300]\n"
        "prefill_tokens_per_second: [800, 4000]\n"
        "decode_tokens_per_second: [15, 90]\n"
        "output_fraction: [0.15, 1.0]\n"
        "model_swap_seconds: [45, 600]\n",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError, match="prompt_tokens_per_sample"):
        load_yaml(path, Estimates)


def test_shipped_estimates_load() -> None:
    estimates = load_yaml(PROJECT_ROOT / "configs" / "estimates.yaml", Estimates)
    assert estimates.output_fraction == (0.15, 1.0)
    assert estimates.model_swap_seconds == (45, 600)
