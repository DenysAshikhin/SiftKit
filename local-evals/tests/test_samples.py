import json
from pathlib import Path

import pytest

from local_evals.config import TaskSpec
from local_evals.evaluators.base import SampleInfo
from local_evals.samples import (
    SampleManifestError,
    freeze,
    load_manifest,
    select_samples,
    verify,
    write_manifest,
)
from tests.scripted_evaluator import ScriptedEvaluator

SPEC = TaskSpec(
    id="local_evals/structured_output",
    evaluator="inspect",
    factory="local_evals.tasks.inspect_bindings:structured_output",
    sandbox=False,
    judge=False,
    tools=False,
    extras=[],
    dataset=None,
    gated=False,
    license=None,
    primary_metric=None,
    report_metrics=[],
    stratify_by=None,
    verified_with="inspect-ai==0.3.292",
)


def lister(people: list[SampleInfo]) -> ScriptedEvaluator:
    return ScriptedEvaluator(name="inspect", population={SPEC.id: people})


def population(sizes: dict[str | None, int]) -> list[SampleInfo]:
    people: list[SampleInfo] = []
    for stratum, size in sizes.items():
        start = len(people)
        people += [
            SampleInfo(f"s{index:03d}", f"hash-{index}", stratum) for index in range(start, start + size)
        ]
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


@pytest.mark.parametrize(
    ("sizes", "count", "expected"),
    [
        ({"a": 60, "b": 30, "c": 10}, 10, {"a": 6, "b": 3, "c": 1}),
        ({"a": 50, "b": 30, "c": 20}, 7, {"a": 4, "b": 2, "c": 1}),
        ({"a": 97, "b": 2, "c": 1}, 5, {"a": 3, "b": 1, "c": 1}),
        ({"a": 97, "b": 2, "c": 1}, 2, {"a": 2}),
        ({"a": 3, "b": 2}, 10, {"a": 3, "b": 2}),
    ],
)
def test_strata_get_proportional_seats_and_none_is_left_empty_when_seats_allow(
    sizes: dict[str | None, int], count: int, expected: dict[str | None, int]
) -> None:
    assert counts(select_samples(population(sizes), count, seed=1)) == expected


def test_a_growing_sample_keeps_the_smaller_one_within_a_stratum() -> None:
    people = population({None: 50})
    small = {sample.sample_id for sample in select_samples(people, 5, seed=3)}
    large = {sample.sample_id for sample in select_samples(people, 20, seed=3)}
    assert small <= large


def test_mixed_strata_are_rejected() -> None:
    with pytest.raises(SampleManifestError):
        select_samples(population({"a": 3, None: 3}), 2, seed=1)


def test_freeze_pins_the_population_and_its_digest_changes_with_the_content() -> None:
    people = population({None: 50})
    manifest = freeze(SPEC, {}, lister(people), 10, seed=7)
    assert manifest.task == SPEC.id and manifest.evaluator == "inspect"
    assert manifest.verified_with == SPEC.verified_with and manifest.task_args == {}
    assert manifest.population == 50 and manifest.seed == 7 and manifest.stratify_by is None
    assert [sample.id for sample in manifest.samples] == manifest.ids()
    assert manifest.digest() == freeze(SPEC, {}, lister(people), 10, seed=7).digest()

    kept = manifest.ids()[0]
    drifted = [
        SampleInfo(
            person.sample_id, "changed" if person.sample_id == kept else person.content_hash, person.stratum
        )
        for person in people
    ]
    assert freeze(SPEC, {}, lister(drifted), 10, seed=7).digest() != manifest.digest()


def test_write_and_load_round_trip_the_manifest(tmp_path: Path) -> None:
    people = population({"easy": 4, "hard": 3})
    spec = SPEC.model_copy(update={"stratify_by": "difficulty"})
    manifest = freeze(spec, {"fixture": "v1.jsonl"}, lister(people), 4, seed=1)
    path = tmp_path / "quick" / "local_evals__structured_output.json"
    write_manifest(path, manifest)

    assert load_manifest(path) == manifest
    text = path.read_text(encoding="utf-8")
    assert text.startswith("{\n  ") and '"content_hash"' in text
    loaded = json.loads(text)
    assert all(set(sample) == {"id", "content_hash"} for sample in loaded["samples"])
    assert loaded["task_args"] == {"fixture": "v1.jsonl"} and loaded["stratify_by"] == "difficulty"


def test_an_unreadable_or_malformed_manifest_is_a_sample_manifest_error_naming_the_path(
    tmp_path: Path,
) -> None:
    missing = tmp_path / "missing.json"
    with pytest.raises(SampleManifestError, match="missing.json"):
        load_manifest(missing)

    for name, content in (("broken.json", "not json"), ("invalid.json", '{"task": "t"}')):
        path = tmp_path / name
        path.write_text(content, encoding="utf-8")
        with pytest.raises(SampleManifestError, match=name):
            load_manifest(path)


def test_verify_reports_drifted_and_missing_ids_and_nothing_else() -> None:
    people = population({None: 50})
    manifest = freeze(SPEC, {}, lister(people), 10, seed=7)
    scored = {sample.id: sample.content_hash for sample in manifest.samples}
    assert verify(manifest, scored) == []

    drifted_id, missing_id = manifest.ids()[0], manifest.ids()[1]
    scored[drifted_id] = "changed"
    del scored[missing_id]
    assert verify(manifest, scored) == sorted([drifted_id, missing_id])


def test_duplicate_sample_ids_are_rejected() -> None:
    people = population({None: 4})
    duplicate = SampleInfo(people[0].sample_id, "another-hash", None)
    with pytest.raises(SampleManifestError):
        freeze(SPEC, {}, lister(people + [duplicate]), 3, seed=1)
