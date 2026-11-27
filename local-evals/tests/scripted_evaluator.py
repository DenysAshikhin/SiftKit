"""The one evaluator test double: scripted outcomes and chosen failures, without Inspect."""

from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field

from pydantic import JsonValue, TypeAdapter

from local_evals.evaluators.base import EvaluatorError, LiveModel, RawLogRef, SampleInfo, TaskRunRequest
from local_evals.jsonio import canonical_json
from local_evals.records import EvaluatedSample, SampleStatus

RESULTS = TypeAdapter(list[EvaluatedSample])


@dataclass
class ScriptedEvaluator:
    """Implements the Evaluator protocol without Inspect: scripted outcomes, chosen failures."""

    name: str = "scripted"
    # (canonical JSON of the request model's overrides, "{}" for none or for the mock model; sample id)
    # -> a score in [0, 1], or a SampleStatus for an operational outcome. Unscripted samples score 1.0.
    outcomes: dict[tuple[str, str], float | SampleStatus] = field(default_factory=lambda: {})
    # By task id.
    population: dict[str, list[SampleInfo]] = field(default_factory=lambda: {})
    # 1-based call numbers that raise EvaluatorError.
    fail_on_call: set[int] = field(default_factory=lambda: set())
    # The 1-based call number that raises KeyboardInterrupt.
    interrupt_on_call: int | None = None
    calls: list[TaskRunRequest] = field(default_factory=lambda: [])
    # Sample ids scored with a changed content hash.
    drift: set[str] = field(default_factory=lambda: set())

    def list_samples(
        self, task: str, task_args: Mapping[str, JsonValue], factory: str, stratify_by: str | None
    ) -> list[SampleInfo]:
        return self.population[task]

    def run(self, request: TaskRunRequest) -> RawLogRef:
        self.calls.append(request)
        number = len(self.calls)
        if number == self.interrupt_on_call:
            raise KeyboardInterrupt
        if number in self.fail_on_call:
            raise EvaluatorError(f"Scripted failure on call {number}.")
        listed = {info.sample_id: info for info in self.population[request.task]}
        ids = list(request.sample_ids) if request.sample_ids is not None else list(listed)[: request.limit]
        overrides = "{}"
        if isinstance(request.model, LiveModel):
            overrides = canonical_json(dict(request.model.overrides))
        results = [self._sample(request.task, listed[sample_id], overrides) for sample_id in ids]
        request.log_dir.mkdir(parents=True, exist_ok=True)
        path = request.log_dir / "results.json"
        path.write_bytes(RESULTS.dump_json(results))
        return RawLogRef(self.name, path, request.task, request.primary_metric)

    def read_samples(self, log: RawLogRef) -> Iterator[EvaluatedSample]:
        yield from RESULTS.validate_json(log.path.read_bytes())

    def _sample(self, task: str, info: SampleInfo, overrides: str) -> EvaluatedSample:
        outcome = self.outcomes.get((overrides, info.sample_id), 1.0)
        score: float | None = None
        status: SampleStatus
        if isinstance(outcome, str):
            status = outcome
        else:
            score = outcome
            status = "correct" if outcome >= 1.0 else "incorrect"
        drifted = info.sample_id in self.drift
        return EvaluatedSample(
            task=task,
            task_version="1",
            sample_id=info.sample_id,
            dataset_revision=None,
            scorer="scripted",
            score_metric="scripted",
            score=score,
            status=status,
            prompt_tokens=10,
            output_tokens=5,
            reasoning_tokens=None,
            total_seconds=1.0,
            working_seconds=1.0,
            finish_reason="stop",
            model_calls=1,
            tool_calls=0,
            retries=None,
            error=None,
            metrics={"scripted": score} if score is not None else {},
            content_hash="f" * 64 if drifted else info.content_hash,
        )
