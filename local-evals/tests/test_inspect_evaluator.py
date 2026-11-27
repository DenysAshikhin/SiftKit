import dataclasses
import json
from pathlib import Path

import pytest
from inspect_ai import Task
from inspect_ai.model import ChatMessage, ChatMessageUser, Content, ContentImage, ContentText, ModelOutput
from inspect_ai.solver import Generate, Solver, TaskState, solver
from pydantic import JsonValue

from local_evals.config import GenerationProfile
from local_evals.evaluators.base import EvaluatorError, MockModel, RawLogRef, SampleInfo, TaskRunRequest
from local_evals.evaluators.inspect_eval import InspectEvaluator, input_text
from local_evals.jsonio import canonical_json, read_jsonl_models
from local_evals.paths import FIXTURES
from local_evals.tasks.inspect_bindings import structured_output
from local_evals.tasks.structured import STRUCTURED_FIXTURE, StructuredCase

CASES = read_jsonl_models(FIXTURES / STRUCTURED_FIXTURE, StructuredCase)
TASK = "local_evals/structured_output"
FACTORY = "local_evals.tasks.inspect_bindings:structured_output"
TOOLS_TASK = "local_evals/mock_tools"
TOOLS_FACTORY = "local_evals.tasks.inspect_bindings:mock_tools"
GENERATION = GenerationProfile(
    name="fixed-v1",
    temperature=1.0,
    top_p=0.95,
    top_k=20,
    min_p=0.0,
    seed=42,
    enable_thinking=True,
    reasoning_effort="xhigh",
)


def request(log_dir: Path, outputs: list[str | ModelOutput], limit: int | None = 3) -> TaskRunRequest:
    custom: list[ModelOutput] = []
    for text in outputs:
        custom.append(ModelOutput.from_content("mockllm/model", text) if isinstance(text, str) else text)
    return TaskRunRequest(
        task=TASK,
        factory=FACTORY,
        task_args={},
        model=MockModel(evaluator_args={"custom_outputs": custom}),
        sample_ids=None,
        limit=limit,
        generation=GENERATION,
        max_tokens=256,
        max_retries=1,
        timeout_seconds=60,
        log_dir=log_dir,
        primary_metric=None,
    )


