"""Runs a manifest's variants one at a time; each (variant, task, repeat) unit is written whole."""

import os
import shutil
import time
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from local_evals.config import GenerationProfile, SuiteTask, TaskCatalog, Variant
from local_evals.environment import VariantEnvironment, collect_host, collect_variant
from local_evals.evaluators.base import (
    Evaluator,
    EvaluatorError,
    LiveModel,
    MockModel,
    ModelRef,
    TaskRunRequest,
)
from local_evals.guard import scrub_cloud_keys
from local_evals.manifest import ResolvedManifest
from local_evals.records import EvaluatedSample, IssueCategory, RunIssue, SampleRecord
from local_evals.runstore import RunStatus, RunStore, VariantState
from local_evals.samples import verify
from local_evals.siftkit import BenchClient, Identity


class RunError(Exception):
    """The run cannot start or cannot be trusted; nothing after this point would be labelled correctly."""


@dataclass(frozen=True)
class LiveTarget:
    client: BenchClient
    api_key: str | None


@dataclass(frozen=True)
class MockTarget:
    # One set of mock-model arguments for every variant.
    evaluator_args: Mapping[str, object]


Target = LiveTarget | MockTarget


@dataclass(frozen=True)
class RunContext:
    """What every unit of one run shares."""

    manifest: ResolvedManifest
    catalog: TaskCatalog
    evaluators: Mapping[str, Evaluator]
    target: Target
    store: RunStore
    # time.monotonic() at which the wall-clock cap is reached.
    deadline: float


def prepare_variant(target: Target, variant: Variant) -> Identity | None:
    """Loads the variant with a one-token request, then requires the server to vouch for it."""
    if isinstance(target, MockTarget):
        return None
    warm = target.client.chat(
        {
            "model": variant.preset,
            "messages": [{"role": "user", "content": "ready"}],
            "max_tokens": 1,
            "chat_template_kwargs": {"enable_thinking": False},
        },
        variant.overrides,
    )
    if warm.status_code != 200:
        raise RunError(
            f"Warm-up request for variant {variant.id!r} answered HTTP {warm.status_code}: {warm.body}"
        )
    identity = target.client.identity(variant.preset, variant.overrides)
    if not identity.resident.matches:
        raise RunError(
            f"The resident model does not match variant {variant.id!r} (preset {variant.preset!r}); "
            "refusing to label a run with it."
        )
    return identity


def _residency(identity: Identity | None) -> str | None:
    return identity.residency.keyHash if identity is not None else None


def read_generation(target: Target, variant: Variant) -> int | None:
    if isinstance(target, MockTarget):
        return None
    return target.client.identity(variant.preset, variant.overrides).residency.generation


def to_record(
    sample: EvaluatedSample,
    *,
    run_id: str,
    experiment_id: str | None,
    variant_id: str,
    task_key: str,
    repeat: int,
    evaluator: str,
    raw_log: Path,
    seed: int | None,
    identity: Identity | None,
    generation_start: int | None,
    generation_end: int | None,
) -> SampleRecord:
    return SampleRecord(
        **sample.model_dump(),
        run_id=run_id,
        experiment_id=experiment_id,
        variant_id=variant_id,
        task_key=task_key,
        repeat=repeat,
        evaluator=evaluator,
        seed=seed,
        raw_log=str(raw_log),
        residency_hash=_residency(identity),
        generation_start=generation_start,
        generation_end=generation_end,
    )


def _note(store: RunStore, variant: str, task: str | None, category: IssueCategory, detail: str) -> None:
    store.append_issue(RunIssue(variant=variant, task=task, category=category, detail=detail))


def _repeat_generation(generation: GenerationProfile, repeat: int) -> GenerationProfile:
    """Repeat r samples with seed + r - 1, so repeats differ and each stays reproducible."""
    if generation.seed is None:
        return generation
    return generation.model_copy(update={"seed": generation.seed + repeat - 1})


def _model(context: RunContext, variant: Variant, identity: Identity | None) -> ModelRef:
    if isinstance(context.target, MockTarget):
        return MockModel(context.target.evaluator_args)
    if identity is None:
        raise RunError(f"Variant {variant.id!r} has no verified identity; refusing to run it.")
    return LiveModel(
        variant.preset,
        context.manifest.endpoint,
        context.target.api_key,
        overrides=variant.overrides,
        emulate_tools=variant.tool_mode == "emulated",
        connections=identity.requested.settings.slots(),
    )


