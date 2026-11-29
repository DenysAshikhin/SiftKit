"""Command line. Parses arguments, wires the modules together, and maps errors to exit codes."""

import argparse
import contextlib
import dataclasses
import io
import os
import sys
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path

from pydantic import JsonValue, TypeAdapter

from local_evals.compare import (
    CompareError,
    TaskComparison,
    compare_variants,
    load_variant,
    render_comparison,
)
from local_evals.config import (
    ConfigError,
    Endpoint,
    Suite,
    SuiteTask,
    TaskCatalog,
    load_endpoint,
    load_yaml,
)
from local_evals.doctor import Check, check_overflow, has_failure, run_doctor
from local_evals.evaluators.base import Evaluator, EvaluatorError
from local_evals.evaluators.inspect_eval import InspectEvaluator
from local_evals.formatting import display_value
from local_evals.guard import CloudEndpointError
from local_evals.jsonio import JSON_OBJECT, indented_json
from local_evals.manifest import ResolvedManifest, resolve_experiment, resolve_manifest
from local_evals.paths import REPO_ROOT
from local_evals.planning import Estimates, ExperimentPlan, build_plan
from local_evals.report import variant_pairs, write_run_report
from local_evals.runner import LiveTarget, MockTarget, RunError, Target, resume_run, run_manifest
from local_evals.runstore import RunStore, RunStoreError
from local_evals.samples import SampleManifestError, freeze, write_manifest
from local_evals.siftkit import BenchClient, BenchError

EXIT_OK, EXIT_CHECK_FAILED, EXIT_ERROR = 0, 1, 2
COMPARISON_ROWS = TypeAdapter(list[TaskComparison])


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="local-evals", description="Local model evaluation harness.")
    parser.add_argument("--config-dir", type=Path, default=Path("configs"))
    parser.add_argument("--manifests-dir", type=Path, default=Path("manifests"))
    parser.add_argument("--runs-dir", type=Path, default=Path("runs"))
    parser.add_argument("--json", action="store_true", help="Machine-readable output.")
    commands = parser.add_subparsers(dest="command", required=True)

    doctor = commands.add_parser("doctor", help="Preflight an endpoint and a model preset.")
    doctor.add_argument("--endpoint", default="siftkit-local")
    doctor.add_argument("--model", required=True)
    doctor.add_argument(
        "--check-overflow", action="store_true", help="Also send a prompt larger than the context."
    )

    list_models = commands.add_parser("list-models", help="List the model presets the endpoint serves.")
    list_models.add_argument("--endpoint", default="siftkit-local")

    commands.add_parser("list-tasks", help="List the catalogued tasks.")

    freeze_command = commands.add_parser("freeze", help="Freeze a suite's sample manifests.")
    freeze_command.add_argument("--suite", required=True)
    freeze_command.add_argument("--seed", type=int, required=True)
    freeze_command.add_argument("--task", help="Freeze only the suite entry with this key.")
    freeze_command.add_argument("--count", type=int, help="Samples per entry; omitted freezes them all.")
    freeze_command.add_argument("--force", action="store_true", help="Overwrite an existing manifest.")
    freeze_command.add_argument("--allow-dataset-download", action="store_true")

    plan = commands.add_parser("plan", help="Show what an experiment will do; loads no model.")
    plan.add_argument("--experiment", type=Path, required=True)
    plan.add_argument("--resolve", action="store_true", help="Ask the endpoint for each variant's settings.")
    plan.add_argument("--calibrate-from", metavar="RUN_ID", help="Estimate time from this run's samples.")

    run = commands.add_parser("run", help="Run a suite against one model preset, or an experiment.")
    source = run.add_mutually_exclusive_group(required=True)
    source.add_argument("--suite")
    source.add_argument("--experiment", type=Path)
    run.add_argument("--model", help="The model preset of a --suite run.")
    run.add_argument("--endpoint", default="siftkit-local", help="Of a --suite run.")
    run.add_argument("--generation", default="fixed-v1", help="Of a --suite run.")
    run.add_argument("--dry-run", action="store_true", help="Validate and print the plan; contact nothing.")
    run.add_argument("--mock", action="store_true", help="Use the mock model; proves the pipeline only.")
    run.add_argument("--allow-dataset-download", action="store_true")

    resume = commands.add_parser("resume", help="Continue an unfinished run in place.")
    resume.add_argument("--run-id", required=True)
    resume.add_argument("--experiment", type=Path, help="The experiment file an experiment run ran.")
    resume.add_argument("--mock", action="store_true", help="Resume a mocked run.")
    resume.add_argument("--allow-dataset-download", action="store_true")

    compare = commands.add_parser("compare", help="Compare a reference variant with a candidate.")
    sides = compare.add_mutually_exclusive_group(required=True)
    sides.add_argument("--reference", metavar="RUN[:VARIANT]")
    sides.add_argument("--run-id", help="Compare the run's reference with each other variant.")
    compare.add_argument("--candidate", metavar="RUN[:VARIANT]")
    compare.add_argument("--metric", help="Compare this metric instead of each task's primary one.")

    report = commands.add_parser("report", help="Print a run's report.")
    report.add_argument("--run-id", required=True)
    report.add_argument("--format", choices=("markdown", "csv"), default="markdown")
    return parser


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    """Parses argv and checks the argument combinations argparse cannot express."""
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "run" and (args.suite is None) != (args.model is None):
        parser.error("run takes --suite with --model, or --experiment without --model.")
    if args.command == "compare" and (args.reference is None) != (args.candidate is None):
        parser.error("compare takes --reference with --candidate, or --run-id alone.")
    return args