def test_structured_task_runs_and_normalizes_correct_invalid_and_wrong(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    wrong = json.dumps({**CASES[2].expected, "room": "C9"})
    log = evaluator.run(request(tmp_path / "log", [json.dumps(CASES[0].expected), "Sure! {}", wrong]))

    assert log.path.suffix == ".eval" and log.path.is_file() and log.task == TASK
    samples = sorted(evaluator.read_samples(log), key=lambda sample: sample.sample_id)
    assert [(sample.sample_id, sample.status, sample.score) for sample in samples] == [
        ("so-001", "correct", 1.0),
        ("so-002", "invalid_format", 0.0),
        ("so-003", "incorrect", 0.0),
    ]
    assert all(sample.task == TASK for sample in samples)
    assert all(sample.scorer == "structured_scorer" and sample.model_calls == 1 for sample in samples)
    assert all(sample.score_metric == "structured_scorer" for sample in samples)
    assert samples[0].finish_reason == "stop"


def test_a_cut_off_answer_is_truncated_and_an_overlong_prompt_is_input_too_long(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    # Schema-valid but wrong value, so the scorer's invalid_format override stays out of the way.
    cut_off = json.dumps({**CASES[0].expected, "shipping": "standard"})
    outputs: list[str | ModelOutput] = [
        ModelOutput.from_content(model="mockllm/model", content=cut_off, stop_reason="max_tokens"),
        ModelOutput.from_content(model="mockllm/model", content="{}", stop_reason="model_length"),
    ]
    log = evaluator.run(request(tmp_path / "log", outputs, limit=2))
    samples = sorted(evaluator.read_samples(log), key=lambda sample: sample.sample_id)
    assert [(sample.sample_id, sample.status, sample.finish_reason) for sample in samples] == [
        ("so-001", "truncated", "max_tokens"),
        ("so-002", "input_too_long", "model_length"),
    ]


def test_selected_sample_ids_run_exactly_those_samples(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    selected = dataclasses.replace(
        request(tmp_path / "log", ["{}", "{}"], limit=None), sample_ids=["so-005", "so-002"]
    )
    samples = list(evaluator.read_samples(evaluator.run(selected)))
    assert sorted(sample.sample_id for sample in samples) == ["so-002", "so-005"]


def test_unbuildable_factories_and_missing_strata_keys_are_evaluator_errors(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()

    def listed(
        factory: str, task_args: dict[str, JsonValue] | None = None, stratify_by: str | None = None
    ) -> list[SampleInfo]:
        return evaluator.list_samples(TASK, task_args or {}, factory, stratify_by)

    with pytest.raises(EvaluatorError, match="structured_output"):
        listed("not-a-module-function")
    with pytest.raises(EvaluatorError, match=r"not\.a\.module"):
        listed("not.a.module:task")
    with pytest.raises(EvaluatorError, match="absent"):
        listed("local_evals.tasks.inspect_bindings:absent")
    with pytest.raises(EvaluatorError, match="did not return an Inspect Task"):
        listed("builtins:dict")
    with pytest.raises(EvaluatorError, match=r"structured_output.*TypeError"):
        listed(FACTORY, {"bogus": 1})
    with pytest.raises(EvaluatorError, match="difficulty"):
        listed(FACTORY, None, "difficulty")

    with pytest.raises(EvaluatorError) as run_error:
        evaluator.run(dataclasses.replace(request(tmp_path / "log", []), factory="not.a.module:task"))
    with pytest.raises(EvaluatorError) as list_error:
        listed("not.a.module:task")
    assert str(run_error.value) == str(list_error.value)


def test_an_unreadable_log_is_an_evaluator_error(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    broken = tmp_path / "broken.eval"
    broken.write_bytes(b"not a log")
    with pytest.raises(EvaluatorError, match="broken.eval"):
        list(evaluator.read_samples(RawLogRef("inspect", broken, TASK, None)))
    missing = tmp_path / "missing.eval"
    with pytest.raises(EvaluatorError, match="missing.eval"):
        list(evaluator.read_samples(RawLogRef("inspect", missing, TASK, None)))


def test_two_runs_into_one_log_directory_each_return_their_own_log(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    log_dir = tmp_path / "log"
    first = evaluator.run(request(log_dir, [json.dumps(CASES[0].expected)], limit=1))
    second = evaluator.run(request(log_dir, ["Sure! {}"], limit=1))
    assert first.path != second.path
    assert first.path.is_file() and second.path.is_file()
    assert [sample.status for sample in evaluator.read_samples(first)] == ["correct"]
    assert [sample.status for sample in evaluator.read_samples(second)] == ["invalid_format"]


def test_samples_carry_metrics_and_a_content_hash_that_follows_the_content(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    first = sorted(
        evaluator.read_samples(evaluator.run(request(tmp_path / "a", ["{}", "{}"], limit=2))),
        key=lambda sample: sample.sample_id,
    )
    again = sorted(
        evaluator.read_samples(evaluator.run(request(tmp_path / "b", ["{}", "{}"], limit=2))),
        key=lambda sample: sample.sample_id,
    )

    assert first[0].metrics == {"structured_scorer": 0.0}
    assert len(first[0].content_hash) == 64 and first[0].content_hash != first[1].content_hash
    assert [sample.content_hash for sample in first] == [sample.content_hash for sample in again]


def test_list_samples_matches_what_a_run_scores_and_calls_no_model(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    listed = evaluator.list_samples(TASK, {}, FACTORY, None)
    assert [info.sample_id for info in listed] == [case.id for case in CASES]
    assert all(info.stratum is None for info in listed)

    scored = {
        sample.sample_id: sample.content_hash
        for sample in evaluator.read_samples(evaluator.run(request(tmp_path / "log", ["{}"] * 6, limit=None)))
    }
    assert {info.sample_id: info.content_hash for info in listed} == scored


def test_a_missing_named_metric_does_not_hide_the_limit_that_fired(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    wanted = dataclasses.replace(
        request(
            tmp_path / "log",
            [ModelOutput.from_content(model="mockllm/model", content="{}", stop_reason="model_length")],
            limit=1,
        ),
        primary_metric="structured_scorer.absent",
    )
    sample = next(iter(evaluator.read_samples(evaluator.run(wanted))))
    assert sample.status == "input_too_long" and sample.score is None
    assert sample.error is not None and "structured_scorer.absent" in sample.error


def test_naming_the_primary_metric_gives_the_same_score_and_status_as_the_default(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    outputs: list[str | ModelOutput] = [
        json.dumps(CASES[0].expected),
        json.dumps({**CASES[1].expected, "severity": "low"}),
    ]
    base = request(tmp_path / "log", outputs, limit=2)
    default = sorted(evaluator.read_samples(evaluator.run(base)), key=lambda sample: sample.sample_id)
    named = sorted(
        evaluator.read_samples(
            evaluator.run(
                dataclasses.replace(base, log_dir=tmp_path / "log-named", primary_metric="structured_scorer")
            )
        ),
        key=lambda sample: sample.sample_id,
    )
    assert [(sample.sample_id, sample.status, sample.score) for sample in default] == [
        ("so-001", "correct", 1.0),
        ("so-002", "incorrect", 0.0),
    ]
    assert [(sample.sample_id, sample.status, sample.score) for sample in named] == [
        (sample.sample_id, sample.status, sample.score) for sample in default
    ]


def test_a_dict_valued_tool_score_gives_every_metric_and_counts_tool_calls(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()

    def tools_request(log_dir: Path, outputs: list[str | ModelOutput], sample_id: str) -> TaskRunRequest:
        return dataclasses.replace(
            request(log_dir, outputs, limit=None),
            task=TOOLS_TASK,
            factory=TOOLS_FACTORY,
            sample_ids=[sample_id],
            primary_metric="mock_tools_scorer.correct",
        )

    (no_tool,) = evaluator.read_samples(evaluator.run(tools_request(tmp_path / "a", ["51"], "tool-011")))
    assert (no_tool.sample_id, no_tool.status, no_tool.score) == ("tool-011", "correct", 1.0)
    assert (no_tool.scorer, no_tool.score_metric) == ("mock_tools_scorer", "mock_tools_scorer.correct")
    assert no_tool.metrics == {
        "mock_tools_scorer.correct": 1.0,
        "mock_tools_scorer.calls_correct": 1.0,
        "mock_tools_scorer.answer_correct": 1.0,
    }

    weather: list[str | ModelOutput] = [
        ModelOutput.for_tool_call("mockllm/model", "get_weather", {"city": "Oslo"}),
        "4C and snow",
    ]
    (single,) = evaluator.read_samples(evaluator.run(tools_request(tmp_path / "b", weather, "tool-001")))
    assert (single.sample_id, single.status, single.tool_calls) == ("tool-001", "correct", 1)


def test_the_mock_tool_task_lists_twelve_samples_in_five_strata() -> None:
    listed = InspectEvaluator().list_samples(TOOLS_TASK, {}, TOOLS_FACTORY, "category")
    assert len(listed) == 12
    assert {info.stratum for info in listed} == {"single", "parallel", "dependent", "tool_error", "no_tool"}


def test_input_text_reads_strings_and_text_parts_and_rejects_non_text_parts() -> None:
    assert input_text("a plain prompt") == "a plain prompt"
    how_are_you: list[Content] = [ContentText(text="how "), ContentText(text="are you")]
    messages: list[ChatMessage] = [
        ChatMessageUser(role="user", content="hello"),
        ChatMessageUser(role="user", content=how_are_you),
    ]
    assert input_text(messages) == canonical_json([["user", "hello"], ["user", "how are you"]])
    image_parts: list[Content] = [
        ContentText(text="look"),
        ContentImage(image="https://example.com/photo.png"),
    ]
    with_image: ChatMessage = ChatMessageUser(role="user", content=image_parts)
    with pytest.raises(EvaluatorError, match="ContentImage"):
        input_text([with_image])


def three_epoch_structured_output() -> Task:
    """The structured task declaring epochs of its own, as some upstream tasks do."""
    built = structured_output()
    return Task(dataset=built.dataset, solver=built.solver, scorer=built.scorer, epochs=3)


def test_a_task_declaring_its_own_epochs_scores_each_sample_once(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    epochs = dataclasses.replace(
        request(tmp_path / "log", ["{}"] * 6, limit=2),
        factory="tests.test_inspect_evaluator:three_epoch_structured_output",
    )
    samples = list(evaluator.read_samples(evaluator.run(epochs)))
    assert sorted(sample.sample_id for sample in samples) == ["so-001", "so-002"]


def test_a_missing_primary_metric_is_an_infrastructure_error_that_names_what_exists(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    wanted = dataclasses.replace(
        request(tmp_path / "log", ["{}"], limit=1), primary_metric="structured_scorer.absent"
    )
    sample = next(iter(evaluator.read_samples(evaluator.run(wanted))))
    assert sample.status == "infra_error" and sample.score is None
    assert (
        sample.error is not None
        and "structured_scorer.absent" in sample.error
        and "structured_scorer" in sample.error
    )


@solver
def refused_request() -> Solver:
    async def solve(state: TaskState, generate: Generate) -> TaskState:
        raise RuntimeError("model call refused")

    return solve


def structured_output_with_a_refused_request() -> Task:
    """The structured task failing before any model output, as a request the engine rejects does."""
    built = structured_output()
    return Task(dataset=built.dataset, solver=refused_request(), scorer=built.scorer)


def test_a_sample_that_failed_before_any_model_output_is_an_infrastructure_error(tmp_path: Path) -> None:
    evaluator = InspectEvaluator()
    refused = dataclasses.replace(
        request(tmp_path / "log", ["{}"], limit=1),
        factory="tests.test_inspect_evaluator:structured_output_with_a_refused_request",
    )
    sample = next(iter(evaluator.read_samples(evaluator.run(refused))))
    assert sample.status == "infra_error" and sample.score is None
    assert sample.finish_reason is None
    assert sample.error is not None and "model call refused" in sample.error
