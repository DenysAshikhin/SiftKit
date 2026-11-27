from collections.abc import Mapping, Sequence
from pathlib import Path

import pytest
from pydantic import JsonValue

from local_evals.compare import (
    CompareError,
    VariantData,
    check_compatible,
    compare_variants,
    load_variant,
    render_comparison,
)
from local_evals.config import SuiteTask
from local_evals.environment import VariantEnvironment
from local_evals.manifest import ResolvedManifest
from local_evals.records import SampleRecord, SampleStatus
from local_evals.runstore import RunStore, VariantState
from tests.run_setup import (
    COMPLETED,
    GENERATION,
    IDENTITY,
    NOW,
    experiment,
    sample_record,
    suite_run,
    variant_environment,
)

SIX = ["s1", "s2", "s3", "s4", "s5", "s6"]
PAIR = {"t1": ["a", "b", "c", "d"], "t2": ["a", "b", "c", "d"]}


def store_run(
    root: Path,
    manifest: ResolvedManifest,
    records: Sequence[SampleRecord],
    *,
    states: Mapping[str, VariantState] | None = None,
    environments: Mapping[str, VariantEnvironment] | None = None,
) -> RunStore:
    """A run directory holding the records as unit files, one state per variant, optional environments."""
    store = RunStore.create(root, manifest, NOW)
    units: dict[tuple[str, str, int], list[dict[str, JsonValue]]] = {}
    for record in records:
        key = (record.variant_id, record.task_key, record.repeat)
        units.setdefault(key, []).append(record.model_dump(mode="json"))
    for (variant, task_key, repeat), rows in units.items():
        store.write_unit(variant, task_key, repeat, rows)
    store.rebuild_samples()
    for variant in manifest.variants:
        store.write_variant_state(variant.id, (states or {}).get(variant.id, COMPLETED))
    for variant, environment in (environments or {}).items():
        store.write_variant_environment(variant, environment)
    return store


def side(variant: str, statuses: Mapping[str, SampleStatus], task: str = "t") -> list[SampleRecord]:
    return [
        sample_record(sample_id, status, task=task, variant=variant) for sample_id, status in statuses.items()
    ]


def pair(store: RunStore, root: Path) -> tuple[VariantData, VariantData]:
    return load_variant(root, f"{store.run_id}:ref"), load_variant(root, f"{store.run_id}:cand")


WORKED_REFERENCE: dict[str, SampleStatus] = {
    "s1": "correct",
    "s2": "correct",
    "s3": "correct",
    "s4": "correct",
    "s5": "incorrect",
    "s6": "infra_error",
}
WORKED_CANDIDATE: dict[str, SampleStatus] = {
    "s1": "correct",
    "s2": "correct",
    "s3": "incorrect",
    "s4": "incorrect",
    "s5": "correct",
    "s6": "incorrect",
}


def worked(tmp_path: Path) -> RunStore:
    return store_run(
        tmp_path,
        experiment(ids={"t": SIX}),
        [*side("ref", WORKED_REFERENCE), *side("cand", WORKED_CANDIDATE)],
        environments={"ref": variant_environment(IDENTITY)},
    )


def test_worked_example_numbers_match_exactly(tmp_path: Path) -> None:
    reference, candidate = pair(worked(tmp_path), tmp_path)
    assert reference.planned == {"t": 6} and candidate.state == COMPLETED
    [row] = compare_variants(reference, candidate, metric=None)
    assert (row.task, row.metric, row.binary, row.infeasible) == ("t", "s", True, None)
    assert row.matched_samples == 5
    assert (row.wins, row.losses, row.ties) == (1, 2, 2)
    assert row.delta == pytest.approx(-0.2)
    assert row.p_value == 1.0
    assert row.reference.planned == 6 and row.reference.completed == 5
    assert row.reference.correct_mean == 0.8
    assert row.reference.accuracy_planned == pytest.approx(4 / 6)
    assert row.reference.counts["infra_error"] == 1
    assert row.candidate.completed == 6 and row.candidate.correct_mean == 0.5
    assert row.candidate.accuracy_planned == 0.5
    assert row.reference.interval is not None and row.candidate.interval is not None
    assert row.delta_interval is not None
    assert row.delta_interval.low <= -0.2 <= row.delta_interval.high