def open_client(endpoint: Endpoint) -> tuple[BenchClient, str | None]:
    api_key = os.environ.get(endpoint.api_key_env) if endpoint.api_key_env else None
    return BenchClient(endpoint, api_key), api_key


def emit(as_json: bool, payload: JsonValue, text: str) -> None:
    if as_json:
        print(indented_json(payload), end="")
    else:
        print(text)


def load_catalog(config_dir: Path) -> TaskCatalog:
    return load_yaml(config_dir / "tasks.yaml", TaskCatalog)


def evaluators() -> dict[str, Evaluator]:
    return {"inspect": InspectEvaluator()}


def guard_datasets(entries: Sequence[SuiteTask], catalog: TaskCatalog, allowed: bool) -> None:
    """Without permission, refuses dataset-backed entries before any load and keeps the rest offline."""
    if allowed:
        return
    tasks: list[str] = []
    datasets: list[str] = []
    for entry in entries:
        dataset = catalog.get(entry.task).dataset
        if dataset is not None and entry.task not in tasks:
            tasks.append(entry.task)
            datasets.append(dataset)
    if tasks:
        raise ConfigError(
            f"{', '.join(tasks)} download dataset(s) {', '.join(datasets)}; "
            "re-run with --allow-dataset-download to permit the download."
        )
    # Offline so a task without a dataset cannot reach the hub by accident.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_DATASETS_OFFLINE"] = "1"


def target_for(endpoint: Endpoint, mock: bool) -> Target:
    if mock:
        return MockTarget(evaluator_args={})
    client, api_key = open_client(endpoint)
    return LiveTarget(client=client, api_key=api_key)


