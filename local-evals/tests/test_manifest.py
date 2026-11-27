"""Resolution of the one manifest that serves both a suite run and an experiment."""

from pathlib import Path

import pytest
from pydantic import JsonValue

from local_evals.config import ConfigError
from local_evals.jsonio import digest_of
from local_evals.manifest import ResolvedManifest, resolve_experiment, resolve_manifest
from local_evals.paths import PROJECT_ROOT
from local_evals.samples import FrozenSample, SampleManifest, write_manifest

CONFIGS = PROJECT_ROOT / "configs"

PROVENANCE = (
    "    base_checkpoint: null\n"
    "    hf_repo: null\n"
    "    hf_revision: null\n"
    "    quant_format: exl3\n"
    "    nominal_bpw: {bpw}\n"
    "    quantizer_revision: null\n"
    "    calibration: null\n"
    "    tokenizer: null\n"
)

BASE_EXPERIMENT = (
    "name: exp-1\n"
    "endpoint: siftkit-local\n"
    "generation: fixed-v1\n"
    "suite: exp-suite\n"
    "reference: ref\n"
    "variants:\n"
    "  - id: ref\n"
    "    preset: preset-a\n"
    "  - id: cand\n"
    "    preset: preset-b\n"
    "    overrides: {NumCtx: 32768}\n"
    "repeats: 2\n"
    "changed_field: NumCtx\n"
)


def write_config_dir(config_dir: Path) -> None:
    """A minimal models, generation, limits and suites tree the resolvers can read."""
    (config_dir / "generation").mkdir(parents=True)
    (config_dir / "suites").mkdir()
    (config_dir / "models.yaml").write_text(
        "endpoints:\n"
        "  siftkit-local:\n"
        "    base_url: http://127.0.0.1:4765/bench/v1\n"
        "    api_key_env: null\n"
        "models:\n"
        "  preset-a:\n" + PROVENANCE.format(bpw="5.0") + "  preset-b:\n" + PROVENANCE.format(bpw="4.18"),
        encoding="utf-8",
    )
    (config_dir / "limits.yaml").write_text(
        "max_wall_minutes: 1\nmax_retries: 1\nrequest_timeout_seconds: 60\nallow_cloud: false\n",
        encoding="utf-8",
    )
    (config_dir / "generation" / "fixed-v1.yaml").write_text(
        "name: fixed-v1\n"
        "temperature: 1.0\n"
        "top_p: 0.95\n"
        "top_k: 20\n"
        "min_p: 0.0\n"
        "seed: 42\n"
        "enable_thinking: true\n"
        "reasoning_effort: xhigh\n",
        encoding="utf-8",
    )
    (config_dir / "suites" / "exp-suite.yaml").write_text(
        "name: exp-suite\n"
        "tasks:\n"
        "  - task: local_evals/structured_output\n"
        "    limit: null\n"
        "    max_tokens: 256\n"
        "    sample_manifest: t1.json\n",
        encoding="utf-8",
    )
    (config_dir / "suites" / "bare.yaml").write_text(
        "name: bare\ntasks:\n  - task: local_evals/structured_output\n    limit: 4\n    max_tokens: 256\n",
        encoding="utf-8",
    )
    (config_dir / "suites" / "missing-suite.yaml").write_text(
        "name: missing-suite\n"
        "tasks:\n"
        "  - task: local_evals/structured_output\n"
        "    limit: null\n"
        "    max_tokens: 256\n"
        "    sample_manifest: missing.json\n",
        encoding="utf-8",
    )


def frozen_manifest(
    task: str = "local_evals/structured_output", task_args: dict[str, JsonValue] | None = None
) -> SampleManifest:
    return SampleManifest(
        task=task,
        task_args=task_args or {},
        evaluator="inspect",
        verified_with="1",
        seed=42,
        stratify_by=None,
        population=4,
        samples=[FrozenSample(id=f"s{i}", content_hash=f"{i:064d}") for i in range(4)],
    )


def write_experiment(directory: Path, body: str = BASE_EXPERIMENT) -> Path:
    path = directory / "experiment.yaml"
    path.write_text(body, encoding="utf-8")
    return path


def test_a_suite_run_resolves_as_a_one_variant_experiment(tmp_path: Path) -> None:
    manifest = resolve_manifest(
        CONFIGS,
        tmp_path,
        endpoint="siftkit-local",
        model="exl3-3-8-27b-5bpw",
        suite="smoke",
        generation="fixed-v1",
    )
    assert manifest.kind == "suite"
    assert manifest.name == "smoke"
    assert manifest.endpoint.base_url == "http://127.0.0.1:4765/bench/v1"
    assert [task.task for task in manifest.suite.tasks] == [
        "inspect_evals/gsm8k",
        "local_evals/structured_output",
    ]
    assert manifest.generation.seed == 42
    assert manifest.limits.allow_cloud is False
    assert manifest.reference == "exl3-3-8-27b-5bpw"
    assert manifest.repeats == 1
    assert manifest.changed_field is None
    assert manifest.sample_manifests == {}
    (variant,) = manifest.variants
    assert variant.id == "exl3-3-8-27b-5bpw" and variant.preset == "exl3-3-8-27b-5bpw"
    provenance = manifest.provenance["exl3-3-8-27b-5bpw"]
    assert provenance is not None and provenance.nominal_bpw == 5.0
    assert len(manifest.digest()) == 64 and len(manifest.protocol_digest()) == 64
    again = resolve_manifest(
        CONFIGS,
        tmp_path,
        endpoint="siftkit-local",
        model="exl3-3-8-27b-5bpw",
        suite="smoke",
        generation="fixed-v1",
    )
    assert manifest.digest() == again.digest()
    assert manifest.protocol_digest() == again.protocol_digest()


