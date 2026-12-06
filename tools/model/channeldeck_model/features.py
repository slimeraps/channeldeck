"""Turns export rows into the numeric matrix the model trains on.

Only non-identifying fields go in (the public base model's rule): titles, row keys and channel
keys are never features. `game` and `layout` become one-hot columns for values seen at least
`min_count` times, so a rare game cannot be read back out of a published model.
"""

from __future__ import annotations

import math
from collections import Counter
from typing import Iterable

import numpy as np

# Floor for log(score): a video with a score of 0 would otherwise be -inf.
MIN_SCORE = 0.01

BASE_COLUMNS = (
    "format_shorts",
    "weekday",
    "hour",
    "duration_sec",
    "tag_count",
    "captions",  # -1 unknown, 0 no, 1 yes
    "in_series",  # -1 unknown, 0 no, 1 yes
    "source_autopost",
    "source_channeldeck",
    "source_outside",
    "has_clip",
    "clip_views_log1p",
    "clip_age_days",  # -1 when there is no clip
)


def build_spec(rows: Iterable[dict], min_count: int = 5) -> dict:
    """Vocabulary for the one-hot columns, from training rows only."""
    games: Counter[str] = Counter()
    layouts: Counter[str] = Counter()
    for r in rows:
        f = r["features"]
        if f["game"] is not None:
            games[f["game"]] += 1
        if f["layout"] is not None:
            layouts[f["layout"]] += 1
    return {
        "minCount": min_count,
        "games": sorted(g for g, n in games.items() if n >= min_count),
        "layouts": sorted(v for v, n in layouts.items() if n >= min_count),
    }


def column_names(spec: dict) -> list[str]:
    return (
        list(BASE_COLUMNS)
        + [f"game={g}" for g in spec["games"]]
        + [f"layout={v}" for v in spec["layouts"]]
    )


def _tri(value: bool | None) -> int:
    return -1 if value is None else int(value)


def encode_row(f: dict, spec: dict) -> list[float]:
    clip_views = f["clipViews"]
    clip_age = f["clipAgeDays"]
    out = [
        1.0 if f["format"] == "shorts" else 0.0,
        float(f["weekday"]),
        float(f["hour"]),
        float(f["durationSec"]),
        float(f["tagCount"]),
        float(_tri(f["captions"])),
        float(_tri(f["inSeries"])),
        1.0 if f["source"] == "autopost" else 0.0,
        1.0 if f["source"] == "channeldeck" else 0.0,
        1.0 if f["source"] == "outside" else 0.0,
        0.0 if clip_views is None else 1.0,
        0.0 if clip_views is None else math.log1p(clip_views),
        -1.0 if clip_age is None else float(clip_age),
    ]
    out += [1.0 if f["game"] == g else 0.0 for g in spec["games"]]
    out += [1.0 if f["layout"] == v else 0.0 for v in spec["layouts"]]
    return out


def encode(rows: list[dict], spec: dict) -> np.ndarray:
    if not rows:
        return np.zeros((0, len(column_names(spec))))
    return np.array([encode_row(r["features"], spec) for r in rows], dtype=np.float64)


def target(rows: list[dict]) -> np.ndarray:
    """What the model predicts: log of the age-normalised score (0 = a typical video)."""
    return np.array([math.log(max(r["targets"]["score"], MIN_SCORE)) for r in rows])
