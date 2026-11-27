"""Validated configuration. Every file is parsed into a frozen model; unknown keys are errors."""

import re
from pathlib import Path
from typing import Literal, TypeVar

import yaml
from pydantic import BaseModel, ConfigDict, JsonValue, ValidationError, field_validator, model_validator

from local_evals.guard import CloudEndpointError, assert_loopback

VARIANT_ID = r"^[a-z0-9][a-z0-9._-]*$"


def is_variant_id(value: str) -> bool:
    return re.fullmatch(VARIANT_ID, value) is not None


class ConfigError(Exception):
    """A configuration file is missing, malformed, or names something that does not exist."""


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Endpoint(Strict):
    base_url: str
    # Name of the environment variable holding the key; the key itself is never stored.
    api_key_env: str | None

    @field_validator("base_url")
    @classmethod
    def _require_loopback(cls, value: str) -> str:
        try:
            assert_loopback(value)
        except CloudEndpointError as error:
            raise ValueError(str(error)) from error
        return value.rstrip("/")


class ModelProvenance(Strict):
    """Facts SiftKit cannot know. Every key is required; an unknown value is an explicit null."""

    base_checkpoint: str | None
    hf_repo: str | None
    hf_revision: str | None
    quant_format: str | None
    nominal_bpw: float | None
    quantizer_revision: str | None
    calibration: str | None
    tokenizer: str | None


class Registry(Strict):
    endpoints: dict[str, Endpoint]
    models: dict[str, ModelProvenance]

    def endpoint(self, name: str, source: Path) -> Endpoint:
        """The named endpoint; the error names the file it should be defined in."""
        if name not in self.endpoints:
            raise ConfigError(f"Endpoint {name!r} is not defined in {source}.")
        return self.endpoints[name]


class GenerationProfile(Strict):
    name: str
    temperature: float
    top_p: float
    top_k: int | None
    min_p: float | None
    seed: int | None
    enable_thinking: bool
    reasoning_effort: str | None


class TaskSpec(Strict):
    id: str
    evaluator: Literal["inspect"]
    # "module:function" of the task factory; every task is built by importing it.
    factory: str
    sandbox: bool
    judge: bool
    # Needs native or emulated tool calling.
    tools: bool
    extras: list[str]
    dataset: str | None
    # The dataset needs accepted terms and a Hugging Face token.
    gated: bool
    license: str | None
    primary_metric: str | None
    # Further metrics a report shows beside the primary one.
    report_metrics: list[str]
    # Sample metadata key used for stratified selection; null selects without strata.
    stratify_by: str | None
    # The evaluator release this entry was checked against.
    verified_with: str


class TaskCatalog(Strict):
    tasks: list[TaskSpec]

    def get(self, task_id: str) -> TaskSpec:
        for spec in self.tasks:
            if spec.id == task_id:
                return spec
        raise ConfigError(f"Task {task_id!r} is not in configs/tasks.yaml; only catalogued tasks can run.")


class Variant(Strict):
    id: str
    preset: str
    overrides: dict[str, JsonValue] = {}
    tool_mode: Literal["native", "emulated"] = "native"
    # manual: the backend itself is changed by hand between variants; the runner pauses before it.
    swap: Literal["auto", "manual"] = "auto"
    note: str | None = None

    @field_validator("id")
    @classmethod
    def _valid_id(cls, value: str) -> str:
        if not is_variant_id(value):
            raise ValueError(f"Variant id {value!r} must match {VARIANT_ID}.")
        return value


class SuiteTask(Strict):
    task: str
    # Labels this entry when a suite lists one task more than once.
    name: str | None = None
    limit: int | None = None
    # Path under the manifests directory of the frozen sample manifest. Exclusive with `limit`.
    sample_manifest: str | None = None
    max_tokens: int
    task_args: dict[str, JsonValue] = {}

    @property
    def key(self) -> str:
        return self.name if self.name is not None else self.task

    @model_validator(mode="after")
    def _name_not_empty(self) -> "SuiteTask":
        if self.name == "":
            raise ValueError(f"Suite entry for {self.task!r} has an empty name; a label must not be empty.")
        return self

    @model_validator(mode="after")
    def _limit_xor_sample_manifest(self) -> "SuiteTask":
        if self.limit is not None and self.sample_manifest is not None:
            raise ValueError(
                f"Suite entry for {self.task!r} sets both limit and sample_manifest; they are exclusive."
            )
        return self


class Suite(Strict):
    name: str
    tasks: list[SuiteTask]

    @model_validator(mode="after")
    def _unique_keys(self) -> "Suite":
        keys = [task.key for task in self.tasks]
        if len(keys) != len(set(keys)):
            duplicate = next(key for key in keys if keys.count(key) > 1)
            raise ValueError(f"Suite {self.name!r} lists key {duplicate!r} more than once.")
        return self


class Limits(Strict):
    max_wall_minutes: int
    max_retries: int
    request_timeout_seconds: int
    allow_cloud: Literal[False]


class ExperimentFile(Strict):
    name: str
    endpoint: str
    generation: str
    suite: str
    reference: str
    variants: list[Variant]
    repeats: int = 1
    # The single field this experiment means to vary; null for a deployment comparison.
    changed_field: str | None

    @field_validator("name")
    @classmethod
    def _valid_name(cls, value: str) -> str:
        if not is_variant_id(value):
            raise ValueError(f"Experiment name {value!r} must match {VARIANT_ID}.")
        return value

    @field_validator("repeats")
    @classmethod
    def _repeats_in_range(cls, value: int) -> int:
        if not 1 <= value <= 10:
            raise ValueError(f"repeats {value} must be between 1 and 10.")
        return value

    @field_validator("variants")
    @classmethod
    def _two_unique_variants(cls, value: list[Variant]) -> list[Variant]:
        if len(value) < 2:
            raise ValueError(f"An experiment needs at least two variants; {len(value)} given.")
        ids = [variant.id for variant in value]
        if len(ids) != len(set(ids)):
            duplicate = next(variant_id for variant_id in ids if ids.count(variant_id) > 1)
            raise ValueError(f"Variant id {duplicate!r} appears more than once.")
        return value

    @model_validator(mode="after")
    def _reference_among_variants(self) -> "ExperimentFile":
        by_id = {variant.id: variant for variant in self.variants}
        if self.reference not in by_id:
            raise ValueError(f"Reference {self.reference!r} is not among the variant ids.")
        if by_id[self.reference].swap != "auto":
            raise ValueError(
                f"Reference variant {self.reference!r} must be swap: auto; it is already running."
            )
        return self


ModelT = TypeVar("ModelT", bound=BaseModel)


def load_yaml(path: Path, model: type[ModelT]) -> ModelT:
    try:
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise ConfigError(f"Config file not found: {path}") from error
    except yaml.YAMLError as error:
        raise ConfigError(f"{path}: invalid YAML: {error}") from error
    try:
        return model.model_validate(raw)
    except ValidationError as error:
        raise ConfigError(f"{path}: {error}") from error


def load_endpoint(config_dir: Path, name: str) -> Endpoint:
    """The named endpoint from models.yaml."""
    source = config_dir / "models.yaml"
    return load_yaml(source, Registry).endpoint(name, source)
