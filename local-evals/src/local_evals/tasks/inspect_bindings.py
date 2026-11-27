"""Inspect wrappers over the plain task functions in this package. No scoring logic lives here."""

from collections.abc import Generator
from contextlib import contextmanager

from inspect_ai import Task, task
from inspect_ai.dataset import MemoryDataset, Sample
from inspect_ai.model import ChatMessage, ChatMessageAssistant, ChatMessageTool
from inspect_ai.scorer import Score, Scorer, Target, accuracy, scorer, stderr
from inspect_ai.solver import Generate, Solver, TaskState, generate, solver
from inspect_ai.tool import ToolDef, ToolError

from local_evals.jsonio import JSON_OBJECT, read_jsonl_models
from local_evals.paths import FIXTURES
from local_evals.tasks.structured import (
    STRUCTURED_FIXTURE,
    StructuredCase,
    render_prompt,
    score_structured,
)
from local_evals.tasks.tools import (
    TOOL_NAMES,
    TOOLS_FIXTURE,
    ObservedCall,
    ToolCase,
    ToolFailure,
    check_inventory,
    convert_currency,
    get_customer,
    get_weather,
    lookup_order,
    score_tool_case,
)

# The model may loop on tools; this many messages ends the sample as a limit, not a hang.
TOOL_MESSAGE_LIMIT = 12


@scorer(metrics=[accuracy(), stderr()])
def structured_scorer() -> Scorer:
    async def score(state: TaskState, target: Target) -> Score:
        case = StructuredCase.model_validate(state.metadata["case"])
        result = score_structured(state.output.completion, case)
        return Score(
            value=result.value,
            answer=state.output.completion,
            explanation=result.explanation,
            metadata={"status": result.status},
        )

    return score


@task
def structured_output(fixture: str = STRUCTURED_FIXTURE) -> Task:
    samples = [
        Sample(
            id=case.id,
            input=render_prompt(case),
            target=str(case.expected),
            metadata={"case": case.model_dump()},
        )
        for case in read_jsonl_models(FIXTURES / fixture, StructuredCase)
    ]
    return Task(dataset=MemoryDataset(samples), solver=generate(), scorer=structured_scorer(), version=1)


@contextmanager
def _visible_to_the_model() -> Generator[None]:
    """A mock tool's ToolFailure becomes an Inspect ToolError, which the model sees as the result."""
    try:
        yield
    except ToolFailure as error:
        raise ToolError(str(error)) from error


async def _get_weather(city: str) -> str:
    with _visible_to_the_model():
        return get_weather(city)


async def _lookup_order(order_id: str) -> str:
    with _visible_to_the_model():
        return lookup_order(order_id)


async def _get_customer(customer_id: str) -> str:
    with _visible_to_the_model():
        return get_customer(customer_id)


async def _convert_currency(amount: float, source: str, target: str) -> str:
    with _visible_to_the_model():
        return convert_currency(amount, source, target)


async def _check_inventory(sku: str) -> str:
    with _visible_to_the_model():
        return check_inventory(sku)


def _tool_defs() -> dict[str, ToolDef]:
    definitions = [
        ToolDef(
            _get_weather,
            name="get_weather",
            description="Get the current weather for a city.",
            parameters={"city": "City name, for example Oslo."},
        ),
        ToolDef(
            _lookup_order,
            name="lookup_order",
            description="Look up an order's customer id and status.",
            parameters={"order_id": "Order id, for example A-1001."},
        ),
        ToolDef(
            _get_customer,
            name="get_customer",
            description="Get a customer's name and tier.",
            parameters={"customer_id": "Customer id, for example C-17."},
        ),
        ToolDef(
            _convert_currency,
            name="convert_currency",
            description="Convert an amount from one currency to another.",
            parameters={
                "amount": "Amount to convert.",
                "source": "Currency code to convert from, for example EUR.",
                "target": "Currency code to convert to, for example USD.",
            },
        ),
        ToolDef(
            _check_inventory,
            name="check_inventory",
            description="Get the number of units of a SKU in stock.",
            parameters={"sku": "Stock keeping unit, for example SKU-7."},
        ),
    ]
    by_name = {definition.name: definition for definition in definitions}
    if frozenset(by_name) != TOOL_NAMES:
        raise ValueError(f"Inspect tools {sorted(by_name)} differ from {sorted(TOOL_NAMES)}.")
    return by_name


@solver
def offer_case_tools() -> Solver:
    """Offers each sample exactly the tools its case lists."""
    definitions = _tool_defs()

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        case = ToolCase.model_validate(state.metadata["case"])
        state.tools = [definitions[name] for name in case.tools]
        return state

    return solve


def _observed_calls(messages: list[ChatMessage]) -> list[ObservedCall]:
    """Every tool call the model made, in order, with the error its tool result carried."""
    errors = {
        message.tool_call_id: message.error.message
        for message in messages
        if isinstance(message, ChatMessageTool) and message.error is not None
    }
    return [
        ObservedCall(call.function, JSON_OBJECT.validate_python(call.arguments), errors.get(call.id))
        for message in messages
        if isinstance(message, ChatMessageAssistant)
        for call in message.tool_calls or []
    ]


@scorer(
    metrics={
        "correct": [accuracy(), stderr()],
        "calls_correct": [accuracy(), stderr()],
        "answer_correct": [accuracy(), stderr()],
    }
)
def mock_tools_scorer() -> Scorer:
    async def score(state: TaskState, target: Target) -> Score:
        case = ToolCase.model_validate(state.metadata["case"])
        result = score_tool_case(_observed_calls(state.messages), state.output.completion, case)
        return Score(
            value={
                "correct": result.correct,
                "calls_correct": result.calls_correct,
                "answer_correct": result.answer_correct,
            },
            answer=state.output.completion,
            explanation=result.explanation,
        )

    return score


@task
def mock_tools(fixture: str = TOOLS_FIXTURE) -> Task:
    samples = [
        Sample(
            id=case.id,
            input=case.prompt,
            target=case.answer_contains,
            metadata={"case": case.model_dump(), "category": case.category},
        )
        for case in read_jsonl_models(FIXTURES / fixture, ToolCase)
    ]
    return Task(
        dataset=MemoryDataset(samples),
        solver=[offer_case_tools(), generate()],
        scorer=mock_tools_scorer(),
        message_limit=TOOL_MESSAGE_LIMIT,
        version=1,
    )
