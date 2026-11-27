"""Paired comparison of two variants on identical samples, refused when the two are not comparable."""

from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from local_evals.config import Variant
from local_evals.environment import VariantEnvironment
from local_evals.formatting import identity_lines, percent
from local_evals.manifest import ResolvedManifest
from local_evals.records import MODEL_OUTCOMES, STATUS_ORDER, SampleRecord, SampleStatus
from local_evals.runstore import RunStore, VariantState
from local_evals.stats import Interval, mcnemar_exact, paired_bootstrap, wilson_interval

BOOTSTRAP_SEED = 20261126
NO_FIT = "no sample fit the context"

# (sample id, repeat) -> the compared value of a pair with a model outcome.
Scores = dict[tuple[str, int], float]


class CompareError(Exception):
    """The two sides cannot be compared; the message lists every reason found."""


@dataclass(frozen=True)
class VariantData:
    run_id: str
    variant: Variant
    manifest: ResolvedManifest
    records: Sequence[SampleRecord]
    environment: VariantEnvironment | None
    state: VariantState | None
    # Task key -> the (sample, repeat) pairs the entry plans.
    planned: Mapping[str, int]


@dataclass(frozen=True)
class SideSummary:
    planned: int
    completed: int
    # Mean score over the side's completed pairs.
    correct_mean: float | None
    accuracy_planned: float | None
    # Wilson interval on the completed pairs; binary scores only.
    interval: Interval | None
    counts: Mapping[SampleStatus, int]


@dataclass(frozen=True)
class TaskComparison:
    # The suite entry's key.
    task: str
    # The named metric, else the one the records' score was read from; None without any record.
    metric: str | None
    binary: bool
    reference: SideSummary
    candidate: SideSummary
    matched_samples: int
    # Candidate minus reference over matched samples, in score units.
    delta: float | None
    delta_interval: Interval | None
    wins: int
    losses: int
    ties: int
    # Exact McNemar on matched samples (a sign test when repeats are averaged); binary scores only.
    p_value: float | None
    # Why the row cannot be compared; when set, delta and tests are None.
    infeasible: str | None


def load_variant(runs_root: Path, reference: str) -> VariantData:
    """Reads `<run-id>` (a run with one variant) or `<run-id>:<variant-id>` through its RunStore."""
    run_id, _, variant_id = reference.partition(":")
    store = RunStore.open(runs_root, run_id)
    manifest = store.manifest()
    ids = [variant.id for variant in manifest.variants]
    if not variant_id:
        if len(ids) != 1:
            raise CompareError(
                f"Run {run_id!r} has variants {', '.join(ids)}; name one as {run_id}:<variant-id>."
            )
        variant_id = ids[0]
    if variant_id not in ids:
        raise CompareError(
            f"Run {run_id!r} has no variant {variant_id!r}; its variants are {', '.join(ids)}."
        )
    records = [record for record in store.samples() if record.variant_id == variant_id]
    return VariantData(
        run_id=run_id,
        variant=manifest.variant(variant_id),
        manifest=manifest,
        records=records,
        environment=store.variant_environment(variant_id),
        state=store.variant_state(variant_id),
        planned=planned_by_task(manifest, records),
    )


def planned_by_task(manifest: ResolvedManifest, records: Sequence[SampleRecord]) -> dict[str, int]:
    """Per suite entry, the pairs it plans; with no frozen ids or limit, those its records hold."""
    return {
        entry.key: manifest.planned_pairs(
            entry.key, len({record.sample_id for record in records if record.task_key == entry.key})
        )
        for entry in manifest.suite.tasks
    }


def check_compatible(reference: VariantData, candidate: VariantData) -> None:
    """Raises one CompareError listing every reason the two sides cannot be paired."""
    reasons = _protocol_differences(reference.manifest, candidate.manifest)
    for key in sorted({r.task_key for r in reference.records} & {r.task_key for r in candidate.records}):
        reasons += _task_differences(key, _rows(reference, key), _rows(candidate, key))
    if reference.run_id == candidate.run_id and reference.variant.id == candidate.variant.id:
        reasons.append(
            f"both sides are variant {reference.variant.id!r} of run {reference.run_id!r} (itself)"
        )
    if reasons:
        listed = "\n".join(f"- {reason}" for reason in reasons)
        raise CompareError(f"Cannot compare {_label(reference)} with {_label(candidate)}:\n{listed}")


def compare_variants(
    reference: VariantData, candidate: VariantData, *, metric: str | None
) -> list[TaskComparison]:
    """One row per suite entry; a named metric skips entries whose records do not have it."""
    check_compatible(reference, candidate)
    rows: list[TaskComparison] = []
    for entry in reference.manifest.suite.tasks:
        ref_rows, cand_rows = _rows(reference, entry.key), _rows(candidate, entry.key)
        if metric is not None and not any(metric in record.metrics for record in [*ref_rows, *cand_rows]):
            continue
        rows.append(_compare_task(entry.key, metric, reference, candidate, ref_rows, cand_rows))
    return rows


