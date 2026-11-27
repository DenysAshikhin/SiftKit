"""What an experiment will do, what each variant changes, and roughly how long it takes. No IO."""

from collections.abc import Mapping, Sequence
from typing import Annotated

from pydantic import AfterValidator, JsonValue, ValidationError

from local_evals.config import ConfigError, Strict, TaskCatalog, Variant
from local_evals.manifest import ResolvedManifest
from local_evals.records import SampleRecord
from local_evals.siftkit import RequestedSettings
from local_evals.stats import nearest_rank

# Preset fields the bench route never applies; a difference in them is not a variant difference.
REQUEST_LEVEL_FIELDS = frozenset(
    {
        "id",
        "label",
        "Temperature",
        "TopP",
        "TopK",
        "MinP",
        "PresencePenalty",
        "RepetitionPenalty",
        "Reasoning",
        "ReasoningEffort",
        "ReasoningContent",
        "PreserveThinking",
        "MaintainPerStepThinking",
        "ReasoningBudget",
        "ReasoningBudgetMessage",
        "StartupTimeoutMs",
        "HealthcheckTimeoutMs",
        "HealthcheckIntervalMs",
        "SleepIdleSeconds",
        "IdleAction",
        "CompactionReserveTokens",
    }
)
ASSUMED_BASIS = "assumed (configs/estimates.yaml)"
LOW_PERCENTILE = 0.1
HIGH_PERCENTILE = 0.9


def _low_not_above_high(bounds: tuple[float, float]) -> tuple[float, float]:
    low, high = bounds
    if low > high:
        raise ValueError(f"low {low} is above high {high}.")
    return bounds


Bounds = Annotated[tuple[float, float], AfterValidator(_low_not_above_high)]


class Estimates(Strict):
    """Stated assumptions for the time range, each a low and a high bound."""

    prompt_tokens_per_sample: Bounds
    prefill_tokens_per_second: Bounds
    decode_tokens_per_second: Bounds
    output_fraction: Bounds
    model_swap_seconds: Bounds


class FieldDiff(Strict):
    field: str
    reference: JsonValue
    variant: JsonValue


class VariantPlan(Strict):
    variant: Variant
    # Against the reference; empty for the reference itself.
    diffs: list[FieldDiff]
    # True when the diffs come from the server's resolved settings.
    resolved: bool
    # Samples sent at once: ParallelSlots of the resolved settings, else of the overrides, else 1.
    slots: int
    warnings: list[str]


class TaskPlan(Strict):
    key: str
    task: str
    samples: int | None
    max_tokens: int
    sandbox: bool
    judge: bool
    tools: bool
    dataset: str | None
    gated: bool


class ExperimentPlan(Strict):
    manifest_digest: str
    protocol_digest: str
    variants: list[VariantPlan]
    tasks: list[TaskPlan]
    model_swaps: int
    requests: int | None
    seconds_low: float | None
    seconds_high: float | None
    # "assumed (configs/estimates.yaml)", "measured from <run-id>" or a mix of both.
    time_basis: str
    datasets: list[str]
    warnings: list[str]


def diff_settings(reference: Mapping[str, JsonValue], variant: Mapping[str, JsonValue]) -> list[FieldDiff]:
    """Differing keys outside REQUEST_LEVEL_FIELDS, sorted by field name; an absent key reads as null."""
    keys = (reference.keys() | variant.keys()) - REQUEST_LEVEL_FIELDS
    return [
        FieldDiff(field=key, reference=reference.get(key), variant=variant.get(key))
        for key in sorted(keys)
        if reference.get(key) != variant.get(key)
    ]


