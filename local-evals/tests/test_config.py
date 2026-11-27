from pathlib import Path

import pytest
from pydantic import ValidationError

from local_evals.config import (
    ConfigError,
    Endpoint,
    GenerationProfile,
    Limits,
    Registry,
    Suite,
    TaskCatalog,
    load_yaml,
)
from local_evals.paths import PROJECT_ROOT

CONFIGS = PROJECT_ROOT / "configs"


def test_endpoint_refuses_a_non_loopback_base_url() -> None:
    # The only guard on where a live model points: a LiveModel can only hold an Endpoint.
    for base_url in ("https://api.openai.com/v1", "http://192.168.1.20:4765/bench/v1"):
        with pytest.raises(ValidationError, match="loopback"):
            Endpoint(base_url=base_url, api_key_env=None)


def test_invalid_configs_fail_with_the_file_named(tmp_path: Path) -> None:
    unknown_key = tmp_path / "suite.yaml"
    unknown_key.write_text("name: s\ntasks: []\nsurprise: 1\n", encoding="utf-8")
    with pytest.raises(ConfigError, match="suite.yaml"):
        load_yaml(unknown_key, Suite)

    cloud = tmp_path / "models.yaml"
    cloud.write_text(
        "endpoints:\n  x:\n    base_url: https://api.openai.com/v1\n    api_key_env: null\nmodels: {}\n",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError, match="loopback"):
        load_yaml(cloud, Registry)

    allow_cloud = tmp_path / "limits.yaml"
    allow_cloud.write_text(
        "max_wall_minutes: 1\nmax_retries: 1\nrequest_timeout_seconds: 1\nallow_cloud: true\n",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError):
        load_yaml(allow_cloud, Limits)

    with pytest.raises(ConfigError, match="not found"):
        load_yaml(tmp_path / "missing.yaml", GenerationProfile)


def test_an_unknown_catalogue_entry_is_a_config_error() -> None:
    catalog = load_yaml(CONFIGS / "tasks.yaml", TaskCatalog)
    with pytest.raises(ConfigError, match="not-in-catalog"):
        catalog.get("not-in-catalog")


def test_a_suite_rejects_duplicate_keys_and_a_double_pinned_entry(tmp_path: Path) -> None:
    duplicate = tmp_path / "duplicate.yaml"
    duplicate.write_text(
        "name: s\n"
        "tasks:\n"
        "  - task: t1\n"
        "    max_tokens: 1\n"
        "    name: alias\n"
        "  - task: t2\n"
        "    max_tokens: 1\n"
        "    name: alias\n",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError, match="alias"):
        load_yaml(duplicate, Suite)

    double_pinned = tmp_path / "double.yaml"
    double_pinned.write_text(
        "name: s\ntasks:\n  - task: t1\n    limit: 3\n    max_tokens: 1\n    sample_manifest: m.json\n",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError, match="t1"):
        load_yaml(double_pinned, Suite)


def test_a_suite_entry_with_an_empty_name_is_a_config_error(tmp_path: Path) -> None:
    source = tmp_path / "suite.yaml"
    source.write_text(
        "name: s\ntasks:\n  - task: t1\n    max_tokens: 1\n    name: ''\n",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError, match="t1"):
        load_yaml(source, Suite)


def test_shipped_catalogue_entries_carry_the_new_fields() -> None:
    catalog = load_yaml(CONFIGS / "tasks.yaml", TaskCatalog)
    for task_id in ("inspect_evals/gsm8k", "local_evals/structured_output"):
        spec = catalog.get(task_id)
        assert spec.tools is False and spec.gated is False
        assert spec.primary_metric is None and spec.report_metrics == [] and spec.stratify_by is None
    assert catalog.get("inspect_evals/gsm8k").factory == "inspect_evals.gsm8k:gsm8k"
    assert (
        catalog.get("local_evals/structured_output").factory
        == "local_evals.tasks.inspect_bindings:structured_output"
    )
    tools = catalog.get("local_evals/mock_tools")
    assert (tools.factory, tools.tools, tools.dataset, tools.gated, tools.sandbox, tools.judge) == (
        "local_evals.tasks.inspect_bindings:mock_tools",
        True,
        None,
        False,
        False,
        False,
    )
    assert tools.primary_metric == "mock_tools_scorer.correct" and tools.stratify_by == "category"
    assert tools.report_metrics == ["mock_tools_scorer.calls_correct", "mock_tools_scorer.answer_correct"]
    assert [spec.id for spec in catalog.tasks] == [
        "inspect_evals/gsm8k",
        "local_evals/structured_output",
        "local_evals/mock_tools",
        "inspect_evals/gpqa_diamond",
        "inspect_evals/mmlu_pro",
        "inspect_evals/bbh",
        "inspect_evals/math",
        "inspect_evals/bfcl",
    ]


def test_a_catalogue_entry_missing_factory_is_a_config_error(tmp_path: Path) -> None:
    source = tmp_path / "tasks.yaml"
    source.write_text(
        "tasks:\n"
        "  - id: t\n"
        "    evaluator: inspect\n"
        "    sandbox: false\n"
        "    judge: false\n"
        "    extras: []\n"
        "    dataset: null\n"
        "    license: null\n"
        "    verified_with: v\n",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError, match="factory"):
        load_yaml(source, TaskCatalog)
