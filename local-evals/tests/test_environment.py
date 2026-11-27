import hashlib
import re
from datetime import UTC, datetime
from pathlib import Path

import pytest
from pydantic import ValidationError

import local_evals.environment as environment
from local_evals.environment import (
    HASHED_FILE_LIMIT_BYTES,
    Environment,
    GitState,
    Gpu,
    ModelFile,
    Unavailable,
    VariantEnvironment,
    collect_host,
    collect_variant,
    exllamav3_version,
    git_state,
    model_files,
)
from local_evals.paths import REPO_ROOT
from local_evals.siftkit import Identity


def test_exllamav3_version_is_read_from_site_packages_without_running_the_interpreter(tmp_path: Path) -> None:
    python = tmp_path / "venv" / "Scripts" / "python.exe"
    (tmp_path / "venv" / "Lib" / "site-packages" / "exllamav3-1.6.5.dist-info").mkdir(parents=True)
    assert exllamav3_version(python) == "1.6.5"
    missing = exllamav3_version(tmp_path / "elsewhere" / "Scripts" / "python.exe")
    assert isinstance(missing, Unavailable)
    assert f"under {tmp_path / 'elsewhere' / 'Lib' / 'site-packages'}" in missing.reason


def test_exllamav3_version_is_read_from_the_posix_layout_and_the_reason_names_both_lookups(
    tmp_path: Path,
) -> None:
    python = tmp_path / "bin" / "python"
    (tmp_path / "lib" / "python3.12" / "site-packages" / "exllamav3-0.0.9.dist-info").mkdir(parents=True)
    assert exllamav3_version(python) == "0.0.9"

    missing = exllamav3_version(tmp_path / "elsewhere" / "bin" / "python")
    assert isinstance(missing, Unavailable)
    assert f"under {tmp_path / 'elsewhere' / 'Lib' / 'site-packages'}" in missing.reason
    assert f"{tmp_path / 'elsewhere' / 'lib' / 'python*' / 'site-packages'}" in missing.reason


def test_git_state_outside_a_repository_is_unavailable_and_names_the_failure(tmp_path: Path) -> None:
    state = git_state(REPO_ROOT)
    assert isinstance(state, GitState) and len(state.commit) == 40 and isinstance(state.dirty, bool)
    missing = git_state(tmp_path)
    assert isinstance(missing, Unavailable)
    assert re.fullmatch(r"git exited with code \d+: .+", missing.reason) is not None


def test_run_reports_unavailable_when_the_command_cannot_be_started() -> None:
    result = environment.run_probe(["definitely-not-a-real-command", "--version"])
    assert isinstance(result, Unavailable)
    assert "definitely-not-a-real-command could not be started" in result.reason


def test_collect_host_holds_the_host_probes_and_no_variant_fields() -> None:
    host = collect_host(REPO_ROOT, datetime(2026, 11, 26, 12, tzinfo=UTC), scrubbed_env=["KEY"], mocked=True)
    assert host.mocked is True and host.scrubbed_env == ["KEY"]
    dumped = host.model_dump(mode="json")
    for field in ("identity", "tabbyapi", "exllamav3_version"):
        assert field not in dumped
    assert Environment.model_validate(dumped) == host


def test_collect_variant_of_a_mock_run_is_all_none() -> None:
    variant = collect_variant(None)
    assert variant.identity is None
    assert variant.tabbyapi is None and variant.exllamav3_version is None
    assert variant.model_files is None and variant.unavailable == {}


def test_environment_round_trips_and_rejects_unknown_keys() -> None:
    environment = Environment(
        started_at_utc="2026-11-26T12:00:00Z",
        os="Windows-11-10.0.26100",
        cpu="Intel64 Family 6 Model 183",
        python="3.14.0",
        gpu=Gpu(name="NVIDIA GeForce RTX 4090", driver="560.94", memory_total_mib=24564),
        packages={"inspect-ai": "0.3.292", "inspect-evals": None},
        siftkit=GitState(commit="a" * 40, dirty=True),
        unavailable={"gpu": "nvidia-smi could not be started: x"},
        scrubbed_env=["OPENAI_API_KEY"],
        mocked=False,
    )
    assert Environment.model_validate(environment.model_dump(mode="json")) == environment
    with pytest.raises(ValidationError):
        Environment.model_validate({**environment.model_dump(mode="json"), "surprise": 1})