def test_repeats_cluster_by_sample(tmp_path: Path) -> None:
    def runs(variant: str, statuses: Mapping[tuple[str, int], SampleStatus]) -> list[SampleRecord]:
        return [
            sample_record(sample_id, status, task="t", variant=variant, repeat=repeat)
            for (sample_id, repeat), status in statuses.items()
        ]

    reference = runs(
        "ref",
        {
            ("s1", 1): "incorrect",
            ("s1", 2): "incorrect",
            ("s2", 1): "correct",
            ("s2", 2): "incorrect",
            ("s3", 1): "correct",
            ("s3", 2): "timeout",
        },
    )
    candidate = runs(
        "cand",
        {
            ("s1", 1): "correct",
            ("s1", 2): "correct",
            ("s2", 1): "incorrect",
            ("s2", 2): "correct",
            ("s3", 1): "incorrect",
            ("s3", 2): "correct",
        },
    )
    store = store_run(
        tmp_path, experiment(ids={"t": ["s1", "s2", "s3"]}, repeats=2), [*reference, *candidate]
    )
    ref, cand = pair(store, tmp_path)
    [row] = compare_variants(ref, cand, metric=None)
    # s1: won twice, one win; s2: a win and a loss, a tie at 0; s3: only repeat 1 is matched, a loss.
    assert row.matched_samples == 3
    assert (row.wins, row.losses, row.ties) == (1, 1, 1)
    assert row.delta == 0.0 and row.p_value == 1.0
    assert row.reference.planned == 6 and row.reference.completed == 5
    assert "sign test" in render_comparison(ref, cand, [row])


def test_continuous_scores_have_no_binary_statistics(tmp_path: Path) -> None:
    ids = ["s1", "s2", "s3", "s4"]
    ref_scores = [0.25, 0.5, 0.75, 0.25]
    cand_scores = [0.75, 0.5, 0.25, 0.75]
    records = [
        *(
            sample_record(i, "incorrect", task="t", variant="ref", score=s)
            for i, s in zip(ids, ref_scores, strict=True)
        ),
        *(
            sample_record(i, "incorrect", task="t", variant="cand", score=s)
            for i, s in zip(ids, cand_scores, strict=True)
        ),
    ]
    ref, cand = pair(store_run(tmp_path, experiment(ids={"t": ids}), records), tmp_path)
    [row] = compare_variants(ref, cand, metric=None)
    assert row.binary is False and row.p_value is None
    assert row.reference.interval is None and row.candidate.interval is None
    assert row.delta == pytest.approx(0.125) and row.delta_interval is not None
    assert (row.wins, row.losses, row.ties) == (2, 1, 1)
    assert row.reference.correct_mean == pytest.approx(0.4375)


def test_a_named_metric_reads_metrics_and_skips_tasks_without_it(tmp_path: Path) -> None:
    def loose(variant: str, status: SampleStatus) -> list[SampleRecord]:
        score = 1.0 if status == "correct" else 0.0
        return [
            sample_record(i, status, task="t1", variant=variant, metrics={"s": score, "x.loose": 1.0})
            for i in PAIR["t1"]
        ]

    records = [
        *loose("ref", "incorrect"),
        *loose("cand", "correct"),
        *side("ref", dict.fromkeys(PAIR["t2"], "correct"), task="t2"),
        *side("cand", dict.fromkeys(PAIR["t2"], "correct"), task="t2"),
    ]
    ref, cand = pair(store_run(tmp_path, experiment(ids=PAIR), records), tmp_path)
    by_primary = {row.task: row for row in compare_variants(ref, cand, metric=None)}
    assert set(by_primary) == {"t1", "t2"} and by_primary["t1"].delta == 1.0
    [row] = compare_variants(ref, cand, metric="x.loose")
    assert (row.task, row.metric, row.delta, row.ties) == ("t1", "x.loose", 0.0, 4)


