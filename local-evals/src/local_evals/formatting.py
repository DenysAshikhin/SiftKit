"""Presentation helpers shared by the run report, the comparison and the CLI."""

from pathlib import PurePosixPath, PureWindowsPath

from pydantic import JsonValue

from local_evals.jsonio import canonical_json
from local_evals.siftkit import Identity


def percent(value: float | None) -> str:
    return "n/a" if value is None else f"{value * 100:.1f}%"


def identity_lines(identity: Identity | None) -> list[str]:
    """What the server vouched for. An unverified value is printed as unverified, never as measured."""
    if identity is None:
        return ["- Identity: not verified"]
    card = identity.resident.card
    configured_kv = identity.requested.settings.KvCacheQuantization
    context = f"- Context: {card.max_seq_len} (verified)" if card is not None else "- Context: unverified"
    if card is not None and card.cache_mode is not None:
        kv = f"- KV cache: {card.cache_mode} (verified)"
    else:
        kv = f"- KV cache: unverified (configured {configured_kv})"
    drafting_state = "verified" if identity.drafting.verified is True else "unverified"
    return [context, kv, f"- Drafting: configured {identity.drafting.configured}, {drafting_state}"]


def display_value(value: JsonValue) -> str:
    """An absolute path as its last segment, another string as itself, anything else as compact JSON."""
    if isinstance(value, str):
        for path in (PureWindowsPath(value), PurePosixPath(value)):
            if path.is_absolute():
                return path.name
        return value
    return canonical_json(value)
