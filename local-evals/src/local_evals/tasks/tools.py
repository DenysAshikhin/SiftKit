"""Mock-tool task: deterministic tools over fixed tables, tool-case fixtures, and their scorer."""

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal, Self

from pydantic import JsonValue, field_validator, model_validator

from local_evals.config import Strict
from local_evals.jsonio import canonical_json

TOOLS_FIXTURE = "tools/v1.jsonl"

TOOL_NAMES = frozenset({"get_weather", "lookup_order", "get_customer", "convert_currency", "check_inventory"})

WEATHER = {"Oslo": "4C, snow", "Lisbon": "19C, clear", "Nairobi": "24C, cloudy"}
ORDERS = {"A-1001": "customer C-17, status shipped", "A-1002": "customer C-42, status pending"}
CUSTOMERS = {"C-17": "Ada Okafor, tier gold", "C-42": "Liang Wei, tier silver"}
RATES = {("EUR", "USD"): 1.10, ("USD", "EUR"): 0.90, ("GBP", "USD"): 1.25}
INVENTORY = {"SKU-7": "12 in stock"}


class ToolFailure(Exception):
    """A mock tool's own error, shown to the model as the tool's result."""


def get_weather(city: str) -> str:
    if city not in WEATHER:
        raise ToolFailure("unknown city")
    return WEATHER[city]


def lookup_order(order_id: str) -> str:
    if order_id not in ORDERS:
        raise ToolFailure("order not found")
    return ORDERS[order_id]


def get_customer(customer_id: str) -> str:
    if customer_id not in CUSTOMERS:
        raise ToolFailure("customer not found")
    return CUSTOMERS[customer_id]


def convert_currency(amount: float, source: str, target: str) -> str:
    pair = (source, target)
    if pair not in RATES:
        raise ToolFailure("unsupported currency pair")
    return f"{amount * RATES[pair]:.2f} {target}"


def check_inventory(sku: str) -> str:
    if sku == "SKU-9":
        raise ToolFailure("inventory service unavailable")
    return INVENTORY.get(sku, "0 in stock")


class ExpectedCall(Strict):
    name: str
    arguments: dict[str, JsonValue]


class ToolCase(Strict):
    id: str
    category: Literal["single", "parallel", "dependent", "tool_error", "no_tool"]
    prompt: str
    # Tools offered to the model.
    tools: list[str]
    expected_calls: list[ExpectedCall]
    # Whether expected_calls must occur in this order (dependent chains) or in any order.
    ordered: bool
    # Every string must appear in the final answer, case-insensitively.
    answer_contains: list[str]
    # Regular expressions; a case-insensitive match anywhere in the final answer fails it.
    answer_forbids: list[str]

    @field_validator("answer_forbids")
    @classmethod
    def _patterns_compile(cls, patterns: list[str]) -> list[str]:
        for pattern in patterns:
            try:
                re.compile(pattern)
            except re.error as error:
                raise ValueError(f"answer_forbids pattern {pattern!r} is invalid: {error}") from error
        return patterns

    @model_validator(mode="after")
    def _tools_are_mock_tools(self) -> Self:
        named = [*self.tools, *(call.name for call in self.expected_calls)]
        unknown = sorted(set(named) - TOOL_NAMES)
        if unknown:
            raise ValueError(f"unknown mock tools {unknown}; known: {sorted(TOOL_NAMES)}")
        return self


@dataclass(frozen=True)
class ObservedCall:
    name: str
    arguments: Mapping[str, JsonValue]
    error: str | None


@dataclass(frozen=True)
class ToolScore:
    # 1.0 only when calls and answer are both right.
    correct: float
    calls_correct: float
    answer_correct: float
    explanation: str


def _argument(value: JsonValue) -> JsonValue:
    """Numbers compare by value and strings after trimming and case-folding."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, str):
        return value.strip().casefold()
    return value


def _call_key(name: str, arguments: Mapping[str, JsonValue]) -> str:
    normalized: dict[str, JsonValue] = {key: _argument(value) for key, value in arguments.items()}
    return canonical_json([name, normalized])


def _calls_match(calls: Sequence[ObservedCall], case: ToolCase) -> bool:
    observed: list[str] = []
    for call in calls:
        key = _call_key(call.name, call.arguments)
        # An exact repeat of a call already made is ignored.
        if key not in observed:
            observed.append(key)
    expected = [_call_key(call.name, call.arguments) for call in case.expected_calls]
    return observed == expected if case.ordered else sorted(observed) == sorted(expected)


def score_tool_case(calls: Sequence[ObservedCall], answer: str, case: ToolCase) -> ToolScore:
    calls_correct = _calls_match(calls, case)
    missing = [part for part in case.answer_contains if part.casefold() not in answer.casefold()]
    forbidden = [pattern for pattern in case.answer_forbids if re.search(pattern, answer, re.IGNORECASE)]
    answer_correct = not missing and not forbidden
    failed = [call.name for call in calls if call.error is not None]
    explanation = (
        f"calls {'match' if calls_correct else 'differ from'} the expected calls"
        f" ({len(calls)} made, failed: {failed or 'none'}); "
        f"answer missing {missing or 'nothing'}, matching forbidden {', '.join(forbidden) or 'nothing'}."
    )
    return ToolScore(
        correct=1.0 if calls_correct and answer_correct else 0.0,
        calls_correct=1.0 if calls_correct else 0.0,
        answer_correct=1.0 if answer_correct else 0.0,
        explanation=explanation,
    )