def build_plan(
    manifest: ResolvedManifest,
    catalog: TaskCatalog,
    estimates: Estimates,
    *,
    resolved_settings: Mapping[str, Mapping[str, JsonValue]] | None,
    unloadable: Mapping[str, str],
    calibration: Sequence[SampleRecord] | None,
    calibration_run: str | None,
) -> ExperimentPlan:
    """The plan for a resolved manifest; resolved settings and calibration records come from the caller."""
    if (calibration is None) != (calibration_run is None):
        raise ConfigError("Calibration records and the calibration run id must be given together.")
    tasks = _task_plans(manifest, catalog)
    max_tokens = max((task.max_tokens for task in tasks), default=0)
    variants = [
        _variant_plan(manifest, variant, resolved_settings, unloadable, max_tokens)
        for variant in manifest.variants
    ]
    swaps = len(manifest.variants)
    counts = [task.samples for task in tasks]
    known = [count for count in counts if count is not None]
    complete = len(known) == len(counts)
    slots = [entry.slots for entry in variants]
    low, high, basis = _time_range(manifest, estimates, tasks, slots, calibration, calibration_run)
    warnings = [
        f"task {task.key} has no frozen sample manifest and no limit; request count and time are unknown"
        for task in tasks
        if task.samples is None
    ]
    if any(task.tools for task in tasks) and len({variant.tool_mode for variant in manifest.variants}) > 1:
        modes = ", ".join(f"{variant.id}: {variant.tool_mode}" for variant in manifest.variants)
        warnings.append(
            f"variants differ in tool_mode ({modes}); "
            "results of tasks that need tools are not comparable between them"
        )
    return ExperimentPlan(
        manifest_digest=manifest.digest(),
        protocol_digest=manifest.protocol_digest(),
        variants=variants,
        tasks=tasks,
        model_swaps=swaps,
        requests=swaps * manifest.repeats * sum(known) if complete else None,
        seconds_low=low + swaps * estimates.model_swap_seconds[0] if low is not None else None,
        seconds_high=high + swaps * estimates.model_swap_seconds[1] if high is not None else None,
        time_basis=basis,
        datasets=sorted({task.dataset for task in tasks if task.dataset is not None}),
        warnings=warnings,
    )


def _task_plans(manifest: ResolvedManifest, catalog: TaskCatalog) -> list[TaskPlan]:
    plans: list[TaskPlan] = []
    for entry in manifest.suite.tasks:
        spec = catalog.get(entry.task)
        plans.append(
            TaskPlan(
                key=entry.key,
                task=entry.task,
                samples=manifest.planned_samples(entry.key),
                max_tokens=entry.max_tokens,
                sandbox=spec.sandbox,
                judge=spec.judge,
                tools=spec.tools,
                dataset=spec.dataset,
                gated=spec.gated,
            )
        )
    return plans


def _with_variant_fields(settings: Mapping[str, JsonValue], variant: Variant) -> dict[str, JsonValue]:
    """Settings plus the variant's own fields, which no preset holds."""
    return {**settings, "tool_mode": variant.tool_mode, "swap": variant.swap}


def _variant_plan(
    manifest: ResolvedManifest,
    variant: Variant,
    resolved_settings: Mapping[str, Mapping[str, JsonValue]] | None,
    unloadable: Mapping[str, str],
    max_tokens: int,
) -> VariantPlan:
    reference = manifest.reference_variant
    is_reference = variant.id == reference.id
    warnings: list[str] = []
    resolved = resolved_settings is not None and variant.id not in unloadable
    settings = _known_settings(variant, resolved_settings if resolved else None)
    diffs: list[FieldDiff] = []
    if variant.id in unloadable:
        warnings.append(f"variant {variant.id} cannot be loaded: {unloadable[variant.id]}")
    elif not is_reference:
        if resolved_settings is not None:
            diffs = _resolved_diffs(resolved_settings, reference, variant)
        elif variant.preset != reference.preset:
            diffs = [FieldDiff(field="preset", reference=reference.preset, variant=variant.preset)]
            warnings.append(
                f"variant {variant.id} uses preset {variant.preset} unlike the reference's "
                f"{reference.preset}; the full difference is only known with --resolve"
            )
        else:
            diffs = diff_settings(
                _with_variant_fields(reference.overrides, reference),
                _with_variant_fields(variant.overrides, variant),
            )
        warnings.extend(_diff_warnings(manifest.changed_field, variant.id, diffs))
    if variant.swap == "manual":
        warnings.append(f"variant {variant.id} needs a manual backend change; the run pauses before it")
    slots = settings.slots()
    if settings.NumCtx is not None and slots > 1 and slots * max_tokens > settings.NumCtx:
        warnings.append(
            f"variant {variant.id}: {slots} concurrent samples of up to {max_tokens} output tokens "
            f"can exceed its context of {settings.NumCtx}; samples may wait for cache"
        )
    return VariantPlan(variant=variant, diffs=diffs, resolved=resolved, slots=slots, warnings=warnings)


