import json
import os
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import pytest

from local_evals import cli
from local_evals.cli import main
from local_evals.evaluators.base import RawLogRef, TaskRunRequest
from local_evals.evaluators.inspect_eval import InspectEvaluator
from local_evals.paths import PROJECT_ROOT
from local_evals.report import write_run_report
from local_evals.runstore import RunStore, RunStoreError
from local_evals.samples import load_manifest

CONFIGS = PROJECT_ROOT / "configs"
STRUCTURED = "local_evals/structured_output"
TOOLS = "local_evals/mock_tools"
# Nothing listens on the discard port, so a request to it fails instead of reaching a server.
DEAD_ENDPOINT = "127.0.0.1:9"
SUITES = {
    "pair": (
        "name: pair\ntasks:\n"
        f"  - task: {STRUCTURED}\n    sample_manifest: pair/structured.json\n    max_tokens: 64\n"
        f"  - task: {TOOLS}\n    sample_manifest: pair/tools.json\n    max_tokens: 64\n"
    ),
    "loose": f"name: loose\ntasks:\n  - task: {STRUCTURED}\n    max_tokens: 64\n",
    "gsm": (
        "name: gsm\ntasks:\n"
        "  - task: inspect_evals/gsm8k\n    sample_manifest: gsm/gsm8k.json\n    max_tokens: 64\n"
    ),
}


def experiment_text(*, repeats: int = 1, candidate_tool_mode: str = "native") -> str:
    return (
        "name: kv-test\nendpoint: siftkit-local\ngeneration: fixed-v1\nsuite: pair\nreference: a\n"
        f"changed_field: KvCacheQuantization\nrepeats: {repeats}\nvariants:\n"
        "  - id: a\n    preset: exl3-3-8-27b-5bpw\n    overrides: {NumCtx: 32768}\n"
        "  - id: b\n    preset: exl3-3-8-27b-5bpw\n"
        "    overrides: {NumCtx: 32768, KvCacheQuantization: f16}\n"
        f"    tool_mode: {candidate_tool_mode}\n"
    )


@dataclass(frozen=True)
class Workspace:
    configs: Path
    manifests: Path
    runs: Path
    experiment: Path


def workspace(tmp_path: Path) -> Workspace:
    """configs/ copied with a dead endpoint, the test suites, an experiment file, and empty output dirs."""
    configs = tmp_path / "configs"
    (configs / "generation").mkdir(parents=True)
    (configs / "suites").mkdir()
    for name in ("tasks.yaml", "limits.yaml", "estimates.yaml", "generation/fixed-v1.yaml"):
        shutil.copyfile(CONFIGS / name, configs / name)
    models = (CONFIGS / "models.yaml").read_text(encoding="utf-8")
    assert "127.0.0.1:4765" in models
    (configs / "models.yaml").write_text(models.replace("127.0.0.1:4765", DEAD_ENDPOINT), encoding="utf-8")
    for name, text in SUITES.items():
        (configs / "suites" / f"{name}.yaml").write_text(text, encoding="utf-8")
    experiment = tmp_path / "experiment.yaml"
    experiment.write_text(experiment_text(), encoding="utf-8")
    return Workspace(configs, tmp_path / "manifests", tmp_path / "runs", experiment)


def in_workspace(capsys: pytest.CaptureFixture[str], ws: Workspace, *argv: str) -> tuple[int, str, str]:
    code = main(
        [
            "--config-dir",
            str(ws.configs),
            "--manifests-dir",
            str(ws.manifests),
            "--runs-dir",
            str(ws.runs),
            *argv,
        ]
    )
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def experiment_run(capsys: pytest.CaptureFixture[str], ws: Workspace) -> str:
    """Freezes three samples per entry and runs the experiment mocked; returns the run id."""
    assert in_workspace(capsys, ws, "freeze", "--suite", "pair", "--seed", "7", "--count", "3")[0] == 0
    code, out, err = in_workspace(capsys, ws, "--json", "run", "--experiment", str(ws.experiment), "--mock")
    assert code == 0, err
    return json.loads(out)["run_id"]


@pytest.fixture(autouse=True)
def restore_offline_flags(monkeypatch: pytest.MonkeyPatch) -> None:
    """The CLI sets the Hugging Face offline variables; each test gets back the environment it had."""
    monkeypatch.delenv("HF_HUB_OFFLINE", raising=False)
    monkeypatch.delenv("HF_DATASETS_OFFLINE", raising=False)


