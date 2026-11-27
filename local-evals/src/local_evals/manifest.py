"""The one resolved manifest that serves both a suite run and an experiment."""

from pathlib import Path
from typing import Literal

from local_evals.config import (
    ConfigError,
    Endpoint,
    ExperimentFile,
    GenerationProfile,
    Limits,
    ModelProvenance,
    Registry,
    Strict,
    Suite,
    Variant,
    is_variant_id,
    load_yaml,
)
from local_evals.jsonio import digest_of
from local_evals.samples import SampleManifest, SampleManifestError, load_manifest


class ResolvedManifest(Strict):
    kind: Literal["suite", "experiment"]
    name: str
    endpoint_name: str
    endpoint: Endpoint
    generation: GenerationProfile
    suite: Suite
    limits: Limits
    reference: str
    variants: list[Variant]
    repeats: int
    changed_field: str | None
    # By preset id; a preset without a models.yaml entry resolves to None.
    provenance: dict[str, ModelProvenance | None]
    # Task key -> the frozen sample manifest itself; only tasks that have one.
    sample_manifests: dict[str, SampleManifest]

    def digest(self) -> str:
        return digest_of(self.model_dump(mode="json"))

    def protocol_digest(self) -> str:
        """Digest of what two runs must share to be compared: generation, suite, repeats, sample manifests."""
        return digest_of(
            self.model_dump(mode="json", include={"generation", "suite", "repeats", "sample_manifests"})
        )

    @property
    def reference_variant(self) -> Variant:
        return self.variant(self.reference)

    def variant(self, variant_id: str) -> Variant:
        for candidate in self.variants:
            if candidate.id == variant_id:
                return candidate
        raise ConfigError(f"Variant {variant_id!r} is not in manifest {self.name!r}.")

    def run_order(self) -> list[Variant]:
        """The reference first, then the other variants in manifest order: the order a run loads them."""
        reference = self.reference_variant
        return [reference, *(variant for variant in self.variants if variant.id != reference.id)]

    def planned_samples(self, task_key: str) -> int | None:
        """Samples one repeat of the entry plans: its frozen ids, else its limit, else unknown (None)."""
        for entry in self.suite.tasks:
            if entry.key == task_key:
                frozen = self.sample_manifests.get(task_key)
                return len(frozen.samples) if frozen is not None else entry.limit
        raise ConfigError(f"Task {task_key!r} is not in manifest {self.name!r}.")

    def planned_pairs(self, task_key: str, observed_samples: int) -> int:
        """(sample, repeat) pairs the entry plans: planned samples, else the observed count, times repeats."""
        planned = self.planned_samples(task_key)
        return (observed_samples if planned is None else planned) * self.repeats


def resolve_manifest(
    config_dir: Path,
    manifests_dir: Path,
    *,
    endpoint: str,
    model: str,
    suite: str,
    generation: str,
) -> ResolvedManifest:
    """A suite run: one variant whose id and preset are the model, one repeat, no changed field."""
    if not is_variant_id(model):
        raise ConfigError(
            f"Preset id {model!r} is not a valid variant id; "
            "run it through an experiment file with an explicit variant id."
        )
    return _assemble(
        config_dir,
        manifests_dir,
        kind="suite",
        name=suite,
        endpoint=endpoint,
        generation=generation,
        suite=suite,
        reference=model,
        variants=[Variant(id=model, preset=model)],
        repeats=1,
        changed_field=None,
    )


def resolve_experiment(config_dir: Path, manifests_dir: Path, path: Path) -> ResolvedManifest:
    """An experiment file: its variants and repeats over a suite whose entries all freeze their samples."""
    experiment = load_yaml(path, ExperimentFile)
    manifest = _assemble(
        config_dir,
        manifests_dir,
        kind="experiment",
        name=experiment.name,
        endpoint=experiment.endpoint,
        generation=experiment.generation,
        suite=experiment.suite,
        reference=experiment.reference,
        variants=experiment.variants,
        repeats=experiment.repeats,
        changed_field=experiment.changed_field,
    )
    for entry in manifest.suite.tasks:
        if entry.sample_manifest is None:
            raise ConfigError(
                f"Experiment {experiment.name!r} compares runs, so every suite entry needs a frozen sample "
                f"manifest; the entry for {entry.task!r} names none."
            )
    return manifest


def _assemble(
    config_dir: Path,
    manifests_dir: Path,
    *,
    kind: Literal["suite", "experiment"],
    name: str,
    endpoint: str,
    generation: str,
    suite: str,
    reference: str,
    variants: list[Variant],
    repeats: int,
    changed_field: str | None,
) -> ResolvedManifest:
    """Loads the shared config, resolves the endpoint, and embeds the suite's frozen sample manifests."""
    registry = load_yaml(config_dir / "models.yaml", Registry)
    suite_file = load_yaml(config_dir / "suites" / f"{suite}.yaml", Suite)
    return ResolvedManifest(
        kind=kind,
        name=name,
        endpoint_name=endpoint,
        endpoint=registry.endpoint(endpoint, config_dir / "models.yaml"),
        generation=load_yaml(config_dir / "generation" / f"{generation}.yaml", GenerationProfile),
        suite=suite_file,
        limits=load_yaml(config_dir / "limits.yaml", Limits),
        reference=reference,
        variants=variants,
        repeats=repeats,
        changed_field=changed_field,
        provenance={variant.preset: registry.models.get(variant.preset) for variant in variants},
        sample_manifests=_embed_sample_manifests(manifests_dir, suite_file),
    )


def _embed_sample_manifests(manifests_dir: Path, suite_file: Suite) -> dict[str, SampleManifest]:
    """Every sample_manifest the suite names, checked against its entry and embedded by task key."""
    embedded: dict[str, SampleManifest] = {}
    for entry in suite_file.tasks:
        if entry.sample_manifest is None:
            continue
        path = manifests_dir / entry.sample_manifest
        if not path.is_file():
            raise ConfigError(f"Sample manifest {path} is missing; run 'local-evals freeze' to create it.")
        try:
            manifest = load_manifest(path)
        except SampleManifestError as error:
            raise ConfigError(str(error)) from error
        if manifest.task != entry.task:
            raise ConfigError(
                f"Sample manifest {path} is for task {manifest.task!r}, not suite entry {entry.task!r}."
            )
        if manifest.task_args != entry.task_args:
            raise ConfigError(
                f"Sample manifest {path} task_args {manifest.task_args!r} "
                f"differ from the suite entry's {entry.task_args!r}."
            )
        embedded[entry.key] = manifest
    return embedded
