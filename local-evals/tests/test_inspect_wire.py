import json
import threading
from pathlib import Path

import pytest

from local_evals.config import Endpoint, GenerationProfile
from local_evals.evaluators.base import LiveModel, TaskRunRequest
from local_evals.evaluators.inspect_eval import InspectEvaluator
from tests.capture_server import Captured, capture_server

FACTORY = "local_evals.tasks.inspect_bindings:structured_output"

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


def test_the_generation_profile_and_output_budget_reach_the_endpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with capture_server() as server:
        monkeypatch.delenv("SIFTBENCH_BASE_URL", raising=False)
        monkeypatch.delenv("SIFTBENCH_API_KEY", raising=False)
        model = LiveModel(
            preset="preset-a",
            endpoint=Endpoint(base_url=server.base_url, api_key_env=None),
            api_key="local",
            overrides={},
            emulate_tools=False,
            connections=1,
        )
        evaluator = InspectEvaluator()
        log = evaluator.run(
            TaskRunRequest(
                task="local_evals/structured_output",
                factory=FACTORY,
                task_args={},
                model=model,
                sample_ids=["so-001"],
                limit=None,
                generation=GENERATION,
                max_tokens=256,
                max_retries=1,
                timeout_seconds=60,
                log_dir=tmp_path / "log",
                primary_metric=None,
            )
        )
        samples = list(evaluator.read_samples(log))

    assert [(sample.sample_id, sample.status, sample.prompt_tokens) for sample in samples] == [
        ("so-001", "invalid_format", 3),
    ]
    assert len(server.chat_requests()) == 1
    sent = server.chat_requests()[0]
    assert sent.path == "/bench/v1/chat/completions"
    assert sent.headers["authorization"] == "Bearer local"
    assert sent.body["model"] == "preset-a"
    assert sent.body.get("max_tokens", sent.body.get("max_completion_tokens")) == 256
    assert (sent.body["temperature"], sent.body["top_p"], sent.body["seed"]) == (1.0, 0.95, 42)
    assert (sent.body["top_k"], sent.body["min_p"]) == (20, 0.0)
    assert sent.body["chat_template_kwargs"] == {"enable_thinking": True, "reasoning_effort": "xhigh"}


def test_variant_overrides_reach_the_endpoint_as_a_header(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("SIFTBENCH_BASE_URL", raising=False)
    monkeypatch.delenv("SIFTBENCH_API_KEY", raising=False)
    with capture_server() as server:
        endpoint = Endpoint(base_url=server.base_url, api_key_env=None)
        InspectEvaluator().run(
            TaskRunRequest(
                task="local_evals/structured_output",
                factory=FACTORY,
                task_args={},
                model=LiveModel(
                    preset="preset-a",
                    endpoint=endpoint,
                    api_key=None,
                    overrides={"NumCtx": 32768},
                    emulate_tools=False,
                    connections=1,
                ),
                sample_ids=["so-001"],
                limit=None,
                generation=GENERATION,
                max_tokens=256,
                max_retries=1,
                timeout_seconds=60,
                log_dir=tmp_path / "log",
                primary_metric=None,
            )
        )
    assert server.chat_requests()[0].headers["x-siftkit-bench-overrides"] == '{"NumCtx":32768}'


def test_a_model_sends_as_many_samples_at_once_as_its_connections(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("SIFTBENCH_BASE_URL", raising=False)
    monkeypatch.delenv("SIFTBENCH_API_KEY", raising=False)
    # Two connections pass the barrier together; one waits out its timeout, alone in flight.
    for connections, timeout in ((2, 30.0), (1, 1.0)):
        with capture_server(overlap=threading.Barrier(2, timeout=timeout)) as server:
            InspectEvaluator().run(
                TaskRunRequest(
                    task="local_evals/structured_output",
                    factory=FACTORY,
                    task_args={},
                    model=LiveModel(
                        preset="preset-a",
                        endpoint=Endpoint(base_url=server.base_url, api_key_env=None),
                        api_key=None,
                        overrides={},
                        emulate_tools=False,
                        connections=connections,
                    ),
                    sample_ids=["so-001", "so-002"],
                    limit=None,
                    generation=GENERATION,
                    max_tokens=256,
                    max_retries=1,
                    timeout_seconds=60,
                    log_dir=tmp_path / str(connections),
                    primary_metric=None,
                )
            )
        assert len(server.chat_requests()) == 2
        assert server.max_in_flight == connections


def test_native_tools_go_in_the_tools_field_and_emulated_tools_go_in_the_messages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("SIFTBENCH_BASE_URL", raising=False)
    monkeypatch.delenv("SIFTBENCH_API_KEY", raising=False)
    sent: dict[bool, Captured] = {}
    for emulate_tools in (False, True):
        with capture_server("It is 4C with snow.") as server:
            endpoint = Endpoint(base_url=server.base_url, api_key_env=None)
            InspectEvaluator().run(
                TaskRunRequest(
                    task="local_evals/mock_tools",
                    factory="local_evals.tasks.inspect_bindings:mock_tools",
                    task_args={},
                    model=LiveModel(
                        preset="preset-a",
                        endpoint=endpoint,
                        api_key=None,
                        overrides={},
                        emulate_tools=emulate_tools,
                        connections=1,
                    ),
                    sample_ids=["tool-001"],
                    limit=None,
                    generation=GENERATION,
                    max_tokens=256,
                    max_retries=1,
                    timeout_seconds=60,
                    log_dir=tmp_path / str(emulate_tools),
                    primary_metric="mock_tools_scorer.correct",
                )
            )
        sent[emulate_tools] = server.chat_requests()[0]

    native_tools = json.dumps(sent[False].body["tools"])
    assert "get_weather" in native_tools and "lookup_order" in native_tools
    assert "get_weather" not in json.dumps(sent[False].body["messages"])

    assert "tools" not in sent[True].body
    messages = json.dumps(sent[True].body["messages"])
    assert "get_weather" in messages and "lookup_order" in messages
