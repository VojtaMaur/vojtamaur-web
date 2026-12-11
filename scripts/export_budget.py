"""Fit an export into an exact byte budget using measured candidates."""
from dataclasses import dataclass
from math import ceil, sqrt


@dataclass(frozen=True)
class Measurement:
    size: int
    adjustable_bytes: int | None = None


def fit_budget(configurations, limit: int, measure):
    """Return the best measured fit, or the smallest measured candidate.

    Configurations are hashable and ordered from highest to lowest quality.
    Size estimates choose where to probe; only real byte counts decide the
    result. After a fit, bisect the bracket back toward higher quality.
    """
    choices = tuple(dict.fromkeys(configurations))
    last = len(choices) - 1
    measured = {}
    failed, passed = -1, None
    probe = 0
    previous_size = None
    while True:
        result = measure(choices[probe])
        measured[probe] = result.size
        if result.size <= limit:
            passed = probe
        else:
            failed = probe
        if passed is not None:
            if passed - failed == 1:
                return choices[passed]
            probe = (failed + passed) // 2
        elif probe == last:
            return choices[min(measured, key=measured.get)]
        else:
            adjustable = result.adjustable_bytes if result.adjustable_bytes is not None else result.size
            available = limit - (result.size - adjustable)
            savings = None if previous_size is None else previous_size - result.size
            stalled = savings is not None and savings <= max(512, result.size // 500)
            if available <= 0 or stalled:
                probe = last
            else:
                # Pixel count roughly follows the square of linear dimensions.
                # Leave room for smaller-than-predicted gains and integer steps.
                slow = savings is not None and 2 * savings < result.size - limit
                fraction = max(0.5 if slow else 0.10, 1 - sqrt(available / adjustable))
                probe += max(1, ceil((last - probe) * fraction))
            previous_size = result.size