def _resolved(
    resolved_settings: Mapping[str, Mapping[str, JsonValue]], variant_id: str
) -> Mapping[str, JsonValue]:
    """A variant's settings from the server. A variant it did not resolve is a caller error."""
    if variant_id not in resolved_settings:
        raise ConfigError(f"No resolved settings for variant {variant_id!r}.")
    return resolved_settings[variant_id]


def _known_settings(
    variant: Variant, resolved_settings: Mapping[str, Mapping[str, JsonValue]] | None
) -> RequestedSettings:
    """The server's settings when given, else the variant's overrides: what is known of its preset."""
    settings = variant.overrides if resolved_settings is None else _resolved(resolved_settings, variant.id)
    try:
        return RequestedSettings.model_validate(dict(settings))
    except ValidationError as error:
        raise ConfigError(f"Variant {variant.id!r} has settings that cannot be read: {error}") from error


def _resolved_diffs(
    resolved_settings: Mapping[str, Mapping[str, JsonValue]], reference: Variant, variant: Variant
) -> list[FieldDiff]:
    """Diffs over the server's settings."""
    return diff_settings(
        _with_variant_fields(_resolved(resolved_settings, reference.id), reference),
        _with_variant_fields(_resolved(resolved_settings, variant.id), variant),
    )


def _diff_warnings(changed_field: str | None, variant_id: str, diffs: list[FieldDiff]) -> list[str]:
    names = [diff.field for diff in diffs]
    warnings: list[str] = []
    if not diffs:
        warnings.append(f"variant {variant_id} is identical to the reference")
    if len(diffs) > 1:
        warnings.append(
            f"variant {variant_id} differs from the reference in {len(diffs)} fields: {', '.join(names)}"
        )
    if changed_field is not None and set(names) != {changed_field}:
        warnings.append(f"declared changed_field {changed_field}, actual differences: {', '.join(names)}")
    return warnings


def _time_range(
    manifest: ResolvedManifest,
    estimates: Estimates,
    tasks: list[TaskPlan],
    slots: Sequence[int],
    calibration: Sequence[SampleRecord] | None,
    calibration_run: str | None,
) -> tuple[float | None, float | None, str]:
    """Seconds over variants, tasks, repeats (no swaps; None unless every count is known) and the basis.
    A variant's per-sample time is divided by its slots, the samples it runs at once."""
    known = all(task.samples is not None for task in tasks)
    variant_share = sum(1 / count for count in slots)
    low_total = 0.0
    high_total = 0.0
    measured = 0
    for task in tasks:
        low, high = _assumed_per_sample(estimates, task.max_tokens)
        seconds = (
            []
            if calibration is None
            else sorted(
                record.total_seconds
                for record in calibration
                if record.task_key == task.key and record.total_seconds is not None
            )
        )
        if seconds:
            measured += 1
            low, high = nearest_rank(seconds, LOW_PERCENTILE), nearest_rank(seconds, HIGH_PERCENTILE)
        if task.samples is not None:
            passes = variant_share * manifest.repeats * task.samples
            low_total += passes * low
            high_total += passes * high
    if measured == 0:
        basis = ASSUMED_BASIS
    elif measured == len(tasks):
        basis = f"measured from {calibration_run}"
    else:
        basis = f"mixed (measured from {calibration_run}, {ASSUMED_BASIS} for the rest)"
    return (low_total, high_total, basis) if known else (None, None, basis)


def _assumed_per_sample(estimates: Estimates, max_tokens: int) -> tuple[float, float]:
    prompt_low, prompt_high = estimates.prompt_tokens_per_sample
    prefill_low, prefill_high = estimates.prefill_tokens_per_second
    decode_low, decode_high = estimates.decode_tokens_per_second
    fraction_low, fraction_high = estimates.output_fraction
    return (
        prompt_low / prefill_high + max_tokens * fraction_low / decode_high,
        prompt_high / prefill_low + max_tokens * fraction_high / decode_low,
    )