def run_unit(
    context: RunContext, variant: Variant, identity: Identity | None, entry: SuiteTask, repeat: int
) -> None:
    """One (variant, task, repeat): evaluate, verify against the frozen samples, and write it whole."""
    store, manifest = context.store, context.manifest
    spec = context.catalog.get(entry.task)
    if spec.sandbox and shutil.which("docker") is None:
        _note(
            store,
            variant.id,
            entry.key,
            "unavailable",
            "The task needs a Docker sandbox and Docker is not installed.",
        )
        return
    evaluator = context.evaluators[spec.evaluator]
    frozen = manifest.sample_manifests.get(entry.key)
    generation = _repeat_generation(manifest.generation, repeat)
    # A unit that is not on disk is run whole; logs of an earlier attempt at it are kept aside.
    store.set_aside_raw(variant.id, evaluator.name, entry.key, repeat)
    generation_start = read_generation(context.target, variant)
    try:
        log = evaluator.run(
            TaskRunRequest(
                task=entry.task,
                factory=spec.factory,
                task_args=entry.task_args,
                model=_model(context, variant, identity),
                sample_ids=frozen.ids() if frozen is not None else None,
                limit=entry.limit,
                generation=generation,
                max_tokens=entry.max_tokens,
                max_retries=manifest.limits.max_retries,
                timeout_seconds=manifest.limits.request_timeout_seconds,
                log_dir=store.raw_dir(variant.id, evaluator.name, entry.key, repeat),
                primary_metric=spec.primary_metric,
            )
        )
        samples = list(evaluator.read_samples(log))
    except EvaluatorError as error:
        # Datasets load inside the adapter's error handling; anything else it raises is a defect.
        _note(store, variant.id, entry.key, "infra_error", f"{type(error).__name__}: {error}")
        return
    generation_end = read_generation(context.target, variant)
    if frozen is not None:
        drifted = verify(frozen, {sample.sample_id: sample.content_hash for sample in samples})
        if drifted:
            _note(
                store,
                variant.id,
                entry.key,
                "infra_error",
                f"Samples {drifted} differ from their frozen content hashes; the unit is not written.",
            )
            return
    records = [
        to_record(
            sample,
            run_id=store.run_id,
            experiment_id=manifest.name if manifest.kind == "experiment" else None,
            variant_id=variant.id,
            task_key=entry.key,
            repeat=repeat,
            evaluator=evaluator.name,
            raw_log=log.path,
            seed=generation.seed,
            identity=identity,
            generation_start=generation_start,
            generation_end=generation_end,
        ).model_dump(mode="json")
        for sample in samples
    ]
    store.write_unit(variant.id, entry.key, repeat, records)
    store.rebuild_samples()


def run_variant(context: RunContext, variant: Variant, identity: Identity | None) -> bool:
    """Every missing unit of one prepared variant, then a residency check. True when the cap was hit."""
    store, manifest = context.store, context.manifest
    capped = False
    for entry in manifest.suite.tasks:
        for repeat in range(1, manifest.repeats + 1):
            if store.has_unit(variant.id, entry.key, repeat):
                continue
            if time.monotonic() >= context.deadline:
                capped = True
                _note(store, variant.id, entry.key, "skipped", _cap_detail(manifest))
                continue
            run_unit(context, variant, identity, entry, repeat)
    if capped:
        return True
    if isinstance(context.target, LiveTarget):
        after = context.target.client.identity(variant.preset, variant.overrides)
        if not after.resident.matches:
            _note(
                store,
                variant.id,
                None,
                "infra_error",
                f"variant {variant.id} was no longer resident after its last sample",
            )
    store.write_variant_state(variant.id, VariantState(status="completed", detail=None))
    return False


def _cap_detail(manifest: ResolvedManifest) -> str:
    return f"Wall-clock cap of {manifest.limits.max_wall_minutes} minutes reached."


def confirm_manual_swap(
    store: RunStore, reference: str, variant: Variant, environment: VariantEnvironment
) -> None:
    """A paused manual variant runs only on a backend build that differs from the reference's."""
    recorded = store.variant_environment(reference)
    if recorded is None:
        raise RunError(f"The reference variant {reference!r} has no recorded environment to compare with.")
    if environment.backend() == recorded.backend():
        raise RunError("The backend is unchanged since the reference variant ran; change it, then resume.")
    store.write_variant_state(variant.id, VariantState(status="ready", detail=None))


def record_environment(store: RunStore, variant: Variant, environment: VariantEnvironment) -> None:
    """Records what serves a variant; one started before must come back with its recorded residency."""
    earlier = store.variant_environment(variant.id)
    if earlier is None:
        store.write_variant_environment(variant.id, environment)
        return
    recorded = _residency(earlier.identity)
    current = _residency(environment.identity)
    if current != recorded:
        raise RunError(
            f"Variant {variant.id!r} came back with residency {current!r}, not the recorded {recorded!r}; "
            "its remaining samples would run on a different model than its earlier ones."
        )


