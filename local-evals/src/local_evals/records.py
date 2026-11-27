"""Normalized per-sample outcome, independent of the evaluator that produced it."""

from typing import Literal, get_args

from pydantic import BaseModel, ConfigDict

SampleStatus = Literal[
    "correct",
    "incorrect",
    "invalid_format",
    "truncated",
    "input_too_long",
    "timeout",
    "infra_error",
]
STATUS_ORDER: tuple[SampleStatus, ...] = get_args(SampleStatus)

# Outcomes the model produced. Everything else is operational and never counts as a wrong answer.
MODEL_OUTCOMES: frozenset[SampleStatus] = frozenset({"correct", "incorrect", "invalid_format", "truncated"})


class EvaluatedSample(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    task: str
    task_version: str | None
    sample_id: str
    dataset_revision: str | None
    scorer: str | None
    # The metric `score` was read from: the named primary metric, else the first scorer's name.
    score_metric: str | None
    score: float | None
    status: SampleStatus
    prompt_tokens: int | None
    output_tokens: int | None
    reasoning_tokens: int | None
    total_seconds: float | None
    working_seconds: float | None
    finish_reason: str | None
    model_calls: int | None
    tool_calls: int | None
    retries: int | None
    error: str | None
    # Every numeric score component: the scorer, or <scorer>.<key> for a dict-valued score.
    metrics: dict[str, float]
    # Identifies what was asked, independent of the harness; lets frozen samples be re-verified.
    content_hash: str


class SampleRecord(EvaluatedSample):
    run_id: str
    experiment_id: str | None
    variant_id: str
    evaluator: str
    seed: int | None
    raw_log: str
    residency_hash: str | None
    # Runtime generation read before and after the task; a difference means the model was reloaded.
    generation_start: int | None
    generation_end: int | None
    # Run context set by the runner: the suite entry's key (`task` is the task id) and 1..repeats.
    task_key: str
    repeat: int


IssueCategory = Literal["skipped", "unavailable", "infra_error"]


class RunIssue(BaseModel):
    """One errors.jsonl row: work that produced no samples, and why."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    variant: str
    # The task key; None when the issue concerns the whole variant.
    task: str | None
    category: IssueCategory
    detail: str