def test_infeasible_rows_have_no_statistics(tmp_path: Path) -> None:
    reference = [
        *side("ref", dict.fromkeys(PAIR["t1"], "correct"), task="t1"),
        *side("ref", dict.fromkeys(PAIR["t2"], "correct"), task="t2"),
    ]
    infeasible = VariantState(status="infeasible", detail="the preset could not be loaded: out of memory")
    store = store_run(tmp_path, experiment(ids=PAIR), reference, states={"cand": infeasible})
    ref, cand = pair(store, tmp_path)
    rows = compare_variants(ref, cand, metric=None)
    assert [row.task for row in rows] == ["t1", "t2"]
    for row in rows:
        assert row.infeasible is not None and "out of memory" in row.infeasible
        assert row.delta is None and row.delta_interval is None and row.p_value is None
    text = render_comparison(ref, cand, rows)
    assert "out of memory" in text and "p-values are not adjusted for multiple comparisons." in text

    too_long = [
        *side("ref", dict.fromkeys(PAIR["t1"], "input_too_long"), task="t1"),
        *side("cand", dict.fromkeys(PAIR["t1"], "correct"), task="t1"),
        *side("ref", dict.fromkeys(PAIR["t2"], "correct"), task="t2"),
        *side("cand", dict.fromkeys(PAIR["t2"], "incorrect"), task="t2"),
    ]
    ref, cand = pair(store_run(tmp_path, experiment(ids=PAIR), too_long), tmp_path)
    context, fitted = compare_variants(ref, cand, metric=None)
    assert context.infeasible == "no sample fit the context"
    assert context.delta is None and context.delta_interval is None and context.p_value is None
    assert fitted.infeasible is None and fitted.delta == -1.0


def test_an_entry_without_records_has_no_metric_and_renders_n_a(tmp_path: Path) -> None:
    records = [
        *side("ref", dict.fromkeys(PAIR["t1"], "correct"), task="t1"),
        *side("cand", dict.fromkeys(PAIR["t1"], "correct"), task="t1"),
    ]
    ref, cand = pair(store_run(tmp_path, experiment(ids=PAIR), records), tmp_path)
    rows = {row.task: row for row in compare_variants(ref, cand, metric=None)}
    assert (rows["t1"].metric, rows["t2"].metric) == ("s", None)
    assert any(
        line.startswith("| t2 | n/a |")
        for line in render_comparison(ref, cand, list(rows.values())).splitlines()
    )


def test_load_variant_names_the_variant_or_refuses(tmp_path: Path) -> None:
    store = worked(tmp_path)
    with pytest.raises(CompareError, match="ref, cand") as bare:
        load_variant(tmp_path, store.run_id)
    assert store.run_id in str(bare.value)
    with pytest.raises(CompareError, match="'nope'"):
        load_variant(tmp_path, f"{store.run_id}:nope")

    entry = SuiteTask(task="t1", limit=3, max_tokens=64)
    records = side("preset-a", dict.fromkeys(["a", "b", "c"], "correct"), task="t1")
    single = store_run(tmp_path, suite_run(entry), records)
    data = load_variant(tmp_path, single.run_id)
    assert data.variant.id == "preset-a" and data.planned == {"t1": 3}
    assert data.environment is None and len(data.records) == 3


def test_a_limited_suite_run_plans_its_limit_even_when_samples_are_missing(tmp_path: Path) -> None:
    manifest = suite_run(SuiteTask(task="t1", limit=2, max_tokens=64))
    short = store_run(tmp_path, manifest, side("preset-a", {"a": "correct"}, task="t1"))
    full = store_run(tmp_path, manifest, side("preset-a", {"a": "correct", "b": "incorrect"}, task="t1"))
    ref = load_variant(tmp_path, short.run_id)
    cand = load_variant(tmp_path, full.run_id)
    assert ref.planned == {"t1": 2}
    [row] = compare_variants(ref, cand, metric=None)
    assert row.reference.planned == 2 and row.reference.completed == 1
    assert row.reference.correct_mean == 1.0 and row.reference.accuracy_planned == 0.5
    assert row.candidate.planned == 2 and row.candidate.accuracy_planned == 0.5


