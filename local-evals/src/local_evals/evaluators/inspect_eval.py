# pyright: reportUnknownVariableType=false
"""Adapter to Inspect AI. With tasks/inspect_bindings.py, the only code that imports inspect_ai."""

import importlib
from collections.abc import Iterator, Mapping
from pathlib import Path

from inspect_ai import Task
from inspect_ai import eval as inspect_eval
from inspect_ai.dataset import Sample
from inspect_ai.log import EvalLog, EvalSample, read_eval_log
from inspect_ai.model import ChatMessage, Content, ContentText
from inspect_ai.scorer import Score, value_to_float
from pydantic import JsonValue

from local_evals.config import GenerationProfile
from local_evals.evaluators.base import (
    EvaluatorError,
    LiveModel,
    RawLogRef,
    SampleInfo,
    TaskRunRequest,
    classify_status,
    content_hash,
)
from local_evals.jsonio import canonical_json
from local_evals.records import EvaluatedSample, SampleStatus
from local_evals.siftkit import overrides_headers

# Inspect's conventions for model strings live here, behind the LiveModel/MockModel boundary.
PROVIDER = "siftbench"


def _build_task(task: str, task_args: Mapping[str, JsonValue], factory: str) -> Task:
    """The one way a task is built: import the factory's module and call the named function."""
    module_name, separator, function_name = factory.partition(":")
    if not separator or not module_name or not function_name:
        raise EvaluatorError(f"Cannot build {task!r}: factory {factory!r} is not 'module:function'.")
    try:
        module = importlib.import_module(module_name)
    except ImportError as error:
        raise EvaluatorError(
            f"Cannot build {task!r}: factory {factory!r} has no importable module: {error}"
        ) from error
    attribute: object = getattr(module, function_name, None)
    if not callable(attribute):
        raise EvaluatorError(
            f"Cannot build {task!r}: factory {factory!r} names no callable {function_name!r}."
        )
    try:
        built: object = attribute(**dict(task_args))
    except Exception as error:  # third-party code may load a dataset, so it can raise anything
        raise EvaluatorError(
            f"Cannot build {task!r}: factory {factory!r} raised {type(error).__name__}: {error}"
        ) from error
    if not isinstance(built, Task):
        raise EvaluatorError(f"Cannot build {task!r}: factory {factory!r} did not return an Inspect Task.")
    return built


def _extra_body(generation: GenerationProfile) -> dict[str, JsonValue]:
    template: dict[str, JsonValue] = {"enable_thinking": generation.enable_thinking}
    if generation.enable_thinking and generation.reasoning_effort is not None:
        template["reasoning_effort"] = generation.reasoning_effort
    body: dict[str, JsonValue] = {"chat_template_kwargs": template}
    if generation.top_k is not None:
        body["top_k"] = generation.top_k
    if generation.min_p is not None:
        body["min_p"] = generation.min_p
    return body


def _status_override(claimed: object) -> SampleStatus | None:
    """A scorer may mark a failure as the model's formatting or truncation; nothing else is overridable."""
    if claimed == "invalid_format":
        return "invalid_format"
    if claimed == "truncated":
        return "truncated"
    return None


def _metrics(scores: Mapping[str, Score]) -> dict[str, float]:
    """Every numeric score component; a dict-valued score contributes its <scorer>.<key> entries."""
    to_float = value_to_float()
    metrics: dict[str, float] = {}
    for name, score in scores.items():
        value = score.value
        if isinstance(value, str | int | float | bool):
            metrics[name] = to_float(value)
        elif isinstance(value, Mapping):
            for key, entry in value.items():
                if entry is not None:
                    metrics[f"{name}.{key}"] = to_float(entry)
    return metrics


def input_text(sample_input: str | list[ChatMessage]) -> str:
    """A string input as is; a message list becomes the canonical JSON of [role, text] pairs."""
    if isinstance(sample_input, str):
        return sample_input
    pairs: list[JsonValue] = []
    for message in sample_input:
        pairs.append([message.role, _text(message.content)])
    return canonical_json(pairs)


def _text(content: str | list[Content]) -> str:
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for part in content:
        if isinstance(part, ContentText):
            parts.append(part.text)
        else:
            raise EvaluatorError(f"Sample input holds a non-text content part ({type(part).__name__}).")
    return "".join(parts)


def _target(target: str | list[str]) -> list[str]:
    return [target] if isinstance(target, str) else list(target)


def _sample_id(task: str, sample: Sample) -> str:
    if sample.id is None:
        raise EvaluatorError(f"Cannot list {task!r}: a sample has no id, so it cannot be frozen.")
    return str(sample.id)


def _stratum(task: str, sample: Sample, stratify_by: str | None) -> str | None:
    if stratify_by is None:
        return None
    metadata = sample.metadata or {}
    if stratify_by not in metadata:
        raise EvaluatorError(
            f"Cannot list {task!r}: sample {sample.id!r} has no metadata key {stratify_by!r}."
        )
    return str(metadata[stratify_by])


