"""Per-run report: one section per variant, then the reference compared with each other variant.
Accuracy is reported over completed samples and, conservatively, over all planned ones."""

import csv
import io
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from pydantic import JsonValue, TypeAdapter

from local_evals.compare import (
    CompareError,
    VariantData,
    compare_variants,
    load_variant,
    planned_by_task,
    render_comparison,
)
from local_evals.config import Variant
from local_evals.environment import Environment, VariantEnvironment
from local_evals.formatting import display_value, identity_lines, percent
from local_evals.manifest import ResolvedManifest
from local_evals.records import MODEL_OUTCOMES, STATUS_ORDER, RunIssue, SampleRecord, SampleStatus
from local_evals.runstore import RunStore, RunStoreError, VariantState


@dataclass(frozen=True)
class TaskSummary:
    # The suite entry's key.
    task_key: str
    planned: int
    # Samples with a model outcome: correct, incorrect, invalid_format or truncated.
    completed: int
    correct: int
    accuracy_completed: float | None
    accuracy_planned: float | None
    counts: Mapping[SampleStatus, int]
    reloaded: bool


@dataclass(frozen=True)
class VariantReport:
    """What one variant's section of the report shows."""

    variant: Variant
    state: VariantState | None
    environment: VariantEnvironment | None
    summaries: Sequence[TaskSummary]


SUMMARIES = TypeAdapter(list[TaskSummary])


def summarize(records: Sequence[SampleRecord], planned: Mapping[str, int]) -> list[TaskSummary]:
    """One summary per planned key in its order, then any other key the records hold, sorted."""
    summaries: list[TaskSummary] = []
    unplanned = sorted({record.task_key for record in records} - planned.keys())
    for task in [*planned, *unplanned]:
        rows = [record for record in records if record.task_key == task]
        counts = Counter(record.status for record in rows)
        completed = sum(counts[status] for status in MODEL_OUTCOMES)
        correct = counts["correct"]
        total = planned.get(task, len(rows))
        summaries.append(
            TaskSummary(
                task_key=task,
                planned=total,
                completed=completed,
                correct=correct,
                accuracy_completed=correct / completed if completed else None,
                accuracy_planned=correct / total if total else None,
                counts={status: counts[status] for status in STATUS_ORDER},
                reloaded=any(record.generation_start != record.generation_end for record in rows),
            )
        )
    return summaries


def variant_pairs(store: RunStore) -> list[tuple[VariantData, VariantData]]:
    """The run's reference paired with each other variant, in run order."""
    manifest = store.manifest()
    root = store.directory.parent
    reference = load_variant(root, f"{store.run_id}:{manifest.reference}")
    return [(reference, load_variant(root, f"{store.run_id}:{v.id}")) for v in manifest.run_order()[1:]]


def write_run_report(store: RunStore) -> None:
    """Writes summary.json, report.md and report.csv from what the run directory holds."""
    manifest = store.manifest()
    records = store.samples()
    sections = [_variant_report(store, manifest, variant, records) for variant in manifest.run_order()]
    variants: dict[str, JsonValue] = {
        section.variant.id: {
            "state": section.state.model_dump(mode="json") if section.state is not None else None,
            "tasks": SUMMARIES.dump_python(list(section.summaries), mode="json"),
        }
        for section in sections
    }
    store.write_json("summary.json", {"variants": variants})
    store.write_text(
        "report.md",
        render_markdown(
            manifest,
            store.environment(),
            sections,
            run_id=store.run_id,
            issues=store.issues(),
            comparisons=_comparisons(store),
        ),
    )
    store.write_text("report.csv", render_csv(sections))


def _variant_report(
    store: RunStore, manifest: ResolvedManifest, variant: Variant, records: Sequence[SampleRecord]
) -> VariantReport:
    state = store.variant_state(variant.id)
    environment = store.variant_environment(variant.id)
    if environment is None and state is not None and state.status == "completed":
        raise RunStoreError(f"Variant {variant.id!r} has no recorded environment in {store.directory}.")
    rows = [record for record in records if record.variant_id == variant.id]
    summaries = summarize(rows, planned_by_task(manifest, rows))
    return VariantReport(variant=variant, state=state, environment=environment, summaries=summaries)