def rejection(tmp_path: Path, reference: RunStore, candidate: RunStore) -> str:
    ref = load_variant(tmp_path, f"{reference.run_id}:ref")
    cand = load_variant(tmp_path, f"{candidate.run_id}:ref")
    with pytest.raises(CompareError) as error:
        compare_variants(ref, cand, metric=None)
    return str(error.value)


def test_rejections_name_every_cause(tmp_path: Path) -> None:
    base = experiment(ids={"t": SIX})
    records = side("ref", WORKED_REFERENCE)
    original = store_run(tmp_path, base, records)

    hotter = base.model_copy(update={"generation": GENERATION.model_copy(update={"temperature": 0.9})})
    message = rejection(tmp_path, original, store_run(tmp_path, hotter, records))
    assert "generation profile" in message and "suite" not in message

    fewer = experiment(ids={"t": SIX[:5]})
    message = rejection(tmp_path, original, store_run(tmp_path, fewer, records[:5]))
    assert "sample manifests (t)" in message and "generation" not in message

    other_evaluator = [record.model_copy(update={"evaluator": "other"}) for record in records]
    message = rejection(tmp_path, original, store_run(tmp_path, base, other_evaluator))
    assert "evaluator" in message and "scorer" not in message

    other_scorer = [record.model_copy(update={"scorer": "other"}) for record in records]
    message = rejection(tmp_path, original, store_run(tmp_path, base, other_scorer))
    assert "scorer" in message and "evaluator" not in message

    other_metric = [record.model_copy(update={"score_metric": "s.other"}) for record in records]
    message = rejection(tmp_path, original, store_run(tmp_path, base, other_metric))
    assert "score_metric differs" in message and "'s.other'" in message and "scorer differs" not in message

    both = [record.model_copy(update={"evaluator": "other", "scorer": "other"}) for record in records]
    message = rejection(tmp_path, original, store_run(tmp_path, base, both))
    assert "evaluator" in message and "scorer" in message

    drifted = [sample_record("s2", "correct", task="t", content="changed"), *records[2:]]
    message = rejection(tmp_path, original, store_run(tmp_path, base, [records[0], *drifted]))
    assert "'s2'" in message and "content_hash" in message and "'s3'" not in message

    same = load_variant(tmp_path, f"{original.run_id}:ref")
    with pytest.raises(CompareError, match="itself"):
        check_compatible(same, same)

    # Distinct runs and identical protocol, records and hashes compare without complaint.
    check_compatible(same, load_variant(tmp_path, f"{store_run(tmp_path, base, records).run_id}:ref"))


def test_rendering_states_the_row_status_lines_and_verification(tmp_path: Path) -> None:
    reference, candidate = pair(worked(tmp_path), tmp_path)
    rows = compare_variants(reference, candidate, metric=None)
    text = render_comparison(reference, candidate, rows)
    [table_row] = [line for line in text.splitlines() if line.startswith("| t |")]
    assert "-20.0" in table_row and "1/2/2" in table_row and "| 6 | 5 |" in table_row
    assert table_row.startswith("| t | s |")
    [status_line] = [line for line in text.splitlines() if "infra_error 1" in line]
    assert "ref" in status_line and "cand" not in status_line
    assert "- KV cache: unverified (configured q8_0)" in text
    assert "- Drafting: configured False, unverified" in text
    assert "- Identity: not verified" in text
    assert "ref" in text.splitlines()[0] and "cand" in text.splitlines()[0]
    assert (
        "Intervals are paired bootstrap over samples (seed 20261126); "
        "they do not cover prompt sensitivity or dataset choice." in text
    )
    assert "not adjusted for multiple comparisons" not in text
