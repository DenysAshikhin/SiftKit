"""Seeded stratified sample selection and the frozen sample manifests that pin a run's inputs."""

from collections.abc import Mapping, Sequence
from pathlib import Path

from pydantic import JsonValue, ValidationError

from local_evals.config import Strict, TaskSpec
from local_evals.evaluators.base import Evaluator, SampleInfo
from local_evals.jsonio import digest_of, indented_json


class SampleManifestError(Exception):
    """The sample population cannot be frozen, or a manifest file cannot be trusted."""


class FrozenSample(Strict):
    id: str
    content_hash: str


class SampleManifest(Strict):
    task: str
    task_args: dict[str, JsonValue]
    evaluator: str
    # Copied from the catalogue entry, so a manifest states what it was checked with.
    verified_with: str
    seed: int
    stratify_by: str | None
    population: int
    samples: list[FrozenSample]

    def digest(self) -> str:
        return digest_of(self.model_dump(mode="json"))

    def ids(self) -> list[str]:
        return [sample.id for sample in self.samples]


def select_samples(population: Sequence[SampleInfo], count: int, seed: int) -> list[SampleInfo]:
    """Seeded stratified selection; a sample's order key depends only on the seed and its id."""
    _reject_invalid_population(population)
    size = len(population)
    strata = _group(population)
    # Clamped so the one allocation path also selects everything when the count reaches the population.
    seats = _seats({name: len(members) for name, members in strata.items()}, min(count, size), size)
    selected = [
        sample for name in sorted(strata, key=str) for sample in _smallest(strata[name], seats[name], seed)
    ]
    return sorted(selected, key=lambda sample: sample.sample_id)


def freeze(
    spec: TaskSpec,
    task_args: Mapping[str, JsonValue],
    evaluator: Evaluator,
    count: int | None,
    seed: int,
) -> SampleManifest:
    """List a task's samples, select a subset, and freeze the chosen ids and content hashes."""
    listed = evaluator.list_samples(spec.id, task_args, spec.factory, spec.stratify_by)
    selected = select_samples(listed, len(listed) if count is None else count, seed)
    return SampleManifest(
        task=spec.id,
        task_args=dict(task_args),
        evaluator=evaluator.name,
        verified_with=spec.verified_with,
        seed=seed,
        stratify_by=spec.stratify_by,
        population=len(listed),
        samples=[FrozenSample(id=info.sample_id, content_hash=info.content_hash) for info in selected],
    )


def load_manifest(path: Path) -> SampleManifest:
    try:
        return SampleManifest.model_validate_json(path.read_text(encoding="utf-8"))
    except (OSError, ValidationError) as error:
        raise SampleManifestError(f"Cannot read manifest {path}: {error}") from error


def write_manifest(path: Path, manifest: SampleManifest) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(indented_json(manifest.model_dump(mode="json")), encoding="utf-8")


def verify(manifest: SampleManifest, scored: Mapping[str, str]) -> list[str]:
    """Ids whose scored content hash differs from the frozen one, or that were not scored at all."""
    drifted: list[str] = []
    for sample in manifest.samples:
        if scored.get(sample.id) != sample.content_hash:
            drifted.append(sample.id)
    return drifted


def _reject_invalid_population(population: Sequence[SampleInfo]) -> None:
    seen: set[str] = set()
    for sample in population:
        if sample.sample_id in seen:
            raise SampleManifestError(f"Sample {sample.sample_id!r} appears twice in the population.")
        seen.add(sample.sample_id)
    strata = {sample.stratum for sample in population}
    if None in strata and len(strata) > 1:
        raise SampleManifestError("The population mixes samples with and without a stratum.")


def _group(population: Sequence[SampleInfo]) -> dict[str | None, list[SampleInfo]]:
    grouped: dict[str | None, list[SampleInfo]] = {}
    for sample in population:
        grouped.setdefault(sample.stratum, []).append(sample)
    return grouped


def _seats(sizes: Mapping[str | None, int], count: int, population: int) -> dict[str | None, int]:
    allocated = {name: (count * size) // population for name, size in sizes.items()}
    remainder = count - sum(allocated.values())
    order = sorted(sizes, key=lambda name: (-((count * sizes[name]) % population), str(name)))
    for name in order[:remainder]:
        allocated[name] += 1
    # While the sample spans every stratum, give an empty one a seat borrowed from the fullest.
    while count >= len(allocated):
        empty = [name for name in allocated if allocated[name] == 0]
        if not empty:
            break
        target = min(empty, key=str)
        donors = [name for name in allocated if name != target and allocated[name] > 1]
        if not donors:
            break
        donor = min(donors, key=lambda name: (-allocated[name], str(name)))
        allocated[donor] -= 1
        allocated[target] += 1
    return allocated


def _smallest(members: Sequence[SampleInfo], seats: int, seed: int) -> list[SampleInfo]:
    return sorted(members, key=lambda sample: digest_of([seed, sample.sample_id]))[:seats]