def _comparisons(store: RunStore) -> list[str]:
    """The comparison of the reference with each other variant, or why the two cannot be compared."""
    texts: list[str] = []
    for reference, candidate in variant_pairs(store):
        try:
            rows = compare_variants(reference, candidate, metric=None)
        except CompareError as error:
            texts.append(f"{error}\n")
            continue
        texts.append(render_comparison(reference, candidate, rows))
    return texts


def _not_captured(unavailable: Mapping[str, str]) -> list[str]:
    if not unavailable:
        return []
    entries = "; ".join(f"{name} ({reason})" for name, reason in sorted(unavailable.items()))
    return [f"- Environment not captured: {entries}"]


def _overrides(variant: Variant) -> str:
    if not variant.overrides:
        return "none"
    return ", ".join(f"{name}={display_value(value)}" for name, value in sorted(variant.overrides.items()))


def _state(state: VariantState | None) -> str:
    if state is None:
        return "not started"
    return state.status if state.detail is None else f"{state.status} - {state.detail}"


def _section(section: VariantReport, reference: str) -> list[str]:
    variant = section.variant
    role = " (reference)" if variant.id == reference else ""
    identity = section.environment.identity if section.environment is not None else None
    unavailable = section.environment.unavailable if section.environment is not None else {}
    lines = [
        f"## Variant {display_value(variant.id)}{role}",
        "",
        f"- Preset: {display_value(variant.preset)}",
        f"- Overrides: {_overrides(variant)}",
        f"- State: {_state(section.state)}",
        *identity_lines(identity),
        *_not_captured(unavailable),
    ]
    reloaded = [summary.task_key for summary in section.summaries if summary.reloaded]
    if reloaded:
        lines.append(f"- Model reloaded during: {', '.join(reloaded)}")
    lines += [
        "",
        "| Task | Planned | Completed | Correct | Accuracy (completed) | "
        "Accuracy (planned) | Invalid format | Truncated | Input too long | "
        "Timeout | Infra error |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for summary in section.summaries:
        counts = summary.counts
        lines.append(
            f"| {summary.task_key} | {summary.planned} | {summary.completed} | {summary.correct} | "
            f"{percent(summary.accuracy_completed)} | {percent(summary.accuracy_planned)} | "
            f"{counts['invalid_format']} | {counts['truncated']} | {counts['input_too_long']} | "
            f"{counts['timeout']} | {counts['infra_error']} |"
        )
    return [*lines, ""]


def render_markdown(
    manifest: ResolvedManifest,
    environment: Environment,
    sections: Sequence[VariantReport],
    *,
    run_id: str,
    issues: Sequence[RunIssue],
    comparisons: Sequence[str],
) -> str:
    lines = [f"# Run {run_id}", ""]
    if environment.mocked:
        lines += ["**MOCKED RUN: no model was called. These numbers say nothing about any model.**", ""]
    lines += [
        f"- {manifest.kind.capitalize()}: {manifest.name}",
        f"- Generation profile: {manifest.generation.name}",
        f"- Manifest digest: {manifest.digest()}",
        *_not_captured(environment.unavailable),
        "",
    ]
    for section in sections:
        lines += _section(section, manifest.reference)
    if issues:
        lines += ["## Tasks that did not produce samples", ""]
        for issue in issues:
            scope = f"{issue.variant}/{issue.task}" if issue.task is not None else issue.variant
            lines.append(f"- {scope}: {issue.category} - {issue.detail}")
        lines.append("")
    lines += [
        "Accuracy (completed) excludes operational failures. Accuracy (planned) counts every planned "
        "sample that is not correct as a miss.",
    ]
    text = "\n".join(lines) + "\n"
    return "\n".join([text, *comparisons]) if comparisons else text


def render_csv(sections: Sequence[VariantReport]) -> str:
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(
        [
            "variant",
            "task",
            "planned",
            "completed",
            "accuracy_completed",
            "accuracy_planned",
            *STATUS_ORDER,
            "reloaded",
        ]
    )
    for section in sections:
        for summary in section.summaries:
            writer.writerow(
                [
                    section.variant.id,
                    summary.task_key,
                    summary.planned,
                    summary.completed,
                    "" if summary.accuracy_completed is None else summary.accuracy_completed,
                    "" if summary.accuracy_planned is None else summary.accuracy_planned,
                    *(summary.counts[status] for status in STATUS_ORDER),
                    summary.reloaded,
                ]
            )
    return buffer.getvalue()