def render_comparison(reference: VariantData, candidate: VariantData, rows: Sequence[TaskComparison]) -> str:
    lines = [f"## {reference.variant.id} (reference) vs {candidate.variant.id} (candidate)", ""]
    for label, data in (("Reference", reference), ("Candidate", candidate)):
        identity = data.environment.identity if data.environment is not None else None
        lines += [
            f"### {label}: {data.variant.id} (run {data.run_id}, preset {data.variant.preset})",
            *identity_lines(identity),
            "",
        ]
    if not rows:
        return "\n".join([*lines, "No task to compare."]) + "\n"
    lines += [
        "| Task | Metric | n planned | n matched | Reference | Candidate | Δ | 95% CI | W/L/T | p |",
        "|---|---|---|---|---|---|---|---|---|---|",
        *(_table_row(row) for row in rows),
        "",
    ]
    lines += [f"- {row.task}: infeasible - {row.infeasible}" for row in rows if row.infeasible is not None]
    for label, data, sides in (
        ("Reference", reference, [(row.task, row.reference) for row in rows]),
        ("Candidate", candidate, [(row.task, row.candidate) for row in rows]),
    ):
        for task, summary in sides:
            counts = [f"{s} {n}" for s, n in summary.counts.items() if s not in MODEL_OUTCOMES and n]
            if counts:
                lines.append(f"- {label} {data.variant.id}, {task}: {', '.join(counts)}")
    repeats = reference.manifest.repeats
    lines += [
        "",
        "Δ is in percentage points for binary metrics and in score units otherwise.",
        f"With {repeats} repeats averaged per sample, p is an exact sign test on samples."
        if repeats > 1
        else "p is an exact McNemar test on matched samples.",
        f"Intervals are paired bootstrap over samples (seed {BOOTSTRAP_SEED}); "
        "they do not cover prompt sensitivity or dataset choice.",
    ]
    if len(rows) > 1:
        lines.append("p-values are not adjusted for multiple comparisons.")
    return "\n".join(lines) + "\n"


def _label(data: VariantData) -> str:
    return f"{data.run_id}:{data.variant.id}"


def _rows(data: VariantData, key: str) -> list[SampleRecord]:
    return [record for record in data.records if record.task_key == key]


def _protocol_differences(reference: ResolvedManifest, candidate: ResolvedManifest) -> list[str]:
    """Names which of generation, suite, repeats or sample manifests differs."""
    if reference.protocol_digest() == candidate.protocol_digest():
        return []
    parts: list[str] = []
    if reference.generation != candidate.generation:
        parts.append(f"generation profile ({reference.generation.name} vs {candidate.generation.name})")
    if reference.suite != candidate.suite:
        parts.append(f"suite ({reference.suite.name} vs {candidate.suite.name})")
    if reference.repeats != candidate.repeats:
        parts.append(f"repeats ({reference.repeats} vs {candidate.repeats})")
    keys = {*reference.sample_manifests, *candidate.sample_manifests}
    changed = sorted(
        key for key in keys if reference.sample_manifests.get(key) != candidate.sample_manifests.get(key)
    )
    if changed:
        parts.append(f"sample manifests ({', '.join(changed)})")
    return [f"the protocol differs in {'; '.join(parts)}"]


def _task_differences(
    key: str, reference: Sequence[SampleRecord], candidate: Sequence[SampleRecord]
) -> list[str]:
    """Task identity per entry, and content hashes per sample id present on both sides."""
    reasons: list[str] = []
    fields: list[tuple[str, set[str | None], set[str | None]]] = [
        ("task", {r.task for r in reference}, {r.task for r in candidate}),
        ("evaluator", {r.evaluator for r in reference}, {r.evaluator for r in candidate}),
        ("task_version", {r.task_version for r in reference}, {r.task_version for r in candidate}),
        ("scorer", {r.scorer for r in reference}, {r.scorer for r in candidate}),
        ("score_metric", {r.score_metric for r in reference}, {r.score_metric for r in candidate}),
    ]
    for name, ref_values, cand_values in fields:
        if ref_values != cand_values:
            reasons.append(f"task {key!r}: {name} differs ({_values(ref_values)} vs {_values(cand_values)})")
    ref_hashes, cand_hashes = _hashes(reference), _hashes(candidate)
    for sample_id in sorted(ref_hashes.keys() & cand_hashes.keys()):
        if ref_hashes[sample_id] != cand_hashes[sample_id]:
            reasons.append(f"task {key!r} sample {sample_id!r}: content_hash differs")
    return reasons


