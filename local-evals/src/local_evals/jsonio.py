"""Shared JSON helpers: object validation for run artifacts, canonical text, and digests."""

import hashlib
import json
from pathlib import Path
from typing import TypeVar

from pydantic import BaseModel, JsonValue, TypeAdapter, ValidationError

ModelT = TypeVar("ModelT", bound=BaseModel)
JSON_OBJECT = TypeAdapter(dict[str, JsonValue])


def read_jsonl_models(path: Path, model: type[ModelT]) -> list[ModelT]:
    """One validated model per non-empty line; a bad line is a ValueError naming the file and line."""
    models: list[ModelT] = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        if not line.strip():
            continue
        try:
            models.append(model.model_validate_json(line))
        except ValidationError as error:
            raise ValueError(f"{path} line {number}: {error}") from error
    return models


def canonical_json(value: JsonValue) -> str:
    """Compact JSON with sorted keys: one text per value, so it can be compared or hashed."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def indented_json(value: JsonValue) -> str:
    """Indented JSON with sorted keys and a trailing newline: the form of every JSON a person may read."""
    return json.dumps(value, indent=2, sort_keys=True) + "\n"


def digest_of(value: JsonValue) -> str:
    """SHA-256 hex digest of the canonical JSON of a value."""
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()