def test_a_preset_without_a_provenance_entry_resolves_with_none_for_it(tmp_path: Path) -> None:
    manifest = resolve_manifest(
        CONFIGS,
        tmp_path,
        endpoint="siftkit-local",
        model="unlisted-preset",
        suite="smoke",
        generation="fixed-v1",
    )
    assert manifest.provenance == {"unlisted-preset": None}


def test_a_preset_id_that_is_not_a_variant_id_points_at_an_experiment_file(tmp_path: Path) -> None:
    with pytest.raises(ConfigError, match="experiment file"):
        resolve_manifest(
            CONFIGS, tmp_path, endpoint="siftkit-local", model="Bad Id", suite="smoke", generation="fixed-v1"
        )


def test_an_unknown_endpoint_is_a_config_error(tmp_path: Path) -> None:
    with pytest.raises(ConfigError, match="no-such-endpoint"):
        resolve_manifest(
            CONFIGS, tmp_path, endpoint="no-such-endpoint", model="m", suite="smoke", generation="fixed-v1"
        )


def test_protocol_digest_covers_the_protocol_and_digest_covers_everything(tmp_path: Path) -> None:
    fixed = resolve_manifest(
        CONFIGS,
        tmp_path,
        endpoint="siftkit-local",
        model="exl3-3-8-27b-5bpw",
        suite="smoke",
        generation="fixed-v1",
    )
    greedy = resolve_manifest(
        CONFIGS,
        tmp_path,
        endpoint="siftkit-local",
        model="exl3-3-8-27b-5bpw",
        suite="smoke",
        generation="greedy-v1",
    )
    assert fixed.protocol_digest() != greedy.protocol_digest()
    other = resolve_manifest(
        CONFIGS,
        tmp_path,
        endpoint="siftkit-local",
        model="exl3-3-8-next-4-18bpw-f16",
        suite="smoke",
        generation="fixed-v1",
    )
    assert fixed.protocol_digest() == other.protocol_digest()
    assert fixed.digest() != other.digest()


def test_protocol_digest_is_the_digest_of_the_four_protocol_fields(tmp_path: Path) -> None:
    config_dir = tmp_path / "configs"
    write_config_dir(config_dir)
    manifests = tmp_path / "manifests"
    write_manifest(manifests / "t1.json", frozen_manifest())
    manifest = resolve_experiment(config_dir, manifests, write_experiment(tmp_path))
    expected = digest_of(
        {
            "generation": manifest.generation.model_dump(mode="json"),
            "suite": manifest.suite.model_dump(mode="json"),
            "repeats": manifest.repeats,
            "sample_manifests": {
                key: sample.model_dump(mode="json") for key, sample in manifest.sample_manifests.items()
            },
        }
    )
    assert manifest.protocol_digest() == expected


def test_reference_variant_is_the_reference_of_a_suite_run(tmp_path: Path) -> None:
    manifest = resolve_manifest(
        CONFIGS,
        tmp_path,
        endpoint="siftkit-local",
        model="exl3-3-8-27b-5bpw",
        suite="smoke",
        generation="fixed-v1",
    )
    assert manifest.reference_variant == manifest.variants[0]
    assert manifest.reference_variant.id == "exl3-3-8-27b-5bpw"


def test_reference_variant_is_the_named_variant_when_it_is_not_first(tmp_path: Path) -> None:
    config_dir = tmp_path / "configs"
    write_config_dir(config_dir)
    manifests = tmp_path / "manifests"
    write_manifest(manifests / "t1.json", frozen_manifest())
    experiment = write_experiment(tmp_path, BASE_EXPERIMENT.replace("reference: ref", "reference: cand"))
    manifest = resolve_experiment(config_dir, manifests, experiment)
    assert manifest.reference_variant == manifest.variants[1]
    assert manifest.reference_variant.id == "cand"


def test_run_order_puts_the_reference_first_then_the_others_in_manifest_order(tmp_path: Path) -> None:
    config_dir = tmp_path / "configs"
    write_config_dir(config_dir)
    manifests = tmp_path / "manifests"
    write_manifest(manifests / "t1.json", frozen_manifest())
    manifest = resolve_experiment(config_dir, manifests, write_experiment(tmp_path))
    assert [variant.id for variant in manifest.run_order()] == ["ref", "cand"]
    swapped = write_experiment(tmp_path, BASE_EXPERIMENT.replace("reference: ref", "reference: cand"))
    assert [v.id for v in resolve_experiment(config_dir, manifests, swapped).run_order()] == ["cand", "ref"]


