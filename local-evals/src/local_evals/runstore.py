"""One run's directory. Whole files are replaced atomically; only errors.jsonl is appended to."""

import os
import secrets
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import JsonValue, ValidationError

from local_evals.config import Strict
from local_evals.environment import Environment, VariantEnvironment, utc_text
from local_evals.jsonio import JSON_OBJECT, canonical_json, indented_json
from local_evals.manifest import ResolvedManifest
from local_evals.records import RunIssue, SampleRecord

RunStatus = Literal["running", "completed", "aborted_wall_cap", "paused_manual_swap"]

VariantStatus = Literal["awaiting_manual_swap", "ready", "infeasible", "completed"]


class RunState(Strict):
    """state.json: where the run stands and which manifest it runs."""

    status: RunStatus
    manifest_digest: str
    started_at_utc: str
    finished_at_utc: str | None


class VariantState(Strict):
    """variants/<id>/state.json: where a variant's load stands."""

    status: VariantStatus
    detail: str | None


class RunStoreError(Exception):
    """A run directory is missing or unreadable."""


def _file_key(task_key: str) -> str:
    """A task key as a file-name part; a slash is not allowed in a file name."""
    return task_key.replace("/", "__")


def _jsonl_line(record: dict[str, JsonValue]) -> str:
    """A JSONL line: the canonical JSON of the record plus a newline."""
    return canonical_json(record) + "\n"