class NoisyEvaluator(InspectEvaluator):
    """Stands in for a library that prints progress to stdout while running a task."""

    def run(self, request: TaskRunRequest) -> RawLogRef:
        print("noise from a library")
        return super().run(request)


def run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    code = main(["--config-dir", str(CONFIGS), *argv])
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def test_list_tasks_prints_the_catalogue(capsys: pytest.CaptureFixture[str]) -> None:
    code, out, _ = run(capsys, "--json", "list-tasks")
    assert code == 0
    assert [task["id"] for task in json.loads(out)] == [
        "inspect_evals/gsm8k",
        "local_evals/structured_output",
        "local_evals/mock_tools",
        "inspect_evals/gpqa_diamond",
        "inspect_evals/mmlu_pro",
        "inspect_evals/bbh",
        "inspect_evals/math",
        "inspect_evals/bfcl",
    ]


def test_freeze_writes_refuses_to_overwrite_and_rewrites_with_force(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ws = workspace(tmp_path)
    code, out, err = in_workspace(capsys, ws, "--json", "freeze", "--suite", "pair", "--seed", "7")
    assert code == 0, err
    assert [entry["task"] for entry in json.loads(out)] == [STRUCTURED, TOOLS]
    structured, tools = ws.manifests / "pair" / "structured.json", ws.manifests / "pair" / "tools.json"
    frozen = load_manifest(structured)
    assert frozen.seed == 7 and frozen.population == 6 and len(frozen.samples) == 6
    assert len(load_manifest(tools).samples) == 12
    before = structured.read_text(encoding="utf-8")

    code, out, err = in_workspace(capsys, ws, "freeze", "--suite", "pair", "--seed", "8")
    assert code == 2 and out == "" and "already frozen" in err
    assert structured.read_text(encoding="utf-8") == before

    code, _, err = in_workspace(
        capsys, ws, "freeze", "--suite", "pair", "--seed", "8", "--count", "2", "--task", TOOLS, "--force"
    )
    assert code == 0, err
    assert len(load_manifest(tools).samples) == 2 and structured.read_text(encoding="utf-8") == before

    code, _, err = in_workspace(capsys, ws, "freeze", "--suite", "loose", "--seed", "7", "--task", STRUCTURED)
    assert code == 2 and "sample_manifest" in err
    code, _, err = in_workspace(capsys, ws, "freeze", "--suite", "pair", "--seed", "7", "--task", "nope")
    assert code == 2 and "'nope'" in err

    code, _, err = in_workspace(capsys, ws, "freeze", "--suite", "gsm", "--seed", "7")
    assert code == 2 and "--allow-dataset-download" in err
    assert not (ws.manifests / "gsm").exists()


def test_plan_and_dry_run_print_the_same_plan_and_contact_nothing(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ws = workspace(tmp_path)
    assert in_workspace(capsys, ws, "freeze", "--suite", "pair", "--seed", "7", "--count", "3")[0] == 0

    code, out, err = in_workspace(capsys, ws, "--json", "plan", "--experiment", str(ws.experiment))
    assert code == 0, err
    plan = json.loads(out)
    assert [variant["variant"]["id"] for variant in plan["variants"]] == ["a", "b"]
    candidate = plan["variants"][1]
    assert [diff["field"] for diff in candidate["diffs"]] == ["KvCacheQuantization"]
    assert candidate["resolved"] is False and candidate["warnings"] == []
    assert [task["task"] for task in plan["tasks"]] == [STRUCTURED, TOOLS]
    assert plan["requests"] == 2 * 3 * 2 and plan["model_swaps"] == 2
    assert 0 < plan["seconds_low"] < plan["seconds_high"]
    assert plan["time_basis"] == "assumed (configs/estimates.yaml)"
    assert not ws.runs.exists(), "a plan writes no run"

    code, dry, _ = in_workspace(capsys, ws, "--json", "run", "--experiment", str(ws.experiment), "--dry-run")
    assert code == 0 and dry == out and not ws.runs.exists()

    code, text, _ = in_workspace(capsys, ws, "plan", "--experiment", str(ws.experiment))
    assert code == 0
    assert "Variant b (preset exl3-3-8-27b-5bpw)" in text and "KvCacheQuantization: null -> f16" in text
    assert "Requests: 12" in text and "assumed (configs/estimates.yaml)" in text

    # --resolve asks the endpoint; a dead one makes every variant unloadable, which a plan reports.
    code, out, err = in_workspace(
        capsys, ws, "--json", "plan", "--experiment", str(ws.experiment), "--resolve"
    )
    assert code == 0, err
    warnings = [warning for variant in json.loads(out)["variants"] for warning in variant["warnings"]]
    assert [warning.split(":")[0] for warning in warnings] == [
        "variant a cannot be loaded",
        "variant b cannot be loaded",
    ]
    assert not ws.runs.exists()


def test_mock_experiment_reports_each_variant_and_their_comparison(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ws = workspace(tmp_path)
    ws.experiment.write_text(experiment_text(candidate_tool_mode="emulated"), encoding="utf-8")
    assert in_workspace(capsys, ws, "freeze", "--suite", "pair", "--seed", "7", "--count", "3")[0] == 0
    code, out, err = in_workspace(capsys, ws, "--json", "run", "--experiment", str(ws.experiment), "--mock")
    assert code == 0, err
    assert "warning: variants differ in tool_mode (a: native, b: emulated)" in err
    run_id = json.loads(out)["run_id"]

    code, report, _ = in_workspace(capsys, ws, "report", "--run-id", run_id)
    assert code == 0
    assert report.count("MOCKED RUN") == 1
    assert (
        report.index("MOCKED RUN") < report.index("## Variant a (reference)") < report.index("## Variant b")
    )
    assert (
        "- Experiment: kv-test" in report and "- Overrides: KvCacheQuantization=f16, NumCtx=32768" in report
    )
    assert "## a (reference) vs b (candidate)" in report and "| Task | Metric | n planned |" in report
    assert not (ws.runs / run_id / "plan.json").exists()

    code, table, _ = in_workspace(capsys, ws, "report", "--run-id", run_id, "--format", "csv")
    rows = [line.split(",")[:3] for line in table.splitlines()]
    assert code == 0 and rows == [
        ["variant", "task", "planned"],
        ["a", STRUCTURED, "3"],
        ["a", TOOLS, "3"],
        ["b", STRUCTURED, "3"],
        ["b", TOOLS, "3"],
    ]

    code, out, _ = in_workspace(
        capsys, ws, "--json", "plan", "--experiment", str(ws.experiment), "--calibrate-from", run_id
    )
    assert code == 0 and json.loads(out)["time_basis"] == f"measured from {run_id}"


def test_compare_pairs_the_reference_with_each_other_variant(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ws = workspace(tmp_path)
    run_id = experiment_run(capsys, ws)

    code, out, err = in_workspace(capsys, ws, "--json", "compare", "--run-id", run_id)
    assert code == 0, err
    [comparison] = json.loads(out)
    assert (comparison["reference"], comparison["candidate"]) == (f"{run_id}:a", f"{run_id}:b")
    assert [row["task"] for row in comparison["tasks"]] == [STRUCTURED, TOOLS]
    assert comparison["tasks"][0]["reference"]["planned"] == 3

    code, text, _ = in_workspace(
        capsys, ws, "compare", "--reference", f"{run_id}:a", "--candidate", f"{run_id}:b"
    )
    assert code == 0 and text.startswith("## a (reference) vs b (candidate)")

    code, out, err = in_workspace(
        capsys, ws, "compare", "--reference", f"{run_id}:a", "--candidate", f"{run_id}:a"
    )
    assert code == 2 and out == "" and "itself" in err
    code, _, err = in_workspace(capsys, ws, "compare", "--reference", run_id, "--candidate", f"{run_id}:b")
    assert code == 2 and "a, b" in err


def test_compare_text_survives_a_redirected_stdout_that_is_not_utf8(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ws = workspace(tmp_path)
    run_id = experiment_run(capsys, ws)
    # A redirected Windows stdout defaults to cp1252, which cannot encode the table's Δ column.
    environment = {**os.environ, "PYTHONIOENCODING": "cp1252"}
    environment.pop("PYTHONUTF8", None)
    done = subprocess.run(
        [sys.executable, "-m", "local_evals.cli", "--runs-dir", str(ws.runs), "compare", "--run-id", run_id],
        capture_output=True,
        env=environment,
        check=False,
    )
    assert done.returncode == 0, done.stderr.decode("utf-8", "replace")
    assert "| Δ |" in done.stdout.decode("utf-8")


def test_resume_needs_the_experiment_file_refuses_a_changed_one_and_completes_a_run(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ws = workspace(tmp_path)
    run_id = experiment_run(capsys, ws)
    resume = ("resume", "--run-id", run_id)

    code, out, err = in_workspace(capsys, ws, *resume, "--experiment", str(ws.experiment), "--mock")
    assert code == 0, err
    assert "nothing to do" in out

    code, _, err = in_workspace(capsys, ws, *resume, "--mock")
    assert code == 2 and "--experiment" in err
    code, _, err = in_workspace(capsys, ws, *resume, "--experiment", str(ws.experiment))
    assert code == 2 and "--mock" in err

    edited = tmp_path / "edited.yaml"
    edited.write_text(experiment_text(repeats=2), encoding="utf-8")
    code, _, err = in_workspace(capsys, ws, *resume, "--experiment", str(edited), "--mock")
    assert code == 2 and "'repeats'" in err

    # Interrupt the run: variant b is gone and the run did not finish.
    store = RunStore.open(ws.runs, run_id)
    before = store.samples()
    shutil.rmtree(store.directory / "units" / "b")
    (store.variant_dir("b") / "state.json").unlink()
    (store.directory / "report.md").unlink()
    store.write_state(store.state().model_copy(update={"status": "aborted_wall_cap"}))
    store.rebuild_samples()

    code, out, err = in_workspace(capsys, ws, "--json", *resume, "--experiment", str(ws.experiment), "--mock")
    assert code == 0, err
    assert json.loads(out) == {"run_id": run_id, "status": "completed", "resumed": True}
    after = store.samples()
    keys = [(row.variant_id, row.task_key, row.sample_id, row.repeat) for row in after]
    assert len(keys) == len(set(keys)) == len(before)
    assert store.state().status == "completed" and (store.directory / "report.md").is_file()


def test_plan_text_names_the_concurrent_samples_of_a_variant_with_more_than_one(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ws = workspace(tmp_path)
    slotted = experiment_text().replace(
        "KvCacheQuantization: f16}", "KvCacheQuantization: f16, ParallelSlots: 4}"
    )
    ws.experiment.write_text(slotted, encoding="utf-8")
    assert in_workspace(capsys, ws, "freeze", "--suite", "pair", "--seed", "7", "--count", "3")[0] == 0

    code, text, err = in_workspace(capsys, ws, "plan", "--experiment", str(ws.experiment))

    assert code == 0, err
    headers = [line for line in text.splitlines() if line.startswith("Variant ")]
    assert headers == [
        "Variant a (preset exl3-3-8-27b-5bpw), declared:",
        "Variant b (preset exl3-3-8-27b-5bpw), declared, 4 concurrent samples:",
    ]


def test_suite_dry_run_prints_the_plan_and_contacts_nothing(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    code, out, _ = run(
        capsys,
        "--runs-dir",
        str(tmp_path),
        "--json",
        "run",
        "--suite",
        "smoke",
        "--model",
        "exl3-3-8-27b-5bpw",
        "--dry-run",
    )
    plan = json.loads(out)
    assert code == 0
    assert [variant["variant"]["preset"] for variant in plan["variants"]] == ["exl3-3-8-27b-5bpw"]
    assert [task["task"] for task in plan["tasks"]] == [
        "inspect_evals/gsm8k",
        "local_evals/structured_output",
    ]
    assert plan["tasks"][0]["dataset"] == "openai/gsm8k" and plan["tasks"][0]["sandbox"] is False
    assert plan["requests"] is None and plan["datasets"] == ["openai/gsm8k"]
    assert len(plan["manifest_digest"]) == 64
    assert list(tmp_path.iterdir()) == [], "a dry run writes nothing"


def test_mock_run_then_report_round_trip(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    code, out, _ = run(
        capsys,
        "--runs-dir",
        str(tmp_path),
        "--json",
        "run",
        "--suite",
        "structured",
        "--model",
        "exl3-3-8-27b-5bpw",
        "--mock",
    )
    assert code == 0
    run_id = json.loads(out)["run_id"]
    report = (tmp_path / run_id / "report.md").read_text(encoding="utf-8")
    assert report.count("MOCKED RUN") == 1 and report.count("## Variant ") == 1
    assert "## Variant exl3-3-8-27b-5bpw (reference)" in report and "(candidate)" not in report
    assert (tmp_path / run_id / "summary.json").is_file()

    code, out, _ = run(capsys, "--runs-dir", str(tmp_path), "report", "--run-id", run_id, "--format", "csv")
    assert code == 0
    assert out.splitlines()[1].startswith("exl3-3-8-27b-5bpw,local_evals/structured_output,6,6,0.0,0.0,0,")

    code, out, err = run(capsys, "--runs-dir", str(tmp_path), "resume", "--run-id", run_id, "--mock")
    assert code == 0 and "nothing to do" in out, err
    code, _, err = run(
        capsys, "--runs-dir", str(tmp_path), "resume", "--run-id", run_id, "--mock", "--experiment", "x.yaml"
    )
    assert code == 2 and "suite run" in err


def test_report_names_the_variant_whose_environment_was_not_recorded(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    code, out, _ = run(
        capsys,
        "--runs-dir",
        str(tmp_path),
        "--json",
        "run",
        "--suite",
        "structured",
        "--model",
        "m",
        "--mock",
    )
    assert code == 0
    run_id = json.loads(out)["run_id"]
    store = RunStore.open(tmp_path, run_id)
    reference = store.manifest().reference_variant.id
    (store.directory / "variants" / reference / "environment.json").unlink()

    with pytest.raises(RunStoreError, match=reference):
        write_run_report(store)


def test_library_stdout_noise_keeps_json_output_clean(
    capsys: pytest.CaptureFixture[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cli, "InspectEvaluator", NoisyEvaluator)
    code, out, err = run(
        capsys,
        "--runs-dir",
        str(tmp_path),
        "--json",
        "run",
        "--suite",
        "structured",
        "--model",
        "preset-a",
        "--mock",
    )
    assert code == 0
    assert json.loads(out)["run_id"]
    assert "noise from a library" in err
    assert "noise from a library" not in out


def test_dataset_suite_fails_fast_without_download_flag(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    code, out, err = run(
        capsys, "--runs-dir", str(tmp_path), "run", "--suite", "smoke", "--model", "preset-a", "--mock"
    )
    assert code == 2
    assert out == ""
    assert (
        "error: inspect_evals/gsm8k download dataset(s) openai/gsm8k; re-run with "
        "--allow-dataset-download to permit the download." in err
    )
    assert list(tmp_path.iterdir()) == [], "no run directory is created"


def test_dry_run_of_dataset_suite_still_prints_the_plan(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    code, out, _ = run(
        capsys,
        "--runs-dir",
        str(tmp_path),
        "--json",
        "run",
        "--suite",
        "smoke",
        "--model",
        "preset-a",
        "--dry-run",
    )
    assert code == 0
    plan = json.loads(out)
    assert [task["task"] for task in plan["tasks"]] == [
        "inspect_evals/gsm8k",
        "local_evals/structured_output",
    ]
    assert list(tmp_path.iterdir()) == []


def test_run_needs_a_suite_with_a_model_or_an_experiment_without_one(
    capsys: pytest.CaptureFixture[str],
) -> None:
    for argv in (["run", "--suite", "structured"], ["run", "--experiment", "x.yaml", "--model", "m"]):
        with pytest.raises(SystemExit) as exited:
            run(capsys, *argv)
        assert exited.value.code == 2 and "--model" in capsys.readouterr().err
    with pytest.raises(SystemExit) as exited:
        run(capsys, "compare", "--reference", "r:a")
    assert exited.value.code == 2 and "--candidate" in capsys.readouterr().err


def test_config_and_endpoint_errors_exit_two_with_one_line(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    code, _, err = run(capsys, "run", "--suite", "no-such-suite", "--model", "m", "--dry-run")
    assert code == 2 and err.startswith("error: ") and "no-such-suite" in err

    code, _, err = run(capsys, "--runs-dir", str(tmp_path), "report", "--run-id", "missing")
    assert code == 2 and "missing" in err

    configs = tmp_path / "configs"
    configs.mkdir()
    (configs / "models.yaml").write_text(
        f"endpoints:\n  dead:\n    base_url: http://{DEAD_ENDPOINT}/bench/v1\n    api_key_env: null\n"
        "models: {}\n",
        encoding="utf-8",
    )
    assert main(["--config-dir", str(configs), "list-models", "--endpoint", "dead"]) == 2
    assert "Cannot reach" in capsys.readouterr().err
