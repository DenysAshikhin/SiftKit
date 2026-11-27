"""The boundary every evaluation harness is adapted to. Nothing here imports a harness."""

from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from pydantic import JsonValue

from local_evals.config import Endpoint, GenerationProfile
from local_evals.jsonio import digest_of
from local_evals.records import EvaluatedSample, SampleStatus


class EvaluatorError(Exception):
    """The evaluator could not run a task or its log could not be read."""


@dataclass(frozen=True)
class LiveModel:
    """A model preset served by the benchmark route at a validated loopback endpoint."""

    preset: str
    endpoint: Endpoint
    api_key: str | None
    # Preset overrides naming the variant; empty for the saved preset.
    overrides: Mapping[str, JsonValue]
    # Tools are described in the prompt and parsed from the reply instead of sent natively.
    emulate_tools: bool
    # Samples sent at once: the variant's resolved ParallelSlots.
    connections: int


@dataclass(frozen=True)
class MockModel:
    # Arguments for the evaluator's own mock model; their meaning belongs to that evaluator.
    evaluator_args: Mapping[str, object]


ModelRef = LiveModel | MockModel


@dataclass(frozen=True)
class TaskRunRequest:
    task: str
    # The "module:function" factory that builds this task, from the catalogue entry.
    factory: str
    task_args: Mapping[str, JsonValue]
    model: ModelRef
    # None runs the task's own sample order, capped by `limit`.
    sample_ids: Sequence[str] | None
    limit: int | None
    generation: GenerationProfile
    max_tokens: int
    max_retries: int
    timeout_seconds: int
    log_dir: Path
    # None: the first scorer's scalar value.
    primary_metric: str | None


@dataclass(frozen=True)
class RawLogRef:
    evaluator: str
    path: Path
    # The task id as requested, so normalized samples carry the catalogue id, not the harness's own name.
    task: str
    # Carried from the request, so reading the log needs nothing else.
    primary_metric: str | None


@dataclass(frozen=True)
class SampleInfo:
    """One dataset sample as it can be frozen: id, content hash, and stratum."""

    sample_id: str
    content_hash: str
    stratum: str | None


class Evaluator(Protocol):
    name: str

    def list_samples(
        self, task: str, task_args: Mapping[str, JsonValue], factory: str, stratify_by: str | None
    ) -> list[SampleInfo]: ...

    def run(self, request: TaskRunRequest) -> RawLogRef: ...

    def read_samples(self, log: RawLogRef) -> Iterator[EvaluatedSample]: ...


def classify_status(
    *,
    errored: bool,
    timed_out: bool,
    input_too_long: bool,
    output_truncated: bool,
    score: float | None,
    override: SampleStatus | None,
) -> SampleStatus:
    """Maps one sample to a status. Infrastructure and limits outrank the score."""
    if errored:
        return "infra_error"
    if timed_out:
        return "timeout"
    if input_too_long:
        return "input_too_long"
    if override is not None:
        return override
    if score is None:
        return "infra_error"
    if score >= 1.0:
        return "correct"
    return "truncated" if output_truncated else "incorrect"


def content_hash(input_text: str, target: Sequence[str], choices: Sequence[str]) -> str:
    """SHA-256 of the canonical JSON of (input, target, choices); identifies what was asked."""
    triple: JsonValue = [input_text, [*target], [*choices]]
    return digest_of(triple)
