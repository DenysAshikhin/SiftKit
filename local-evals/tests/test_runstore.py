from datetime import UTC, datetime
from pathlib import Path

import pytest
from pydantic import JsonValue

from local_evals.jsonio import JSON_OBJECT, canonical_json
from local_evals.manifest import resolve_manifest
from local_evals.paths import PROJECT_ROOT
from local_evals.records import RunIssue
from local_evals.runstore import RunStore, RunStoreError, VariantState
from tests.run_setup import sample_record
from tests.test_report import make_environment

NOW = datetime(2026, 11, 26, 12, 30, 5, tzinfo=UTC)


def make_store(root: Path) -> RunStore:
    manifest = resolve_manifest(
        PROJECT_ROOT / "configs",
        root,
        endpoint="siftkit-local",
        model="preset-a",
        suite="smoke",
        generation="fixed-v1",
    )
    return RunStore.create(root, manifest, NOW)


def test_create_writes_manifest_and_running_state(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    assert store.run_id.startswith("20261126T123005Z-")
    assert (store.directory / "manifest.resolved.json").is_file()
    assert store.manifest().reference == "preset-a"
    state = store.state()
    assert state.status == "running" and len(state.manifest_digest) == 64

    store.finish("completed", NOW)
    assert store.state().status == "completed"
    assert RunStore.open(tmp_path, store.run_id).directory == store.directory


def test_state_round_trips_reopens_and_rejects_an_unknown_status(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    running = store.state()
    assert running.started_at_utc == "2026-11-26T12:30:05Z" and running.finished_at_utc is None

    store.finish("aborted_wall_cap", NOW)
    assert store.state() == running.model_copy(
        update={"status": "aborted_wall_cap", "finished_at_utc": "2026-11-26T12:30:05Z"}
    )
    store.reopen()
    assert store.state() == running

    for status in ("failed", "exploded"):
        store.write_json("state.json", {**running.model_dump(mode="json"), "status": status})
        with pytest.raises(RunStoreError, match="state.json"):
            store.state()
    store.write_json("state.json", {**running.model_dump(mode="json"), "surprise": 1})
    with pytest.raises(RunStoreError):
        store.state()


def test_set_aside_raw_keeps_earlier_logs_under_the_first_free_number(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    raw = store.raw_dir("ref", "inspect", "t1", 1)
    store.set_aside_raw("ref", "inspect", "t1", 1)
    assert not raw.exists()
    raw.mkdir(parents=True)
    store.set_aside_raw("ref", "inspect", "t1", 1)
    assert raw.is_dir() and list(raw.parent.iterdir()) == [raw]

    for attempt in (1, 2):
        raw.mkdir(parents=True, exist_ok=True)
        (raw / "log.json").write_text(f"attempt {attempt}", encoding="utf-8")
        store.set_aside_raw("ref", "inspect", "t1", 1)
        assert not raw.exists()
    assert (raw.parent / "r1.interrupted-1" / "log.json").read_text(encoding="utf-8") == "attempt 1"
    assert (raw.parent / "r1.interrupted-2" / "log.json").read_text(encoding="utf-8") == "attempt 2"
    other = store.raw_dir("ref", "inspect", "t1", 2)
    other.mkdir()
    (other / "log.json").write_text("repeat 2", encoding="utf-8")
    store.set_aside_raw("ref", "inspect", "t1", 2)
    assert (raw.parent / "r2.interrupted-1" / "log.json").is_file()
    assert sorted(path.name for path in raw.parent.iterdir()) == [
        "r1.interrupted-1",
        "r1.interrupted-2",
        "r2.interrupted-1",
    ]


def issue(detail: str) -> RunIssue:
    return RunIssue(variant="ref", task="t1", category="infra_error", detail=detail)


def sample_ids(store: RunStore) -> list[JsonValue]:
    text = (store.directory / "samples.jsonl").read_text(encoding="utf-8")
    return [JSON_OBJECT.validate_json(line)["sample_id"] for line in text.splitlines()]


def test_issues_round_trip_and_survive_a_torn_last_line(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    assert store.issues() == []
    store.append_issue(issue("a"))
    store.append_issue(issue("b"))
    with (store.directory / "errors.jsonl").open("a", encoding="utf-8") as handle:
        handle.write('{"variant": "ref", "ta')
    assert store.issues() == [issue("a"), issue("b")]


def test_a_bad_issue_row_is_an_error_naming_its_row(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_text("errors.jsonl", '{"surprise": 1}\n')
    with pytest.raises(RunStoreError, match=r"errors\.jsonl row 1"):
        store.issues()
    store.write_text("errors.jsonl", canonical_json(issue("a").model_dump(mode="json")) + "\nnot json\n")
    with pytest.raises(RunStoreError, match="line 2"):
        store.issues()


def test_the_environment_round_trips_and_an_invalid_file_is_an_error(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    host = make_environment(mocked=True)
    store.write_environment(host)
    assert store.environment() == host
    store.write_json("environment.json", {"surprise": 1})
    with pytest.raises(RunStoreError, match=r"environment\.json"):
        store.environment()
    store.write_text("environment.json", "[]")
    with pytest.raises(RunStoreError, match=r"environment\.json"):
        store.environment()
    store.write_text("environment.json", "{broken")
    with pytest.raises(RunStoreError, match=r"environment\.json"):
        store.environment()


def test_atomic_write_leaves_no_temp_file_and_raw_dirs_are_per_task(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_json("summary.json", {"ok": True})
    assert [path.name for path in store.directory.iterdir() if path.suffix == ".tmp"] == []
    raw = store.raw_dir("preset-a", "inspect", "inspect_evals/gsm8k", 1)
    assert raw == store.directory / "raw" / "preset-a" / "inspect" / "inspect_evals__gsm8k" / "r1"


def test_units_round_trip_and_rebuild_samples_orders_rows_by_path(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_unit("ref", "t2", 1, [{"sample_id": "two"}])
    store.write_unit("ref", "t1", 1, [{"sample_id": "one"}, {"sample_id": "one-again"}])
    store.write_unit("ref", "t1", 2, [{"sample_id": "repeat"}])

    assert (
        store.has_unit("ref", "t1", 1) and store.has_unit("ref", "t1", 2) and store.has_unit("ref", "t2", 1)
    )
    assert not store.has_unit("ref", "t1", 3) and not store.has_unit("cand", "t1", 1)
    assert store.unit_path("ref", "local_evals/structured_output", 1) == (
        store.directory / "units" / "ref" / "local_evals__structured_output.r1.jsonl"
    )
    assert store.variant_dir("ref") == store.directory / "variants" / "ref"

    store.rebuild_samples()
    assert sample_ids(store) == [
        "one",
        "one-again",
        "repeat",
        "two",
    ]


def test_samples_round_trip_as_records_and_a_bad_row_names_its_number(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    assert store.samples() == []
    records = [sample_record("a", "correct"), sample_record("b", "incorrect", repeat=2)]
    store.write_unit("ref", "t1", 1, [records[0].model_dump(mode="json")])
    store.write_unit("ref", "t1", 2, [records[1].model_dump(mode="json")])
    store.rebuild_samples()
    assert store.samples() == records

    store.write_unit("ref", "t2", 1, [{"sample_id": "not a record"}])
    store.rebuild_samples()
    with pytest.raises(RunStoreError, match=r"samples\.jsonl row 3"):
        store.samples()


def test_rebuild_samples_is_the_unit_files_concatenated_in_path_order(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_unit("ref", "t2", 1, [{"sample_id": "two"}])
    store.write_unit("ref", "t1", 1, [{"sample_id": "one"}])
    store.rebuild_samples()
    first = store.unit_path("ref", "t1", 1)
    second = store.unit_path("ref", "t2", 1)
    assert (store.directory / "samples.jsonl").read_text(encoding="utf-8") == (
        first.read_text(encoding="utf-8") + second.read_text(encoding="utf-8")
    )


def test_a_written_jsonl_line_is_canonical_json_plus_a_newline(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    unit: dict[str, JsonValue] = {"sample_id": "one", "score": 1.0}
    store.write_unit("ref", "t1", 1, [unit])
    assert store.unit_path("ref", "t1", 1).read_text(encoding="utf-8") == canonical_json(unit) + "\n"
    store.append_issue(issue("b"))
    assert (store.directory / "errors.jsonl").read_text(encoding="utf-8") == (
        canonical_json(issue("b").model_dump(mode="json")) + "\n"
    )


def test_writing_the_same_unit_twice_leaves_one_copy(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_unit("ref", "t1", 1, [{"sample_id": "first"}])
    store.write_unit("ref", "t1", 1, [{"sample_id": "second"}])
    store.rebuild_samples()
    assert sample_ids(store) == ["second"]


def test_a_tmp_file_left_in_units_is_ignored(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_unit("ref", "t1", 1, [{"sample_id": "kept"}])
    (store.directory / "units" / "ref" / "t1.r1.jsonl.tmp").write_text(
        '{"sample_id": "tmp"}\n', encoding="utf-8"
    )
    store.rebuild_samples()
    assert sample_ids(store) == ["kept"]


def test_manifest_round_trips(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    manifest = store.manifest()
    assert manifest.reference == "preset-a" and manifest.kind == "suite"
    stored = (store.directory / "manifest.resolved.json").read_text(encoding="utf-8")
    assert manifest.model_dump(mode="json") == JSON_OBJECT.validate_json(stored)


def test_a_manifest_written_before_the_variant_shape_fails_validation(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_json(
        "manifest.resolved.json",
        {
            "kind": "suite",
            "endpoint_name": "siftkit-local",
            "endpoint": {"base_url": "http://127.0.0.1:4765/bench/v1", "api_key_env": None},
            "model": "preset-a",
            "provenance": None,
            "generation": {
                "name": "fixed-v1",
                "temperature": 1.0,
                "top_p": 0.95,
                "top_k": 20,
                "min_p": 0.0,
                "seed": 42,
                "enable_thinking": True,
                "reasoning_effort": "xhigh",
            },
            "suite": {"name": "smoke", "tasks": []},
            "limits": {
                "max_wall_minutes": 1,
                "max_retries": 1,
                "request_timeout_seconds": 60,
                "allow_cloud": False,
            },
        },
    )
    with pytest.raises(RunStoreError):
        store.manifest()


def test_raw_dir_separates_repeats(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    first = store.raw_dir("preset-a", "inspect", "inspect_evals/gsm8k", 1)
    second = store.raw_dir("preset-a", "inspect", "inspect_evals/gsm8k", 2)
    assert first == store.directory / "raw" / "preset-a" / "inspect" / "inspect_evals__gsm8k" / "r1"
    assert second == store.directory / "raw" / "preset-a" / "inspect" / "inspect_evals__gsm8k" / "r2"


def test_opening_a_missing_run_is_an_error(tmp_path: Path) -> None:
    with pytest.raises(RunStoreError, match="no-such-run"):
        RunStore.open(tmp_path, "no-such-run")


def test_variant_state_round_trips_and_a_missing_variant_reads_none(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    assert store.variant_state("preset-a") is None
    state = VariantState(status="ready", detail="the preset loaded")
    store.write_variant_state("preset-a", state)
    assert store.variant_state("preset-a") == state
    assert (store.variant_dir("preset-a") / "state.json").is_file()


def test_a_variant_without_a_recorded_environment_reads_none_and_a_broken_one_is_an_error(
    tmp_path: Path,
) -> None:
    store = make_store(tmp_path)
    assert store.variant_environment("preset-a") is None
    store.write_json("variants/preset-a/environment.json", {"surprise": 1})
    with pytest.raises(RunStoreError, match="environment.json"):
        store.variant_environment("preset-a")


def test_variant_state_rejects_an_unknown_status_and_unknown_keys(tmp_path: Path) -> None:
    store = make_store(tmp_path)
    store.write_json("variants/preset-a/state.json", {"status": "exploded", "detail": None})
    with pytest.raises(RunStoreError):
        store.variant_state("preset-a")
    store.write_json("variants/preset-a/state.json", {"status": "ready", "detail": None, "surprise": 1})
    with pytest.raises(RunStoreError):
        store.variant_state("preset-a")
