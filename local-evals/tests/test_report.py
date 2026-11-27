import json
from collections.abc import Sequence
from pathlib import Path

from local_evals.compare import planned_by_task
from local_evals.config import SuiteTask, Variant
from local_evals.environment import Environment, VariantEnvironment
from local_evals.manifest import ResolvedManifest
from local_evals.records import RunIssue
from local_evals.report import (
    TaskSummary,
    VariantReport,
    render_csv,
    render_markdown,
    summarize,
    write_run_report,
)
from local_evals.runstore import VariantState
from tests.run_setup import COMPLETED, IDENTITY, experiment, sample_record, suite_run, variant_environment
from tests.test_compare import store_run

RECORDS = [
    sample_record("1", "correct", task="task/a"),
    sample_record("2", "incorrect", task="task/a"),
    sample_record("3", "invalid_format", task="task/a"),
    sample_record("4", "infra_error", task="task/a"),
    sample_record("5", "correct", task="task/b", generation_end=2),
]
PLANNED = {"task/a": 5, "task/b": 1}
SUITE = suite_run(SuiteTask(task="task/a", max_tokens=64))
PRESET_A = SUITE.reference_variant


def test_summary_separates_model_outcomes_from_operational_ones() -> None:
    by_task = {summary.task_key: summary for summary in summarize(RECORDS, PLANNED)}
    a = by_task["task/a"]
    assert (a.planned, a.completed, a.correct) == (5, 3, 1)
    assert a.accuracy_completed == 1 / 3 and a.accuracy_planned == 1 / 5
    assert a.counts["infra_error"] == 1 and a.reloaded is False
    b = by_task["task/b"]
    assert b.accuracy_completed == 1.0 and b.reloaded is True


def test_entries_of_one_task_summarize_into_separate_rows() -> None:
    rows = [
        sample_record("1", "correct", task="task/a", key="a-easy"),
        sample_record("1", "incorrect", task="task/a", key="a-hard"),
        sample_record("2", "correct", task="task/a", key="a-hard"),
    ]
    by_key = {summary.task_key: summary for summary in summarize(rows, {"a-easy": 1, "a-hard": 2})}
    assert set(by_key) == {"a-easy", "a-hard"}
    assert (by_key["a-easy"].completed, by_key["a-easy"].correct) == (1, 1)
    assert (by_key["a-hard"].completed, by_key["a-hard"].correct) == (2, 1)


def test_a_task_with_no_completed_samples_reports_no_accuracy() -> None:
    summary = summarize([sample_record("1", "infra_error", task="task/a")], {"task/a": 2})[0]
    assert summary.accuracy_completed is None and summary.accuracy_planned == 0.0


def test_planned_counts_use_the_frozen_manifest_the_limit_or_the_records_times_repeats() -> None:
    frozen = experiment(repeats=2, ids={"t1": ["a", "b", "c"], "t2": ["a"]})
    assert planned_by_task(frozen, []) == {"t1": 6, "t2": 2}
    limited = suite_run(SuiteTask(task="t1", limit=5, max_tokens=64))
    assert planned_by_task(limited, []) == {"t1": 5}
    unlimited = suite_run(SuiteTask(task="t1", max_tokens=64))
    seen = [sample_record("a", "correct"), sample_record("b", "incorrect"), sample_record("a", "timeout")]
    assert planned_by_task(unlimited, seen) == {"t1": 2}
    assert planned_by_task(unlimited, []) == {"t1": 0}


def make_environment(mocked: bool, unavailable: dict[str, str] | None = None) -> Environment:
    return Environment(
        started_at_utc="2026-11-26T12:00:00Z",
        os="Windows-11",
        cpu=None,
        python="3.14.0",
        gpu=None,
        packages={},
        siftkit=None,
        unavailable=unavailable or {},
        scrubbed_env=[],
        mocked=mocked,
    )


def section(
    environment: VariantEnvironment | None,
    summaries: Sequence[TaskSummary] = (),
    *,
    variant: Variant = PRESET_A,
    state: VariantState | None = COMPLETED,
) -> VariantReport:
    return VariantReport(variant=variant, state=state, environment=environment, summaries=summaries)


