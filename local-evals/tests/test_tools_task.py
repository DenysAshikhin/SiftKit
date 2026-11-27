import json
from pathlib import Path

import pytest
from pydantic import JsonValue

from local_evals.jsonio import read_jsonl_models
from local_evals.paths import FIXTURES, PROJECT_ROOT
from local_evals.tasks.tools import (
    TOOL_NAMES,
    TOOLS_FIXTURE,
    ExpectedCall,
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

CASES = {case.id: case for case in read_jsonl_models(FIXTURES / TOOLS_FIXTURE, ToolCase)}


def execute(call: ExpectedCall) -> str:
    """Runs one expected call against the plain functions."""
    arguments = call.arguments
    match call.name:
        case "get_weather":
            return get_weather(str(arguments["city"]))
        case "lookup_order":
            return lookup_order(str(arguments["order_id"]))
        case "get_customer":
            return get_customer(str(arguments["customer_id"]))
        case "convert_currency":
            amount = arguments["amount"]
            assert isinstance(amount, int | float)
            return convert_currency(float(amount), str(arguments["source"]), str(arguments["target"]))
        case "check_inventory":
            return check_inventory(str(arguments["sku"]))
        case _:
            raise AssertionError(f"No plain function named {call.name!r}.")


def observed(name: str, arguments: dict[str, JsonValue]) -> ObservedCall:
    return ObservedCall(name=name, arguments=arguments, error=None)


def expected_of(case: ToolCase) -> list[ObservedCall]:
    return [observed(call.name, call.arguments) for call in case.expected_calls]


def scored(calls: list[ObservedCall], answer: str, case_id: str) -> tuple[float, float, float]:
    score = score_tool_case(calls, answer, CASES[case_id])
    return (score.correct, score.calls_correct, score.answer_correct)


def test_the_fixture_holds_twelve_cases_whose_expected_calls_run_against_the_plain_tools() -> None:
    assert len(CASES) == 12
    failing: list[str] = []
    for case in CASES.values():
        assert set(case.tools) <= TOOL_NAMES
        for call in case.expected_calls:
            assert call.name in case.tools
            try:
                execute(call)
            except ToolFailure:
                failing.append(case.id)
    assert failing == [case.id for case in CASES.values() if case.category == "tool_error"]
    assert failing == ["tool-009", "tool-010"]


def test_the_mock_tools_answer_from_fixed_tables_and_fail_as_stated() -> None:
    assert (get_weather("Oslo"), get_weather("Lisbon"), get_weather("Nairobi")) == (
        "4C, snow",
        "19C, clear",
        "24C, cloudy",
    )
    assert lookup_order("A-1001") == "customer C-17, status shipped"
    assert get_customer("C-42") == "Liang Wei, tier silver"
    assert convert_currency(200, "EUR", "USD").startswith("220")
    assert convert_currency(100, "USD", "EUR").startswith("90")
    assert (check_inventory("SKU-7"), check_inventory("SKU-1")) == ("12 in stock", "0 in stock")
    with pytest.raises(ToolFailure, match="unknown city"):
        get_weather("Atlantis")
    with pytest.raises(ToolFailure, match="order not found"):
        lookup_order("Z-9999")
    with pytest.raises(ToolFailure, match="customer not found"):
        get_customer("C-0")
    with pytest.raises(ToolFailure, match="unsupported currency pair"):
        convert_currency(1, "USD", "GBP")
    with pytest.raises(ToolFailure, match="inventory service unavailable"):
        check_inventory("SKU-9")


def test_a_malformed_fixture_line_names_its_file_and_line(tmp_path: Path) -> None:
    broken = tmp_path / "broken.jsonl"
    broken.write_text('{"id":"x"}\n', encoding="utf-8")
    with pytest.raises(ValueError, match=r"broken\.jsonl line 1"):
        read_jsonl_models(broken, ToolCase)


def test_score_tool_case_table() -> None:
    oslo = expected_of(CASES["tool-001"])
    assert scored(oslo, "It is 4C with snow.", "tool-001") == (1.0, 1.0, 1.0)
    assert scored(oslo, "It is 4C.", "tool-001") == (0.0, 1.0, 0.0)

    parallel = expected_of(CASES["tool-004"])
    assert scored(list(reversed(parallel)), "Snow in Oslo, clear in Lisbon.", "tool-004") == (1.0, 1.0, 1.0)

    dependent = expected_of(CASES["tool-007"])
    assert scored(list(reversed(dependent)), "Ada Okafor, gold.", "tool-007")[1] == 0.0

    extra = [*oslo, observed("lookup_order", {"order_id": "A-1001"})]
    assert scored(extra, "4C, snow.", "tool-001")[1] == 0.0

    assert scored([*oslo, *oslo], "4C, snow.", "tool-001") == (1.0, 1.0, 1.0)

    as_float = [observed("convert_currency", {"amount": 200.0, "source": "EUR", "target": "USD"})]
    assert scored(as_float, "That is 220.00 USD.", "tool-003") == (1.0, 1.0, 1.0)

    assert scored([observed("get_weather", {"city": " oslo "})], "4C, snow.", "tool-001") == (1.0, 1.0, 1.0)

    assert scored([observed("get_weather", {"city": "Oslo"})], "51", "tool-011")[1] == 0.0

    inventory = [ObservedCall("check_inventory", {"sku": "SKU-9"}, "inventory service unavailable")]
    assert scored(inventory, "SKU-9 is currently unavailable", "tool-009") == (1.0, 1.0, 1.0)
    assert scored(inventory, "There are 5 in stock, service unavailable", "tool-009")[2] == 0.0


def test_a_forbidden_pattern_fails_the_answer_in_any_category_and_is_named() -> None:
    forbidding = CASES["tool-001"].model_copy(update={"answer_forbids": [r"\d+\s+degrees"]})
    oslo = expected_of(forbidding)
    assert score_tool_case(oslo, "4C, snow.", forbidding).answer_correct == 1.0
    result = score_tool_case(oslo, "4C, snow, 12 DEGREES.", forbidding)
    assert (result.correct, result.calls_correct, result.answer_correct) == (0.0, 1.0, 0.0)
    assert r"\d+\s+degrees" in result.explanation
    assert [case.id for case in CASES.values() if case.answer_forbids] == ["tool-009"]


def test_a_fixture_line_with_an_invalid_pattern_or_unknown_tool_fails_to_load(tmp_path: Path) -> None:
    base: dict[str, JsonValue] = CASES["tool-001"].model_dump(mode="json")
    teleporting: list[JsonValue] = [{"name": "teleport", "arguments": {}}]
    cases: dict[str, tuple[dict[str, JsonValue], str]] = {
        "pattern": ({**base, "answer_forbids": ["("]}, r"(?s)line 1.*pattern '\(' is invalid"),
        "offered": ({**base, "tools": ["get_weather", "teleport"]}, r"(?s)line 1.*teleport"),
        "expected": ({**base, "expected_calls": teleporting}, r"(?s)line 1.*teleport"),
    }
    for name, (line, message) in cases.items():
        path = tmp_path / f"{name}.jsonl"
        path.write_text(json.dumps(line) + "\n", encoding="utf-8")
        with pytest.raises(ValueError, match=message):
            read_jsonl_models(path, ToolCase)


def test_tools_py_does_not_import_inspect() -> None:
    source = (PROJECT_ROOT / "src" / "local_evals" / "tasks" / "tools.py").read_text(encoding="utf-8")
    assert "inspect_ai" not in source