def test_planned_samples_are_frozen_ids_else_the_limit_else_unknown_and_pairs_multiply_repeats(
    tmp_path: Path,
) -> None:
    config_dir = tmp_path / "configs"
    write_config_dir(config_dir)
    (config_dir / "suites" / "open.yaml").write_text(
        "name: open\ntasks:\n  - task: local_evals/structured_output\n    limit: null\n    max_tokens: 256\n",
        encoding="utf-8",
    )
    manifests = tmp_path / "manifests"
    write_manifest(manifests / "t1.json", frozen_manifest())
    key = "local_evals/structured_output"

    frozen = resolve_experiment(config_dir, manifests, write_experiment(tmp_path))
    assert frozen.planned_samples(key) == 4
    assert frozen.planned_pairs(key, 1) == 8

    def suite(name: str) -> ResolvedManifest:
        return resolve_manifest(
            config_dir,
            manifests,
            endpoint="siftkit-local",
            model="preset-a",
            suite=name,
            generation="fixed-v1",
        )

    limited = suite("bare")
    assert limited.planned_samples(key) == 4
    assert limited.planned_pairs(key, 1) == 4
    unlimited = suite("open")
    assert unlimited.planned_samples(key) is None
    assert unlimited.planned_pairs(key, 3) == 3
    assert unlimited.planned_pairs(key, 0) == 0
    with pytest.raises(ConfigError, match="ghost"):
        unlimited.planned_samples("ghost")


def test_an_experiment_resolves_with_its_variants_and_embedded_manifests(tmp_path: Path) -> None:
    config_dir = tmp_path / "configs"
    write_config_dir(config_dir)
    manifests = tmp_path / "manifests"
    frozen = frozen_manifest()
    write_manifest(manifests / "t1.json", frozen)
    experiment = write_experiment(tmp_path)

    manifest = resolve_experiment(config_dir, manifests, experiment)
    assert manifest.kind == "experiment"
    assert manifest.name == "exp-1"
    assert manifest.reference == "ref" and manifest.repeats == 2 and manifest.changed_field == "NumCtx"
    assert [variant.id for variant in manifest.variants] == ["ref", "cand"]
    assert manifest.variants[1].overrides == {"NumCtx": 32768}
    assert manifest.provenance["preset-b"] is not None
    assert manifest.provenance["preset-b"].nominal_bpw == 4.18
    assert manifest.sample_manifests == {"local_evals/structured_output": frozen}

    drifted = frozen.model_copy(
        update={
            "samples": [frozen.samples[0].model_copy(update={"content_hash": "f" * 64}), *frozen.samples[1:]]
        }
    )
    write_manifest(manifests / "t1.json", drifted)
    again = resolve_experiment(config_dir, manifests, experiment)
    assert again.sample_manifests["local_evals/structured_output"] == drifted
    assert again.digest() != manifest.digest()
    assert again.protocol_digest() != manifest.protocol_digest()


def test_experiment_validation_errors_name_the_offending_value(tmp_path: Path) -> None:
    config_dir = tmp_path / "configs"
    write_config_dir(config_dir)
    manifests = tmp_path / "manifests"
    write_manifest(manifests / "t1.json", frozen_manifest())

    def rejects(body: str, pattern: str) -> None:
        with pytest.raises(ConfigError, match=pattern):
            resolve_experiment(config_dir, manifests, write_experiment(tmp_path, body))

    rejects(BASE_EXPERIMENT.replace("reference: ref", "reference: ghost"), "ghost")
    rejects(BASE_EXPERIMENT.replace("  - id: cand\n", "  - id: ref\n"), "'ref'")
    rejects(BASE_EXPERIMENT.replace("  - id: cand\n    preset: preset-b\n", ""), "at least two")
    rejects(BASE_EXPERIMENT.replace("id: cand", "id: Bad Id"), "Bad Id")
    rejects(
        BASE_EXPERIMENT.replace("    preset: preset-a\n", "    preset: preset-a\n    swap: manual\n"), "'ref'"
    )
    rejects(BASE_EXPERIMENT.replace("repeats: 2", "repeats: 0"), "repeats 0")
    rejects(BASE_EXPERIMENT.replace("suite: exp-suite", "suite: bare"), "frozen sample manifest")
    rejects(BASE_EXPERIMENT.replace("suite: exp-suite", "suite: missing-suite"), "freeze")

    write_manifest(manifests / "t1.json", frozen_manifest(task_args={"fixture": "x.jsonl"}))
    rejects(BASE_EXPERIMENT, "task_args")
    write_manifest(manifests / "t1.json", frozen_manifest(task="other/task"))
    rejects(BASE_EXPERIMENT, "'other/task'")