def markdown(
    environment: Environment,
    sections: Sequence[VariantReport],
    *,
    manifest: ResolvedManifest = SUITE,
    issues: Sequence[RunIssue] = (),
    comparisons: Sequence[str] = (),
) -> str:
    return render_markdown(
        manifest, environment, sections, run_id="run-1", issues=issues, comparisons=comparisons
    )


def test_markdown_states_identity_verification_and_mock_status() -> None:
    text = markdown(
        make_environment(mocked=False), [section(variant_environment(IDENTITY), summarize(RECORDS, PLANNED))]
    )
    assert text.startswith("# Run run-1\n")
    assert f"- Suite: {SUITE.name}" in text and "- Generation profile: fixed-v1" in text
    assert f"- Manifest digest: {SUITE.digest()}" in text
    assert "## Variant preset-a (reference)" in text and "- Preset: preset-a" in text
    assert "- Overrides: none" in text and "- State: completed" in text
    assert "| task/a | 5 | 3 | 1 | 33.3% | 20.0% |" in text
    assert "- KV cache: unverified (configured q8_0)" in text
    assert "- Context: 32000 (verified)" in text
    assert "- Drafting: configured False, unverified" in text
    assert "- Model reloaded during: task/b" in text
    assert "MOCKED" not in text
    assert "Tasks that did not produce samples" not in text

    mocked = markdown(make_environment(mocked=True), [section(variant_environment(None))])
    assert "MOCKED RUN" in mocked and "no model was called" in mocked
    assert "- Identity: not verified" in mocked
    assert "Environment not captured" not in mocked


def test_two_variants_render_two_sections_in_run_order_and_the_comparisons_last() -> None:
    manifest = experiment()
    reference, candidate = manifest.variants
    path = {"ModelPath": "C:\\models\\served-model", "NumCtx": 32768}
    infeasible = VariantState(status="infeasible", detail="the preset could not be loaded")
    text = markdown(
        make_environment(mocked=True),
        [
            section(variant_environment(IDENTITY), variant=reference),
            section(None, variant=candidate.model_copy(update={"overrides": path}), state=infeasible),
        ],
        manifest=manifest,
        comparisons=["## ref (reference) vs cand (candidate)\n"],
    )
    assert text.count("MOCKED RUN") == 1 and text.index("MOCKED RUN") < text.index("## Variant")
    assert "- Experiment: exp-1" in text
    first, second = text.index("## Variant ref (reference)"), text.index("## Variant cand\n")
    assert first < second < text.index("## ref (reference) vs cand (candidate)")
    assert "- Overrides: ModelPath=served-model, NumCtx=32768" in text
    assert "- State: infeasible - the preset could not be loaded" in text
    assert "- Identity: not verified" in text[second:]


def test_markdown_lists_environment_fields_that_could_not_be_captured() -> None:
    text = markdown(
        make_environment(mocked=True, unavailable={"gpu": "nvidia-smi could not be started: x"}),
        [section(variant_environment(None))],
    )
    assert "- Environment not captured: gpu (nvidia-smi could not be started: x)" in text

    two = markdown(
        make_environment(
            mocked=True,
            unavailable={
                "siftkit": "git exited with code 128",
                "gpu": "nvidia-smi could not be started: x",
            },
        ),
        [section(variant_environment(None))],
    )
    assert (
        "- Environment not captured: gpu (nvidia-smi could not be started: x); "
        "siftkit (git exited with code 128)" in two
    )


def test_markdown_lists_the_variant_environment_fields_that_could_not_be_captured() -> None:
    text = markdown(
        make_environment(mocked=True),
        [
            section(
                variant_environment(None, unavailable={"model_files": "model directory does not exist: X"})
            )
        ],
    )
    assert "- Environment not captured: model_files (model directory does not exist: X)" in text

    both = markdown(
        make_environment(mocked=True, unavailable={"siftkit": "git exited with code 128"}),
        [section(variant_environment(None, unavailable={"tabbyapi": "git exited with code 128"}))],
    )
    host, variant = both.index("siftkit (git"), both.index("tabbyapi (git")
    assert host < both.index("## Variant") < variant