def run_variants(context: RunContext, reference_identity: Identity | None) -> RunStatus:
    """The one variant loop of a fresh and a resumed run; what is on disk decides what runs.
    `reference_identity` is what the reference was prepared with; unused once it is complete."""
    store, manifest = context.store, context.manifest
    reference = manifest.reference_variant
    capped = False
    for variant in manifest.run_order():
        state = store.variant_state(variant.id)
        if state is not None and state.status in ("completed", "infeasible"):
            continue
        identity = reference_identity
        if variant.id != reference.id:
            if time.monotonic() >= context.deadline:
                capped = True
                _note(store, variant.id, None, "skipped", _cap_detail(manifest))
                continue
            if variant.swap == "manual" and state is None:
                detail = f"Variant {variant.id!r} needs the backend changed by hand; change it, then resume."
                store.write_variant_state(
                    variant.id, VariantState(status="awaiting_manual_swap", detail=detail)
                )
                return "paused_manual_swap"
            try:
                identity = prepare_variant(context.target, variant)
            except RunError as error:
                store.write_variant_state(variant.id, VariantState(status="infeasible", detail=str(error)))
                _note(store, variant.id, None, "unavailable", str(error))
                continue
        environment = collect_variant(identity)
        if state is not None and state.status == "awaiting_manual_swap":
            confirm_manual_swap(store, reference.id, variant, environment)
        record_environment(store, variant, environment)
        capped = run_variant(context, variant, identity) or capped
    return "aborted_wall_cap" if capped else "completed"


def _check_start(manifest: ResolvedManifest, catalog: TaskCatalog) -> list[str]:
    """Scrubs cloud keys and requires every suite task to be catalogued; returns the removed names."""
    removed = scrub_cloud_keys(os.environ)
    for entry in manifest.suite.tasks:
        catalog.get(entry.task)
    return removed


def _run_store(
    store: RunStore,
    manifest: ResolvedManifest,
    catalog: TaskCatalog,
    evaluators: Mapping[str, Evaluator],
    target: Target,
    reference_identity: Identity | None,
) -> RunStore:
    """Runs the variant loop under a new wall-clock deadline and records how the run ended."""
    deadline = time.monotonic() + manifest.limits.max_wall_minutes * 60
    context = RunContext(manifest, catalog, evaluators, target, store, deadline)
    store.finish(run_variants(context, reference_identity), datetime.now(UTC))
    return store


def run_manifest(
    manifest: ResolvedManifest,
    catalog: TaskCatalog,
    evaluators: Mapping[str, Evaluator],
    target: Target,
    runs_root: Path,
    repo_root: Path,
    now: datetime,
) -> RunStore:
    """The reference variant first, then the others in manifest order; each completely before the next."""
    removed = _check_start(manifest, catalog)
    identity = prepare_variant(target, manifest.reference_variant)
    store = RunStore.create(runs_root, manifest, now)
    host = collect_host(repo_root, now, scrubbed_env=removed, mocked=isinstance(target, MockTarget))
    store.write_environment(host)
    return _run_store(store, manifest, catalog, evaluators, target, identity)


def _manifest_change(stored: ResolvedManifest, current: ResolvedManifest) -> str:
    """Names the first top-level manifest field whose value differs."""
    before, after = stored.model_dump(mode="json"), current.model_dump(mode="json")
    changed = next((name for name in before if before[name] != after[name]), None)
    if changed is None:
        return "manifest.resolved.json no longer matches the digest in state.json; refusing to resume."
    return f"The manifest's {changed!r} differs from today's config; the run cannot be resumed with it."


def resume_run(
    store: RunStore,
    catalog: TaskCatalog,
    evaluators: Mapping[str, Evaluator],
    target: Target,
    *,
    current: ResolvedManifest,
) -> RunStore:
    """Continues a run in place, redoing only its missing units, when its manifest is unchanged."""
    state = store.state()
    if current.digest() != state.manifest_digest:
        raise RunError(_manifest_change(store.manifest(), current))
    if state.status == "completed":
        return store
    _check_start(current, catalog)
    reference = current.reference_variant
    reference_state = store.variant_state(reference.id)
    identity: Identity | None = None
    if reference_state is None or reference_state.status != "completed":
        identity = prepare_variant(target, reference)
    store.reopen()
    try:
        return _run_store(store, current, catalog, evaluators, target, identity)
    except RunError:
        store.write_state(state)
        raise
