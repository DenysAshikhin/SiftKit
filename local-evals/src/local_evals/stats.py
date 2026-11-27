"""Exact and seeded statistics for comparing runs. Standard library only."""

import math
import random
from collections.abc import Sequence
from dataclasses import dataclass

WILSON_Z = 1.959963984540054
LOW_QUANTILE = 0.025
HIGH_QUANTILE = 0.975


@dataclass(frozen=True)
class Interval:
    low: float
    high: float


def mcnemar_exact(wins: int, losses: int) -> float:
    """Two-sided exact binomial p-value on the discordant pairs. 1.0 when there are none."""
    pairs = wins + losses
    tail = sum(math.comb(pairs, k) for k in range(min(wins, losses) + 1))
    total = 2**pairs
    return min(2 * tail, total) / total


def wilson_interval(successes: int, total: int) -> Interval | None:
    """95% Wilson score interval for a proportion; None when total is 0."""
    if total == 0:
        return None
    z_squared = WILSON_Z * WILSON_Z
    root = WILSON_Z * math.sqrt(z_squared + 4 * successes * (total - successes) / total)
    centre = 2 * successes + z_squared
    scale = 2 * (total + z_squared)
    return Interval(max(0.0, (centre - root) / scale), min(1.0, (centre + root) / scale))


def paired_bootstrap(
    cluster_deltas: Sequence[float], *, seed: int, resamples: int = 10_000
) -> Interval | None:
    """95% percentile interval of the mean paired difference, resampling clusters. None for no clusters."""
    if not cluster_deltas:
        return None
    rng = random.Random(seed)
    count = len(cluster_deltas)
    means = sorted(sum(rng.choices(cluster_deltas, k=count)) / count for _ in range(resamples))
    return Interval(nearest_rank(means, LOW_QUANTILE), nearest_rank(means, HIGH_QUANTILE))


def nearest_rank(ordered: Sequence[float], quantile: float) -> float:
    """The nearest-rank percentile of an ascending sequence: index ceil(q * n) - 1, clamped."""
    index = math.ceil(quantile * len(ordered)) - 1
    return ordered[min(max(index, 0), len(ordered) - 1)]
