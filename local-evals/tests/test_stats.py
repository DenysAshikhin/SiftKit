import pytest

from local_evals.stats import Interval, mcnemar_exact, nearest_rank, paired_bootstrap, wilson_interval


@pytest.mark.parametrize(
    ("wins", "losses", "expected"),
    [(0, 0, 1.0), (5, 5, 1.0), (1, 5, 0.21875), (5, 1, 0.21875), (0, 6, 0.03125), (2, 10, 0.03857421875)],
)
def test_mcnemar_exact_matches_hand_computed_values(wins: int, losses: int, expected: float) -> None:
    assert mcnemar_exact(wins, losses) == expected


def test_wilson_interval() -> None:
    assert wilson_interval(0, 0) is None
    half = wilson_interval(50, 100)
    assert half is not None
    assert half.low == pytest.approx(0.4038, abs=1e-4)
    assert half.high == pytest.approx(0.5962, abs=1e-4)
    none = wilson_interval(0, 10)
    assert none is not None
    assert none.low == 0.0
    assert none.high == pytest.approx(0.2775, abs=1e-4)
    every = wilson_interval(10, 10)
    assert every is not None
    assert every.high == pytest.approx(1.0)
    assert every.low == pytest.approx(0.7225, abs=1e-4)


def test_paired_bootstrap_is_seeded_and_degenerate_cases_are_exact() -> None:
    assert paired_bootstrap([], seed=1) is None
    assert paired_bootstrap([0.25] * 30, seed=1) == Interval(0.25, 0.25)
    mixed = [1.0, -1.0] * 50
    first = paired_bootstrap(mixed, seed=11, resamples=2000)
    assert first == paired_bootstrap(mixed, seed=11, resamples=2000)
    assert first is not None
    assert first.low < 0.0 < first.high
    assert first.low == pytest.approx(-first.high, abs=0.15)
    shifted = paired_bootstrap([0.5 + delta for delta in mixed], seed=11, resamples=2000)
    assert shifted is not None
    assert shifted.low == pytest.approx(first.low + 0.5)
    assert shifted.high == pytest.approx(first.high + 0.5)


def test_nearest_rank_picks_ceil_index_and_clamps() -> None:
    ordered = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0]
    assert nearest_rank(ordered, 0.1) == 1.0
    assert nearest_rank(ordered, 0.5) == 5.0
    assert nearest_rank(ordered, 0.9) == 9.0
    assert nearest_rank(ordered, 0.0) == 1.0
    assert nearest_rank(ordered, 1.0) == 10.0
    assert nearest_rank([7.0], 0.9) == 7.0