def _values(values: Iterable[str | None]) -> str:
    return ", ".join(sorted(repr(value) for value in values))


def _hashes(records: Sequence[SampleRecord]) -> dict[str, set[str]]:
    hashes: dict[str, set[str]] = {}
    for record in records:
        hashes.setdefault(record.sample_id, set()).add(record.content_hash)
    return hashes


def _scores(records: Sequence[SampleRecord], metric: str | None) -> Scores:
    """Pairs with a model outcome and a value: the score, or the named metric."""
    scores: Scores = {}
    for record in records:
        value = record.score if metric is None else record.metrics.get(metric)
        if record.status in MODEL_OUTCOMES and value is not None:
            scores[(record.sample_id, record.repeat)] = value
    return scores


def _side(records: Sequence[SampleRecord], scores: Scores, planned: int, binary: bool) -> SideSummary:
    counts = Counter(record.status for record in records)
    completed = len(scores)
    successes = sum(1 for value in scores.values() if value == 1.0)
    return SideSummary(
        planned=planned,
        completed=completed,
        correct_mean=sum(scores.values()) / completed if completed else None,
        accuracy_planned=counts["correct"] / planned if planned else None,
        interval=wilson_interval(successes, completed) if binary else None,
        counts={status: counts[status] for status in STATUS_ORDER},
    )


def _infeasible(candidate: VariantData, sides: Sequence[SideSummary]) -> str | None:
    state = candidate.state
    if state is not None and state.status == "infeasible":
        detail = state.detail if state.detail is not None else "no reason recorded"
        return f"candidate variant {candidate.variant.id!r} is infeasible: {detail}"
    if any(side.planned and side.counts["input_too_long"] == side.planned for side in sides):
        return NO_FIT
    return None


def _compare_task(
    key: str,
    metric: str | None,
    reference: VariantData,
    candidate: VariantData,
    ref_rows: Sequence[SampleRecord],
    cand_rows: Sequence[SampleRecord],
) -> TaskComparison:
    ref_scores, cand_scores = _scores(ref_rows, metric), _scores(cand_rows, metric)
    binary = all(value in (0.0, 1.0) for value in [*ref_scores.values(), *cand_scores.values()])
    ref_side = _side(ref_rows, ref_scores, reference.planned[key], binary)
    cand_side = _side(cand_rows, cand_scores, candidate.planned[key], binary)
    recorded = next(
        (record.score_metric for record in [*ref_rows, *cand_rows] if record.score_metric is not None), None
    )
    infeasible = _infeasible(candidate, [ref_side, cand_side])
    clusters: dict[str, list[float]] = {}
    if infeasible is None:
        for pair in sorted(ref_scores.keys() & cand_scores.keys()):
            clusters.setdefault(pair[0], []).append(cand_scores[pair] - ref_scores[pair])
    deltas = [sum(values) / len(values) for values in clusters.values()]
    wins = sum(1 for delta in deltas if delta > 0)
    losses = sum(1 for delta in deltas if delta < 0)
    return TaskComparison(
        task=key,
        metric=metric if metric is not None else recorded,
        binary=binary,
        reference=ref_side,
        candidate=cand_side,
        matched_samples=len(deltas),
        delta=sum(deltas) / len(deltas) if deltas else None,
        delta_interval=paired_bootstrap(deltas, seed=BOOTSTRAP_SEED),
        wins=wins,
        losses=losses,
        ties=len(deltas) - wins - losses,
        p_value=mcnemar_exact(wins, losses) if binary and deltas else None,
        infeasible=infeasible,
    )


def _table_row(row: TaskComparison) -> str:
    scale, places = (100.0, 1) if row.binary else (1.0, 3)
    planned = (
        f"{row.reference.planned}"
        if row.reference.planned == row.candidate.planned
        else f"{row.reference.planned}/{row.candidate.planned}"
    )
    delta = "n/a" if row.delta is None else f"{row.delta * scale:+.{places}f}"
    interval = row.delta_interval
    ci = (
        "n/a"
        if interval is None
        else f"[{interval.low * scale:+.{places}f}, {interval.high * scale:+.{places}f}]"
    )
    record = "n/a" if row.infeasible is not None else f"{row.wins}/{row.losses}/{row.ties}"
    p_value = "n/a" if row.p_value is None else f"{row.p_value:.4f}"
    metric = "n/a" if row.metric is None else row.metric
    return (
        f"| {row.task} | {metric} | {planned} | {row.matched_samples} | "
        f"{_mean(row.reference, row.binary)} | {_mean(row.candidate, row.binary)} | "
        f"{delta} | {ci} | {record} | {p_value} |"
    )


def _mean(side: SideSummary, binary: bool) -> str:
    if binary:
        return percent(side.correct_mean)
    return "n/a" if side.correct_mean is None else f"{side.correct_mean:.3f}"