def make_plan(
    config_dir: Path,
    manifest: ResolvedManifest,
    catalog: TaskCatalog,
    *,
    client: BenchClient | None,
    calibration: RunStore | None,
) -> ExperimentPlan:
    """The plan; a client resolves each variant's settings, a calibration run measures the time."""
    resolved: dict[str, dict[str, JsonValue]] | None = None
    unloadable: dict[str, str] = {}
    if client is not None:
        resolved = {}
        for variant in manifest.variants:
            try:
                settings = client.identity(variant.preset, variant.overrides).requested.settings
            except BenchError as error:
                unloadable[variant.id] = str(error)
                continue
            resolved[variant.id] = JSON_OBJECT.validate_python(settings.model_dump(mode="json"))
    return build_plan(
        manifest,
        catalog,
        load_yaml(config_dir / "estimates.yaml", Estimates),
        resolved_settings=resolved,
        unloadable=unloadable,
        calibration=calibration.samples() if calibration is not None else None,
        calibration_run=calibration.run_id if calibration is not None else None,
    )


def plan_text(plan: ExperimentPlan) -> str:
    lines = [f"Manifest {plan.manifest_digest[:12]}, protocol {plan.protocol_digest[:12]}", ""]
    for entry in plan.variants:
        basis = "resolved" if entry.resolved else "declared"
        if entry.slots > 1:
            basis += f", {entry.slots} concurrent samples"
        lines.append(f"Variant {entry.variant.id} (preset {display_value(entry.variant.preset)}), {basis}:")
        lines += [
            f"  {diff.field}: {display_value(diff.reference)} -> {display_value(diff.variant)}"
            for diff in entry.diffs
        ] or ["  no differences from the reference"]
        lines += [f"  warning: {warning}" for warning in entry.warnings]
    lines += ["", "Tasks:"]
    for task in plan.tasks:
        samples = "unknown" if task.samples is None else str(task.samples)
        lines.append(
            f"  {task.key:<36} samples={samples} max_tokens={task.max_tokens} sandbox={task.sandbox} "
            f"judge={task.judge} tools={task.tools} dataset={task.dataset}"
        )
    requests = "unknown" if plan.requests is None else str(plan.requests)
    if plan.seconds_low is None or plan.seconds_high is None:
        time_range = "unknown"
    else:
        time_range = f"{plan.seconds_low / 60:.1f}-{plan.seconds_high / 60:.1f} minutes"
    lines += [
        "",
        f"Requests: {requests}; model swaps: {plan.model_swaps}",
        f"Time: {time_range}, {plan.time_basis}",
        *(f"warning: {warning}" for warning in plan.warnings),
    ]
    return "\n".join(lines)


def plan_warnings(plan: ExperimentPlan) -> list[str]:
    return [*(warning for entry in plan.variants for warning in entry.warnings), *plan.warnings]


def _doctor(args: argparse.Namespace) -> int:
    client, _ = open_client(load_endpoint(args.config_dir, args.endpoint))
    checks = run_doctor(client, args.model)
    if args.check_overflow and not has_failure(checks):
        context = client.identity(args.model).requested.settings.NumCtx
        if context is not None:
            checks.append(check_overflow(client, args.model, context))
        else:
            checks.append(
                Check(
                    "overflow",
                    "skipped",
                    "The preset reports no integer NumCtx; the context size is unknown.",
                )
            )
    text = "\n".join(f"{check.status:<11} {check.name:<18} {check.detail}" for check in checks)
    emit(args.json, [dataclasses.asdict(check) for check in checks], text)
    return EXIT_CHECK_FAILED if has_failure(checks) else EXIT_OK


def _list_models(args: argparse.Namespace) -> int:
    models = open_client(load_endpoint(args.config_dir, args.endpoint))[0].list_models()
    emit(args.json, [*models], "\n".join(models))
    return EXIT_OK


def _list_tasks(args: argparse.Namespace) -> int:
    catalog = load_catalog(args.config_dir)
    text = "\n".join(
        f"{spec.id:<36} evaluator={spec.evaluator} sandbox={spec.sandbox} judge={spec.judge} "
        f"dataset={spec.dataset} verified_with={spec.verified_with}"
        for spec in catalog.tasks
    )
    emit(args.json, [spec.model_dump(mode="json") for spec in catalog.tasks], text)
    return EXIT_OK