def make_identity(tmp_path: Path, model_path: Path | None) -> Identity:
    """A live identity reporting a fake engine; ModelPath set only when asked."""
    python = tmp_path / "venv" / "Scripts" / "python.exe"
    python.parent.mkdir(parents=True, exist_ok=True)
    (tmp_path / "venv" / "Lib" / "site-packages" / "exllamav3-1.6.5.dist-info").mkdir(
        parents=True, exist_ok=True
    )
    settings: dict[str, object] = {"KvCacheQuantization": "q8_0"}
    if model_path is not None:
        settings["ModelPath"] = str(model_path)
    return Identity.model_validate(
        {
            "requested": {"presetId": "preset-a", "overrides": {}, "settings": settings},
            "resident": {"matches": True, "card": None},
            "drafting": {"configured": False, "verified": None},
            "engine": {
                "managed": True,
                "pythonPath": str(python),
                "workingDirectory": str(REPO_ROOT),
                "entrypoint": "main.py",
                "environment": {},
            },
            "residency": {"keyHash": "0123456789abcdef", "generation": 9},
        }
    )


def test_model_files_lists_top_level_files_sorted_and_hashes_only_small_json(tmp_path: Path) -> None:
    directory = tmp_path / "model"
    (directory / "nested").mkdir(parents=True)
    config_bytes = b'{"architectures": ["Llama"]}\n'
    (directory / "config.json").write_bytes(config_bytes)
    (directory / "nested" / "inner.json").write_text("{}", encoding="utf-8")
    with (directory / "model.safetensors").open("wb") as handle:
        handle.truncate(3 * 1024 * 1024)

    files = model_files(directory)
    assert isinstance(files, list)
    config, weight = files
    assert config.name == "config.json" and config.size == len(config_bytes)
    assert config.sha256 == hashlib.sha256(config_bytes).hexdigest()
    assert weight.name == "model.safetensors" and weight.size == 3 * 1024 * 1024
    assert weight.sha256 is None
    for file in files:
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", file.modified_utc) is not None

    missing = model_files(directory / "absent")
    assert isinstance(missing, Unavailable)
    assert str(directory / "absent") in missing.reason


def test_model_files_hashes_a_json_up_to_the_limit_but_not_one_byte_over(tmp_path: Path) -> None:
    with (tmp_path / "at_limit.json").open("wb") as handle:
        handle.truncate(HASHED_FILE_LIMIT_BYTES)
    with (tmp_path / "over.json").open("wb") as handle:
        handle.truncate(HASHED_FILE_LIMIT_BYTES + 1)

    files = model_files(tmp_path)
    assert isinstance(files, list)
    by_name = {file.name: file for file in files}
    assert by_name["at_limit.json"].sha256 == hashlib.sha256(bytes(HASHED_FILE_LIMIT_BYTES)).hexdigest()
    assert by_name["over.json"].sha256 is None


def test_collect_variant_carries_the_identity_engine_and_model_files(tmp_path: Path) -> None:
    model_path = tmp_path / "model"
    model_path.mkdir()
    (model_path / "config.json").write_text("{}", encoding="utf-8")
    identity = make_identity(tmp_path, model_path)

    variant = collect_variant(identity)

    assert variant.identity == identity
    assert isinstance(variant.tabbyapi, GitState) and len(variant.tabbyapi.commit) == 40
    assert variant.exllamav3_version == "1.6.5"
    files = variant.model_files
    assert files is not None
    assert [file.name for file in files] == ["config.json"]
    assert files[0].sha256 == hashlib.sha256(b"{}").hexdigest()
    assert variant.unavailable == {}


def test_collect_variant_without_a_model_path_records_the_reason(tmp_path: Path) -> None:
    variant = collect_variant(make_identity(tmp_path, None))
    assert variant.model_files is None
    assert set(variant.unavailable) == {"model_files"}
    assert "ModelPath" in variant.unavailable["model_files"]


def test_variant_environment_round_trips_and_rejects_unknown_keys(tmp_path: Path) -> None:
    variant = VariantEnvironment(
        identity=make_identity(tmp_path, None),
        tabbyapi=None,
        exllamav3_version="1.6.5",
        model_files=[
            ModelFile(name="config.json", size=2, modified_utc="2026-11-26T12:00:00Z", sha256="c" * 64)
        ],
        unavailable={"model_files": "the identity does not report a ModelPath"},
    )
    assert VariantEnvironment.model_validate(variant.model_dump(mode="json")) == variant
    with pytest.raises(ValidationError):
        VariantEnvironment.model_validate({**variant.model_dump(mode="json"), "surprise": 1})