class InspectEvaluator:
    name = "inspect"

    def list_samples(
        self, task: str, task_args: Mapping[str, JsonValue], factory: str, stratify_by: str | None
    ) -> list[SampleInfo]:
        """The task's dataset without a model: one SampleInfo per sample, in dataset order."""
        built = _build_task(task, task_args, factory)
        return [
            SampleInfo(
                sample_id=_sample_id(task, sample),
                content_hash=content_hash(
                    input_text(sample.input), _target(sample.target), sample.choices or []
                ),
                stratum=_stratum(task, sample, stratify_by),
            )
            for sample in built.dataset
        ]

    def run(self, request: TaskRunRequest) -> RawLogRef:
        task = _build_task(request.task, request.task_args, request.factory)
        request.log_dir.mkdir(parents=True, exist_ok=True)
        extra_headers: dict[str, str] | None
        if isinstance(request.model, LiveModel):
            model = f"openai-api/{PROVIDER}/{request.model.preset}"
            base_url: str | None = request.model.endpoint.base_url
            model_args: dict[str, object] = {"api_key": request.model.api_key or "local"}
            if request.model.emulate_tools:
                model_args["emulate_tools"] = True
            extra_headers = overrides_headers(request.model.overrides) or None
            connections = request.model.connections
        else:
            model = "mockllm/model"
            base_url = None
            model_args = dict(request.model.evaluator_args)
            extra_headers = None
            connections = 1
        logs = inspect_eval(
            tasks=task,
            model=model,
            model_base_url=base_url,
            model_args=model_args,
            sample_id=list(request.sample_ids) if request.sample_ids is not None else None,
            limit=request.limit,
            # Repeats are the runner's units; a task's own epochs would score each sample id more than once.
            epochs=1,
            log_dir=str(request.log_dir),
            log_format="eval",
            display="none",
            fail_on_error=False,
            max_samples=connections,
            max_connections=connections,
            max_retries=request.max_retries,
            timeout=request.timeout_seconds,
            max_tokens=request.max_tokens,
            temperature=request.generation.temperature,
            top_p=request.generation.top_p,
            seed=request.generation.seed,
            extra_body=_extra_body(request.generation),
            extra_headers=extra_headers,
        )
        if not logs:
            raise EvaluatorError(f"Inspect wrote no log for {request.task} in {request.log_dir}.")
        # A local log's location is a plain filesystem path, not a URI.
        return RawLogRef(self.name, Path(logs[0].location), request.task, request.primary_metric)

    def read_samples(self, log: RawLogRef) -> Iterator[EvaluatedSample]:
        try:
            eval_log = read_eval_log(str(log.path))
        except (OSError, ValueError) as error:
            raise EvaluatorError(f"Cannot read {log.path}: {error}") from error
        if eval_log.samples is None:
            raise EvaluatorError(f"{log.path} holds no samples (status {eval_log.status}).")
        for sample in eval_log.samples:
            yield _normalize(eval_log, sample, log.task, log.primary_metric)


def _normalize(
    eval_log: EvalLog, sample: EvalSample, task: str, primary_metric: str | None
) -> EvaluatedSample:
    metrics = _metrics(sample.scores or {})
    scorer_name: str | None = None
    override: SampleStatus | None = None
    if sample.scores:
        scorer_name, first = next(iter(sample.scores.items()))
        override = _status_override((first.metadata or {}).get("status"))
    metric_name = primary_metric if primary_metric is not None else scorer_name
    score = metrics.get(metric_name) if metric_name is not None else None
    metric_error: str | None = None
    if primary_metric is not None and primary_metric not in metrics:
        # A missing named metric is a gap in the run, so it outranks any status the scorer claims.
        override = None
        metric_error = (
            f"Primary metric '{primary_metric}' is missing from the sample scores; "
            f"available: {', '.join(sorted(metrics)) if metrics else 'none'}"
        )
    usage = sample.output.usage
    # A sample that failed before any model output has no choice to read a stop reason from.
    stop_reason = sample.output.choices[0].stop_reason if sample.output.choices else None
    limit_type = sample.limit.type if sample.limit is not None else None
    return EvaluatedSample(
        task=task,
        task_version=str(eval_log.eval.task_version),
        sample_id=str(sample.id),
        # Inspect exposes no dataset revision; the pinned evaluator release stands in for it.
        dataset_revision=None,
        scorer=scorer_name,
        score_metric=metric_name,
        score=score,
        status=classify_status(
            errored=sample.error is not None,
            timed_out=limit_type in ("time", "working"),
            input_too_long=stop_reason == "model_length",
            output_truncated=stop_reason == "max_tokens",
            score=score,
            override=override,
        ),
        prompt_tokens=usage.input_tokens if usage is not None else None,
        output_tokens=usage.output_tokens if usage is not None else None,
        reasoning_tokens=usage.reasoning_tokens if usage is not None else None,
        total_seconds=sample.total_time,
        working_seconds=sample.working_time,
        finish_reason=stop_reason,
        model_calls=sum(1 for event in sample.events if event.event == "model"),
        tool_calls=sum(1 for event in sample.events if event.event == "tool"),
        # Inspect does not expose per-sample HTTP retries.
        retries=None,
        error=sample.error.message if sample.error is not None else metric_error,
        metrics=metrics,
        content_hash=content_hash(input_text(sample.input), _target(sample.target), sample.choices or []),
    )
