from local_evals.formatting import display_value, identity_lines, percent
from tests.run_setup import IDENTITY


def test_display_value_shortens_absolute_paths_and_keeps_everything_else() -> None:
    assert display_value("C:\\models\\served-model") == "served-model"
    assert display_value("/models/served-model") == "served-model"
    assert display_value("f16") == "f16"
    assert display_value("models/served-model") == "models/served-model"
    assert display_value(32768) == "32768"
    assert display_value(False) == "false"
    assert display_value(None) == "null"
    assert display_value({"b": 1, "a": [1, 2]}) == '{"a":[1,2],"b":1}'


def test_percent_and_identity_lines() -> None:
    assert percent(None) == "n/a" and percent(0.5) == "50.0%"
    assert identity_lines(None) == ["- Identity: not verified"]
    assert identity_lines(IDENTITY) == [
        "- Context: 32000 (verified)",
        "- KV cache: unverified (configured q8_0)",
        "- Drafting: configured False, unverified",
    ]
