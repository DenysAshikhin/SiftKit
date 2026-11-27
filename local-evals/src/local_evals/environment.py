"""Captures what a run ran on. Reads files and asks git and nvidia-smi; never runs the engine."""

import hashlib
import platform
import subprocess
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from importlib import metadata
from pathlib import Path
from typing import TypeVar

from local_evals.config import Strict
from local_evals.siftkit import EngineIdentity, Identity

T = TypeVar("T")

PACKAGES = ("inspect-ai", "inspect-evals", "openai", "httpx", "pydantic")
# How long a probe command may run before its field is reported unavailable.
PROBE_TIMEOUT_SECONDS = 20


def utc_text(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class Unavailable:
    reason: str


class GitState(Strict):
    commit: str
    dirty: bool


class Gpu(Strict):
    name: str
    driver: str
    memory_total_mib: int


class Environment(Strict):
    """environment.json: the host, captured once per run."""

    started_at_utc: str
    os: str
    cpu: str | None
    python: str
    gpu: Gpu | None
    packages: dict[str, str | None]
    siftkit: GitState | None
    unavailable: dict[str, str]
    scrubbed_env: list[str]
    mocked: bool


class ModelFile(Strict):
    name: str
    size: int
    modified_utc: str
    # Only for .json files up to HASHED_FILE_LIMIT_BYTES; weight files are listed, never read.
    sha256: str | None


class VariantEnvironment(Strict):
    """variants/<id>/environment.json: what served one variant."""

    identity: Identity | None
    tabbyapi: GitState | None
    exllamav3_version: str | None
    model_files: list[ModelFile] | None
    unavailable: dict[str, str]

    def backend(self) -> tuple[EngineIdentity | None, GitState | None, str | None]:
        """The backend build: the identity's engine block, the Tabby commit, the ExLlamaV3 version."""
        engine = self.identity.engine if self.identity is not None else None
        return engine, self.tabbyapi, self.exllamav3_version


# Larger .json files are listed but not read; weight files are never read.
HASHED_FILE_LIMIT_BYTES = 1024 * 1024


def run_probe(command: list[str]) -> str | Unavailable:
    try:
        completed = subprocess.run(
            command, capture_output=True, text=True, timeout=PROBE_TIMEOUT_SECONDS, check=False
        )
    except OSError as error:
        return Unavailable(f"{command[0]} could not be started: {error}")
    except subprocess.TimeoutExpired:
        return Unavailable(f"{command[0]} timed out after {PROBE_TIMEOUT_SECONDS} seconds")
    if completed.returncode != 0:
        stderr = next(
            (line.strip() for line in completed.stderr.splitlines() if line.strip()), "no error output"
        )
        return Unavailable(f"{command[0]} exited with code {completed.returncode}: {stderr}")
    return completed.stdout.strip()


def git_state(directory: Path) -> GitState | Unavailable:
    commit = run_probe(["git", "-C", str(directory), "rev-parse", "HEAD"])
    if isinstance(commit, Unavailable):
        return commit
    status = run_probe(["git", "-C", str(directory), "status", "--porcelain"])
    if isinstance(status, Unavailable):
        return status
    return GitState(commit=commit, dirty=status != "")


def exllamav3_version(python_path: Path) -> str | Unavailable:
    """Version of the engine installed next to `python_path`, read from its dist-info directory name."""
    root = python_path.parent.parent
    posix = root / "lib" / "python*" / "site-packages"
    candidates = [root / "Lib" / "site-packages"]
    candidates += [directory / "site-packages" for directory in sorted((root / "lib").glob("python*"))]
    for site_packages in candidates:
        matches = sorted(site_packages.glob("exllamav3-*.dist-info"))
        if matches:
            return matches[-1].name.removeprefix("exllamav3-").removesuffix(".dist-info")
    return Unavailable(f"no exllamav3 dist-info directory under {candidates[0]} or {posix}")


def _gpu() -> Gpu | Unavailable:
    row = run_probe(
        ["nvidia-smi", "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader,nounits"]
    )
    if isinstance(row, Unavailable):
        return row
    fields = [field.strip() for field in row.splitlines()[0].split(",")] if row else []
    if len(fields) != 3 or not fields[2].isdigit():
        return Unavailable(f"nvidia-smi printed an unexpected row: {row!r}")
    return Gpu(name=fields[0], driver=fields[1], memory_total_mib=int(fields[2]))


def _package_version(name: str) -> str | None:
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def model_files(model_path: Path) -> list[ModelFile] | Unavailable:
    """Top-level files of a model directory, sorted by name; small .json files are hashed."""
    if not model_path.is_dir():
        return Unavailable(f"model directory does not exist: {model_path}")
    files: list[ModelFile] = []
    for path in sorted(model_path.iterdir(), key=lambda item: item.name):
        if not path.is_file():
            continue
        stat = path.stat()
        digest: str | None = None
        if path.suffix == ".json" and stat.st_size <= HASHED_FILE_LIMIT_BYTES:
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
        files.append(
            ModelFile(
                name=path.name,
                size=stat.st_size,
                modified_utc=utc_text(datetime.fromtimestamp(stat.st_mtime, tz=UTC)),
                sha256=digest,
            )
        )
    return files


def _resolve(name: str, result: T | Unavailable, unavailable: dict[str, str]) -> T | None:
    """Record the probe's reason when it is unavailable; return its value, or None."""
    if isinstance(result, Unavailable):
        unavailable[name] = result.reason
        return None
    return result


def collect_host(
    repo_root: Path, started_at: datetime, *, scrubbed_env: list[str], mocked: bool
) -> Environment:
    unavailable: dict[str, str] = {}
    gpu = _resolve("gpu", _gpu(), unavailable)
    siftkit = _resolve("siftkit", git_state(repo_root), unavailable)
    return Environment(
        started_at_utc=utc_text(started_at),
        os=platform.platform(),
        cpu=platform.processor() or None,
        python=sys.version.split()[0],
        gpu=gpu,
        packages={name: _package_version(name) for name in PACKAGES},
        siftkit=siftkit,
        unavailable=unavailable,
        scrubbed_env=scrubbed_env,
        mocked=mocked,
    )


def collect_variant(identity: Identity | None) -> VariantEnvironment:
    """What served one variant; a mock run has an empty one."""
    if identity is None:
        return VariantEnvironment(
            identity=None, tabbyapi=None, exllamav3_version=None, model_files=None, unavailable={}
        )
    model_path = identity.requested.settings.ModelPath
    files: list[ModelFile] | Unavailable
    if model_path is None:
        files = Unavailable("the identity does not report a ModelPath")
    else:
        files = model_files(Path(model_path))
    unavailable: dict[str, str] = {}
    tabbyapi = _resolve("tabbyapi", git_state(Path(identity.engine.workingDirectory)), unavailable)
    python_path = Path(identity.engine.pythonPath)
    engine_version = _resolve("exllamav3_version", exllamav3_version(python_path), unavailable)
    model_files_value = _resolve("model_files", files, unavailable)
    return VariantEnvironment(
        identity=identity,
        tabbyapi=tabbyapi,
        exllamav3_version=engine_version,
        model_files=model_files_value,
        unavailable=unavailable,
    )
