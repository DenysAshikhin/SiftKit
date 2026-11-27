import json
import re
from pathlib import Path

import pytest
from pydantic import BaseModel, JsonValue

from local_evals.jsonio import canonical_json, digest_of, indented_json, read_jsonl_models


class Row(BaseModel):
    id: str
    size: int


def test_read_jsonl_models_returns_one_model_per_non_empty_line(tmp_path: Path) -> None:
    path = tmp_path / "rows.jsonl"
    path.write_text('{"id":"a","size":1}\n\n   \n{"id":"b","size":2}\n', encoding="utf-8")
    assert read_jsonl_models(path, Row) == [Row(id="a", size=1), Row(id="b", size=2)]


def test_read_jsonl_models_names_the_file_and_line_of_a_bad_line(tmp_path: Path) -> None:
    path = tmp_path / "rows.jsonl"
    path.write_text('{"id":"a","size":1}\n\n{"id":"b","size":"x"}\n', encoding="utf-8")
    with pytest.raises(ValueError, match=r"rows\.jsonl line 3"):
        read_jsonl_models(path, Row)
    path.write_text("{broken\n", encoding="utf-8")
    with pytest.raises(ValueError, match=r"rows\.jsonl line 1"):
        read_jsonl_models(path, Row)


def test_key_order_does_not_change_the_canonical_json_or_the_digest() -> None:
    one: JsonValue = {"b": 2, "a": {"d": 4, "c": [1, 2]}}
    two: JsonValue = {"a": {"c": [1, 2], "d": 4}, "b": 2}
    assert canonical_json(one) == canonical_json(two)
    assert digest_of(one) == digest_of(two)


def test_the_canonical_json_is_compact_sorted_text() -> None:
    value: JsonValue = {"b": 1, "a": [1, 2], "c": None}
    assert canonical_json(value) == '{"a":[1,2],"b":1,"c":null}'
    deeper: JsonValue = {"nested": {"deeper": {"value": [1, "two", None]}}}
    assert " " not in canonical_json(deeper)


def test_digest_of_is_64_hex_chars_and_differs_for_different_values() -> None:
    assert re.fullmatch(r"[0-9a-f]{64}", digest_of({"a": 1})) is not None
    assert digest_of({"a": 1}) != digest_of({"a": 2})
    assert digest_of([1, 2]) != digest_of([2, 1])


def test_indented_json_sorts_keys_indents_by_two_and_ends_with_exactly_one_newline() -> None:
    value: JsonValue = {"b": 1, "a": {"d": 4, "c": [1, 2]}}
    assert (
        indented_json(value)
        == '{\n  "a": {\n    "c": [\n      1,\n      2\n    ],\n    "d": 4\n  },\n  "b": 1\n}\n'
    )
    assert json.loads(indented_json(value)) == value