def _freeze(args: argparse.Namespace) -> int:
    suite = load_yaml(args.config_dir / "suites" / f"{args.suite}.yaml", Suite)
    catalog = load_catalog(args.config_dir)
    if args.task is None:
        entries = [entry for entry in suite.tasks if entry.sample_manifest is not None]
    else:
        entries = [entry for entry in suite.tasks if entry.key == args.task]
        if not entries:
            raise ConfigError(f"Suite {suite.name!r} has no entry {args.task!r}.")
    targets: list[tuple[SuiteTask, Path]] = []
    for entry in entries:
        if entry.sample_manifest is None:
            raise ConfigError(
                f"Suite entry {entry.key!r} names no sample_manifest; there is nothing to freeze."
            )
        path = args.manifests_dir / entry.sample_manifest
        if path.exists() and not args.force:
            raise ConfigError(
                f"{path} is already frozen; re-freezing makes earlier runs incomparable. "
                "Pass --force to do it anyway."
            )
        targets.append((entry, path))
    guard_datasets(entries, catalog, args.allow_dataset_download)
    available = evaluators()
    written: list[JsonValue] = []
    lines: list[str] = []
    for entry, path in targets:
        spec = catalog.get(entry.task)
        manifest = freeze(spec, entry.task_args, available[spec.evaluator], args.count, args.seed)
        write_manifest(path, manifest)
        count = len(manifest.samples)
        written.append(
            {"task": entry.key, "path": str(path), "samples": count, "population": manifest.population}
        )
        lines.append(f"Froze {entry.key}: {count} of {manifest.population} samples in {path}")
    emit(args.json, written, "\n".join(lines))
    return EXIT_OK


def _plan(args: argparse.Namespace) -> int:
    manifest = resolve_experiment(args.config_dir, args.manifests_dir, args.experiment)
    plan = make_plan(
        args.config_dir,
        manifest,
        load_catalog(args.config_dir),
        client=open_client(manifest.endpoint)[0] if args.resolve else None,
        calibration=RunStore.open(args.runs_dir, args.calibrate_from) if args.calibrate_from else None,
    )
    emit(args.json, plan.model_dump(mode="json"), plan_text(plan))
    return EXIT_OK


def _run(args: argparse.Namespace) -> int:
    if args.experiment is not None:
        manifest = resolve_experiment(args.config_dir, args.manifests_dir, args.experiment)
    else:
        manifest = resolve_manifest(
            args.config_dir,
            args.manifests_dir,
            endpoint=args.endpoint,
            model=args.model,
            suite=args.suite,
            generation=args.generation,
        )
    catalog = load_catalog(args.config_dir)
    if args.dry_run:
        plan = make_plan(args.config_dir, manifest, catalog, client=None, calibration=None)
        emit(args.json, plan.model_dump(mode="json"), plan_text(plan))
        return EXIT_OK
    guard_datasets(manifest.suite.tasks, catalog, args.allow_dataset_download)
    target = target_for(manifest.endpoint, args.mock)
    with contextlib.redirect_stdout(sys.stderr):
        # Libraries print progress to stdout; only the final emit may write there.
        client = target.client if isinstance(target, LiveTarget) else None
        plan = make_plan(args.config_dir, manifest, catalog, client=client, calibration=None)
        for warning in plan_warnings(plan):
            print(f"warning: {warning}", file=sys.stderr)
        store = run_manifest(
            manifest, catalog, evaluators(), target, args.runs_dir, REPO_ROOT, datetime.now(UTC)
        )
        write_run_report(store)
    emit(
        args.json,
        {"run_id": store.run_id, "directory": str(store.directory)},
        f"Run {store.run_id} written to {store.directory}",
    )
    return EXIT_OK


