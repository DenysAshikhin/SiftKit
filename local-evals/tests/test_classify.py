import pytest
from pydantic import ValidationError

from local_evals.evaluators.base import classify_status, content_hash
from local_evals.records import EvaluatedSample, SampleRecord


def test_infrastructure_and_limits_outrank_the_score() -> None:
    assert (
        classify_status(
            errored=True,
            timed_out=False,
            input_too_long=False,
            output_truncated=False,
            score=1.0,
            override=None,
        )
        == "infra_error"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=True,
            input_too_long=False,
            output_truncated=False,
            score=None,
            override=None,
        )
        == "timeout"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=True,
            output_truncated=False,
            score=0.0,
            override=None,
        )
        == "input_too_long"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=False,
            output_truncated=False,
            score=None,
            override=None,
        )
        == "infra_error"
    )


def test_model_outcomes() -> None:
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=False,
            output_truncated=False,
            score=1.0,
            override=None,
        )
        == "correct"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=False,
            output_truncated=False,
            score=0.0,
            override=None,
        )
        == "incorrect"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=False,
            output_truncated=False,
            score=0.5,
            override=None,
        )
        == "incorrect"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=False,
            output_truncated=True,
            score=0.0,
            override=None,
        )
        == "truncated"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=False,
            output_truncated=True,
            score=1.0,
            override=None,
        )
        == "correct"
    )
    assert (
        classify_status(
            errored=False,
            timed_out=False,
            input_too_long=False,
            output_truncated=False,
            score=0.0,
            override="invalid_format",
        )
        == "invalid_format"
    )


def sample_dict(status: str = "correct") -> dict[str, object]:
    return {
        "task": "add",
        "task_version": None,
        "sample_id": "s1",
        "dataset_revision": None,
        "scorer": None,
        "score": 1.0,
        "status": status,
        "prompt_tokens": 10,
        "output_tokens": 5,
        "reasoning_tokens": None,
        "total_seconds": 1.5,
        "working_seconds": 1.2,
        "finish_reason": "stop",
        "model_calls": 1,
        "tool_calls": None,
        "retries": 0,
        "error": None,
        "metrics": {},
        "content_hash": "0" * 64,
    }


def test_a_sample_cannot_have_a_status_that_describes_work_that_did_not_run() -> None:
    # Work that did not run is an issue row (IssueCategory), not a sample status.
    for status in ("skipped", "unavailable"):
        with pytest.raises(ValidationError):
            EvaluatedSample.model_validate(sample_dict(status))


def test_content_hash_is_stable_for_equal_content_and_changes_with_any_part() -> None:
    base = content_hash("What is the capital of France?", ["Paris"], ["Paris", "London", "Berlin"])
    assert content_hash("What is the capital of France?", ["Paris"], ["Paris", "London", "Berlin"]) == base
    assert content_hash("What is the capital of Spain?", ["Paris"], ["Paris", "London", "Berlin"]) != base
    assert content_hash("What is the capital of France?", ["Madrid"], ["Paris", "London", "Berlin"]) != base
    assert content_hash("What is the capital of France?", ["Paris"], ["Paris", "London"]) != base


def test_a_sample_record_is_the_evaluated_sample_plus_run_context() -> None:
    sample = EvaluatedSample(
        task="add",
        task_version=None,
        sample_id="s1",
        dataset_revision=None,
        scorer=None,
        score_metric=None,
        score=1.0,
        status="correct",
        prompt_tokens=10,
        output_tokens=5,
        reasoning_tokens=None,
        total_seconds=1.5,
        working_seconds=1.2,
        finish_reason="stop",
        model_calls=1,
        tool_calls=None,
        retries=0,
        error=None,
        metrics={},
        content_hash="0" * 64,
    )
    record = SampleRecord(
        **sample.model_dump(),
        run_id="run-1",
        experiment_id=None,
        variant_id="v1",
        task_key="t1-entry",
        repeat=2,
        evaluator="inspect",
        seed=42,
        raw_log="log/s1",
        residency_hash="hash-1",
        generation_start=3,
        generation_end=3,
    )
    expected = sample.model_dump()
    expected.update(
        {
            "run_id": "run-1",
            "experiment_id": None,
            "variant_id": "v1",
            "task_key": "t1-entry",
            "repeat": 2,
            "evaluator": "inspect",
            "seed": 42,
            "raw_log": "log/s1",
            "residency_hash": "hash-1",
            "generation_start": 3,
            "generation_end": 3,
        }
    )
    assert record.model_dump() == expected
    with pytest.raises(ValidationError):
        SampleRecord.model_validate({**record.model_dump(), "surprise": "x"})
    # repeat is run context set by the runner, so an evaluator's sample never carries it.
    with pytest.raises(ValidationError):
        EvaluatedSample.model_validate({**sample.model_dump(), "repeat": 1})
