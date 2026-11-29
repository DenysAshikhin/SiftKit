from pathlib import Path

from local_evals.config import Suite, TaskCatalog, load_yaml
from local_evals.jsonio import JSON_OBJECT
from local_evals.manifest import resolve_experiment
from local_evals.paths import PROJECT_ROOT
from local_evals.planning import Estimates, FieldDiff, build_plan
from local_evals.samples import FrozenSample, SampleManifest, load_manifest

CONFIGS = PROJECT_ROOT / "configs"
MANIFESTS = PROJECT_ROOT / "manifests"
EXPERIMENTS = CONFIGS / "experiments"


def _suite(name: str) -> Suite:
    return load_yaml(CONFIGS / "suites" / f"{name}.yaml", Suite)


def _manifests(suite: Suite) -> dict[str, Path]:
    """Entry key -> manifest path, for the entries that name one."""
    return {
        entry.key: MANIFESTS / entry.sample_manifest
        for entry in suite.tasks
        if entry.sample_manifest is not None
    }


def test_every_suite_names_catalogued_tasks_and_valid_frozen_manifests() -> None:
    catalog = load_yaml(CONFIGS / "tasks.yaml", TaskCatalog)
    suite_files = sorted((CONFIGS / "suites").glob("*.yaml"))
    assert {path.stem for path in suite_files} >= {"quick", "standard"}
    for path in suite_files:
        suite = load_yaml(path, Suite)
        for entry in suite.tasks:
            spec = catalog.get(entry.task)
            assert not spec.judge and not spec.sandbox, f"{path.name}: {entry.key} needs a judge or sandbox"
            if entry.sample_manifest is None:
                continue
            manifest = load_manifest(MANIFESTS / entry.sample_manifest)
            assert (manifest.task, manifest.task_args) == (entry.task, entry.task_args), entry.key
            assert manifest.stratify_by == spec.stratify_by, entry.key
            assert len(set(manifest.ids())) == len(manifest.samples), entry.key


def test_quick_manifests_are_distinct_files_whose_ids_are_a_subset_of_standard() -> None:
    quick, standard = _manifests(_suite("quick")), _manifests(_suite("standard"))
    assert quick.keys() == standard.keys()
    assert {entry.key for entry in _suite("standard").tasks} == set(standard)
    assert not set(quick.values()) & set(standard.values())
    for key, path in quick.items():
        small, large = load_manifest(path), load_manifest(standard[key])
        assert small.seed == large.seed, key
        assert set(small.ids()) <= set(large.ids()), key
        assert len(small.samples) <= len(large.samples), key


def test_manifest_files_hold_only_sample_manifest_keys() -> None:
    paths = sorted(MANIFESTS.rglob("*.json"))
    assert paths
    for path in paths:
        raw = JSON_OBJECT.validate_json(path.read_text(encoding="utf-8"))
        assert set(raw) == set(SampleManifest.model_fields), path
        samples = raw["samples"]
        assert isinstance(samples, list), path
        for sample in samples:
            assert isinstance(sample, dict) and set(sample) == set(FrozenSample.model_fields), path


def test_every_shipped_experiment_resolves_with_frozen_samples_for_every_entry() -> None:
    paths = sorted(EXPERIMENTS.glob("*.yaml"))
    assert {path.name for path in paths} >= {"kv_quant.yaml", "weight_quant.example.yaml"}
    for path in paths:
        manifest = resolve_experiment(CONFIGS, MANIFESTS, path)
        assert manifest.reference in {variant.id for variant in manifest.variants}, path.name
        assert set(manifest.sample_manifests) == {entry.key for entry in manifest.suite.tasks}, path.name
        assert {variant.tool_mode for variant in manifest.variants} == {"emulated"}, path.name


def test_kv_quant_offline_plan_names_the_capacity_fields_that_differ_and_each_cache_warning() -> None:
    plan = build_plan(
        resolve_experiment(CONFIGS, MANIFESTS, EXPERIMENTS / "kv_quant.yaml"),
        load_yaml(CONFIGS / "tasks.yaml", TaskCatalog),
        load_yaml(CONFIGS / "estimates.yaml", Estimates),
        resolved_settings=None,
        unloadable={},
        calibration=None,
        calibration_run=None,
    )
    candidate = next(entry for entry in plan.variants if entry.variant.id == "kv-f16")
    # q8 leaves VRAM for a larger cache and two more slots; f16 keeps what fits beside its cache.
    assert candidate.diffs == [
        FieldDiff(field="KvCacheQuantization", reference=None, variant="f16"),
        FieldDiff(field="NumCtx", reference=122880, variant=81920),
        FieldDiff(field="ParallelSlots", reference=6, variant=4),
    ]
    assert plan.warnings == []
    fields = "KvCacheQuantization, NumCtx, ParallelSlots"
    assert [(entry.variant.id, entry.slots, entry.warnings) for entry in plan.variants] == [
        ("kv-q8", 6, [_cache_warning("kv-q8", 6, 122880)]),
        (
            "kv-f16",
            4,
            [
                f"variant kv-f16 differs from the reference in 3 fields: {fields}",
                f"declared changed_field KvCacheQuantization, actual differences: {fields}",
                _cache_warning("kv-f16", 4, 81920),
            ],
        ),
    ]


def _cache_warning(variant: str, slots: int, context: int) -> str:
    return (
        f"variant {variant}: {slots} concurrent samples of up to 32768 output tokens can exceed its "
        f"context of {context}; samples may wait for cache"
    )