def _resumed_manifest(args: argparse.Namespace, stored: ResolvedManifest, run_id: str) -> ResolvedManifest:
    """Today's manifest for a stored one: a suite run by its names, an experiment from its file."""
    if stored.kind == "suite":
        if args.experiment is not None:
            raise ConfigError(f"Run {run_id!r} is a suite run; resume it without --experiment.")
        return resolve_manifest(
            args.config_dir,
            args.manifests_dir,
            endpoint=stored.endpoint_name,
            model=stored.reference_variant.preset,
            suite=stored.name,
            generation=stored.generation.name,
        )
    if args.experiment is None:
        raise ConfigError(
            f"Run {run_id!r} is experiment {stored.name!r}; resume it with --experiment <file>, "
            "the experiment file it ran."
        )
    return resolve_experiment(args.config_dir, args.manifests_dir, args.experiment)


def _resume(args: argparse.Namespace) -> int:
    store = RunStore.open(args.runs_dir, args.run_id)
    mocked = store.environment().mocked
    if mocked != args.mock:
        state = "was mocked; resume it with --mock" if mocked else "was not mocked; resume it without --mock"
        raise ConfigError(f"Run {store.run_id!r} {state}.")
    current = _resumed_manifest(args, store.manifest(), store.run_id)
    catalog = load_catalog(args.config_dir)
    finished = store.state().status == "completed"
    if not finished:
        guard_datasets(current.suite.tasks, catalog, args.allow_dataset_download)
    with contextlib.redirect_stdout(sys.stderr):
        # Libraries print progress to stdout; only the final emit may write there.
        resume_run(store, catalog, evaluators(), target_for(current.endpoint, args.mock), current=current)
        if not finished:
            write_run_report(store)
    status = store.state().status
    text = (
        f"Run {store.run_id} is already complete; nothing to do."
        if finished
        else f"Run {store.run_id} resumed in {store.directory}: {status}"
    )
    emit(args.json, {"run_id": store.run_id, "status": status, "resumed": not finished}, text)
    return EXIT_OK


def _compare(args: argparse.Namespace) -> int:
    if args.run_id is not None:
        pairs = variant_pairs(RunStore.open(args.runs_dir, args.run_id))
    else:
        pairs = [(load_variant(args.runs_dir, args.reference), load_variant(args.runs_dir, args.candidate))]
    payload: list[JsonValue] = []
    texts: list[str] = []
    for reference, candidate in pairs:
        rows = compare_variants(reference, candidate, metric=args.metric)
        payload.append(
            {
                "reference": f"{reference.run_id}:{reference.variant.id}",
                "candidate": f"{candidate.run_id}:{candidate.variant.id}",
                "tasks": COMPARISON_ROWS.dump_python(rows, mode="json"),
            }
        )
        texts.append(render_comparison(reference, candidate, rows))
    emit(args.json, payload, "\n".join(texts))
    return EXIT_OK


def _report(args: argparse.Namespace) -> int:
    store = RunStore.open(args.runs_dir, args.run_id)
    name = "report.csv" if args.format == "csv" else "report.md"
    print((store.directory / name).read_text(encoding="utf-8"), end="")
    return EXIT_OK


def _write_utf8() -> None:
    """Reports hold non-ASCII text (Δ) that a redirected Windows stream's default code page cannot encode."""
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8")


def main(argv: Sequence[str] | None = None) -> int:
    _write_utf8()
    args = parse_args(argv)
    try:
        if args.command == "doctor":
            return _doctor(args)
        if args.command == "list-models":
            return _list_models(args)
        if args.command == "list-tasks":
            return _list_tasks(args)
        if args.command == "freeze":
            return _freeze(args)
        if args.command == "plan":
            return _plan(args)
        if args.command == "run":
            return _run(args)
        if args.command == "resume":
            return _resume(args)
        if args.command == "compare":
            return _compare(args)
        return _report(args)
    except (
        ConfigError,
        CloudEndpointError,
        BenchError,
        EvaluatorError,
        RunError,
        RunStoreError,
        CompareError,
        SampleManifestError,
    ) as error:
        print(f"error: {error}", file=sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    sys.exit(main())