class RunStore:
    def __init__(self, directory: Path) -> None:
        self.directory = directory

    @property
    def run_id(self) -> str:
        return self.directory.name

    @classmethod
    def create(cls, runs_root: Path, manifest: ResolvedManifest, now: datetime) -> "RunStore":
        run_id = f"{now.astimezone(UTC):%Y%m%dT%H%M%SZ}-{secrets.token_hex(3)}"
        directory = runs_root / run_id
        directory.mkdir(parents=True, exist_ok=False)
        store = cls(directory)
        store.write_json("manifest.resolved.json", manifest.model_dump(mode="json"))
        store.write_state(
            RunState(
                status="running",
                manifest_digest=manifest.digest(),
                started_at_utc=utc_text(now),
                finished_at_utc=None,
            )
        )
        return store

    @classmethod
    def open(cls, runs_root: Path, run_id: str) -> "RunStore":
        directory = runs_root / run_id
        if not (directory / "state.json").is_file():
            raise RunStoreError(f"Run {run_id!r} does not exist under {runs_root}.")
        return cls(directory)

    def manifest(self) -> ResolvedManifest:
        try:
            return ResolvedManifest.model_validate(self._read_json("manifest.resolved.json"))
        except ValidationError as error:
            raise RunStoreError(
                f"{self.directory / 'manifest.resolved.json'} does not hold a resolved manifest."
            ) from error

    def write_text(self, name: str, text: str) -> None:
        self._write_atomic(self.directory / name, text)

    def _write_atomic(self, target: Path, text: str) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(f"{target.name}.tmp")
        temporary.write_text(text, encoding="utf-8")
        os.replace(temporary, target)

    def write_json(self, name: str, payload: dict[str, JsonValue]) -> None:
        self.write_text(name, indented_json(payload))

    def _read_json(self, name: str) -> dict[str, JsonValue]:
        try:
            return JSON_OBJECT.validate_json((self.directory / name).read_text(encoding="utf-8"))
        except ValidationError as error:
            raise RunStoreError(f"{self.directory / name} does not hold a JSON object.") from error

    def _append_jsonl(self, name: str, record: dict[str, JsonValue]) -> None:
        with (self.directory / name).open("a", encoding="utf-8") as handle:
            handle.write(_jsonl_line(record))
            handle.flush()
            os.fsync(handle.fileno())

    def _read_jsonl(self, name: str) -> list[dict[str, JsonValue]]:
        """Reads complete lines only; a torn final line from an interrupted write is dropped."""
        path = self.directory / name
        if not path.is_file():
            return []
        text = path.read_text(encoding="utf-8")
        lines = text.split("\n")
        complete = lines if text.endswith("\n") else lines[:-1]
        rows: list[dict[str, JsonValue]] = []
        for number, line in enumerate(complete, start=1):
            if not line:
                continue
            try:
                rows.append(JSON_OBJECT.validate_json(line))
            except ValidationError as error:
                raise RunStoreError(f"{path} line {number} is not a JSON object.") from error
        return rows

    def samples(self) -> list[SampleRecord]:
        """Every row of samples.jsonl as a record; a row that is not one is an error naming it."""
        records: list[SampleRecord] = []
        for number, row in enumerate(self._read_jsonl("samples.jsonl"), start=1):
            try:
                records.append(SampleRecord.model_validate(row))
            except ValidationError as error:
                raise RunStoreError(
                    f"{self.directory / 'samples.jsonl'} row {number} is not a sample record."
                ) from error
        return records

    def write_environment(self, environment: Environment) -> None:
        self.write_json("environment.json", environment.model_dump(mode="json"))

    def environment(self) -> Environment:
        try:
            return Environment.model_validate(self._read_json("environment.json"))
        except ValidationError as error:
            raise RunStoreError(
                f"{self.directory / 'environment.json'} does not hold an environment."
            ) from error

    def append_issue(self, issue: RunIssue) -> None:
        self._append_jsonl("errors.jsonl", issue.model_dump(mode="json"))

    def issues(self) -> list[RunIssue]:
        """Every row of errors.jsonl as an issue; a row that is not one is an error naming it."""
        issues: list[RunIssue] = []
        for number, row in enumerate(self._read_jsonl("errors.jsonl"), start=1):
            try:
                issues.append(RunIssue.model_validate(row))
            except ValidationError as error:
                raise RunStoreError(
                    f"{self.directory / 'errors.jsonl'} row {number} is not a run issue."
                ) from error
        return issues

    def variant_dir(self, variant: str) -> Path:
        return self.directory / "variants" / variant

    def write_variant_state(self, variant: str, state: VariantState) -> None:
        self.write_json(f"variants/{variant}/state.json", state.model_dump(mode="json"))

    def variant_state(self, variant: str) -> VariantState | None:
        """None when the file does not exist; a file that does not validate is an error."""
        name = f"variants/{variant}/state.json"
        if not (self.directory / name).is_file():
            return None
        try:
            return VariantState.model_validate(self._read_json(name))
        except ValidationError as error:
            raise RunStoreError(f"{self.directory / name} does not hold a variant state.") from error

    def write_variant_environment(self, variant: str, environment: VariantEnvironment) -> None:
        self.write_json(f"variants/{variant}/environment.json", environment.model_dump(mode="json"))

    def variant_environment(self, variant: str) -> VariantEnvironment | None:
        """None when the file does not exist; a file that does not validate is an error."""
        name = f"variants/{variant}/environment.json"
        if not (self.directory / name).is_file():
            return None
        try:
            return VariantEnvironment.model_validate(self._read_json(name))
        except ValidationError as error:
            raise RunStoreError(f"{self.directory / name} does not hold a variant environment.") from error

    def unit_path(self, variant: str, task_key: str, repeat: int) -> Path:
        return self.directory / "units" / variant / f"{_file_key(task_key)}.r{repeat}.jsonl"

    def write_unit(
        self, variant: str, task_key: str, repeat: int, records: Sequence[dict[str, JsonValue]]
    ) -> None:
        text = "".join(_jsonl_line(record) for record in records)
        self._write_atomic(self.unit_path(variant, task_key, repeat), text)

    def has_unit(self, variant: str, task_key: str, repeat: int) -> bool:
        return self.unit_path(variant, task_key, repeat).is_file()

    def rebuild_samples(self) -> None:
        """samples.jsonl := the text of every unit file, sorted by path, replaced atomically."""
        unit_files = sorted(self.directory.glob("units/*/*.jsonl"))
        text = "".join(path.read_text(encoding="utf-8") for path in unit_files)
        self.write_text("samples.jsonl", text)

    def raw_dir(self, variant: str, evaluator: str, task_key: str, repeat: int) -> Path:
        return self.directory / "raw" / variant / evaluator / f"{_file_key(task_key)}" / f"r{repeat}"

    def set_aside_raw(self, variant: str, evaluator: str, task_key: str, repeat: int) -> None:
        """Moves a unit's earlier evaluator logs to r<n>.interrupted-<k>, k the first free number."""
        raw = self.raw_dir(variant, evaluator, task_key, repeat)
        if not raw.is_dir() or not any(raw.iterdir()):
            return
        number = 1
        while (raw.parent / f"{raw.name}.interrupted-{number}").exists():
            number += 1
        raw.rename(raw.parent / f"{raw.name}.interrupted-{number}")

    def state(self) -> RunState:
        try:
            return RunState.model_validate(self._read_json("state.json"))
        except ValidationError as error:
            raise RunStoreError(f"{self.directory / 'state.json'} does not hold a run state.") from error

    def write_state(self, state: RunState) -> None:
        self.write_json("state.json", state.model_dump(mode="json"))

    def reopen(self) -> None:
        """The run is running again and not finished."""
        self.write_state(self.state().model_copy(update={"status": "running", "finished_at_utc": None}))

    def finish(self, status: RunStatus, now: datetime) -> None:
        self.write_state(self.state().model_copy(update={"status": status, "finished_at_utc": utc_text(now)}))