def test_markdown_omits_the_not_captured_line_when_everything_was_captured() -> None:
    text = markdown(make_environment(mocked=False), [section(variant_environment(IDENTITY))])
    assert "Environment not captured" not in text


def test_markdown_lists_tasks_that_did_not_produce_samples() -> None:
    issue = RunIssue(
        variant="preset-a",
        task="task/a",
        category="infra_error",
        detail="EvaluatorError: inspect wrote no log",
    )
    text = markdown(
        make_environment(mocked=False),
        [section(variant_environment(None), summarize(RECORDS, PLANNED))],
        issues=[issue],
    )
    assert "## Tasks that did not produce samples" in text
    assert "- preset-a/task/a: infra_error - EvaluatorError: inspect wrote no log" in text


def test_an_issue_about_a_whole_variant_renders_under_the_variant() -> None:
    issue = RunIssue(
        variant="preset-b", task=None, category="unavailable", detail="the preset could not be loaded"
    )
    text = markdown(make_environment(mocked=False), [section(variant_environment(None))], issues=[issue])
    assert "## Tasks that did not produce samples" in text
    assert "- preset-b: unavailable - the preset could not be loaded" in text


def test_csv_has_a_variant_column_and_one_row_per_variant_and_task() -> None:
    one = summarize([sample_record("1", "infra_error", task="task/a")], {"task/a": 2})
    reference, candidate = experiment().variants
    lines = render_csv([section(None, one, variant=reference), section(None, one, variant=candidate)])
    rows = lines.strip().splitlines()
    header = rows[0].split(",")
    assert header[:7] == [
        "variant",
        "task",
        "planned",
        "completed",
        "accuracy_completed",
        "accuracy_planned",
        "correct",
    ]
    assert len(header) == len(set(header))
    assert rows[1].startswith("ref,task/a,2,0,,0.0,0,") and rows[2].startswith("cand,task/a,2,0,,0.0,0,")


def test_write_run_report_summarizes_each_variant_and_compares_or_says_why_not(tmp_path: Path) -> None:
    ids = {"t1": ["a", "b"]}
    records = [
        sample_record("a", "correct", variant="ref"),
        sample_record("b", "incorrect", variant="ref"),
        sample_record("a", "correct", variant="cand"),
        sample_record("b", "correct", variant="cand"),
    ]
    environments = {"ref": variant_environment(IDENTITY), "cand": variant_environment(None)}
    store = store_run(tmp_path, experiment(ids=ids), records, environments=environments)
    store.write_environment(make_environment(mocked=False))
    write_run_report(store)

    summary = json.loads((store.directory / "summary.json").read_text(encoding="utf-8"))
    assert set(summary["variants"]) == {"ref", "cand"}
    assert summary["variants"]["cand"]["state"] == {"detail": None, "status": "completed"}
    assert [task["task_key"] for task in summary["variants"]["cand"]["tasks"]] == ["t1"]
    assert summary["variants"]["ref"]["tasks"][0]["correct"] == 1

    text = (store.directory / "report.md").read_text(encoding="utf-8")
    assert "## Variant ref (reference)" in text and "## Variant cand" in text
    assert "| t1 | 2 | 2 | 1 | 50.0% | 50.0% |" in text and "| t1 | 2 | 2 | 2 | 100.0% | 100.0% |" in text
    assert "## ref (reference) vs cand (candidate)" in text and "+50.0" in text
    csv = (store.directory / "report.csv").read_text(encoding="utf-8").splitlines()
    assert [row.split(",")[0] for row in csv] == ["variant", "ref", "cand"]

    drifted = [*records[:3], sample_record("b", "correct", variant="cand", content="changed")]
    other = store_run(tmp_path, experiment(ids=ids), drifted, environments=environments)
    other.write_environment(make_environment(mocked=False))
    write_run_report(other)
    text = (other.directory / "report.md").read_text(encoding="utf-8")
    assert "Cannot compare" in text and "content_hash differs" in text
    assert "| t1 | 2 | 2 | 2 | 100.0% | 100.0% |" in text
