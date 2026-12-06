"""The shared base model and the per-channel adjustment.

Base: gradient-boosted trees on log(score), trained on every channel together. It holds only
non-identifying features and is the only part that may be published.

Tuning: per channel, a small table of how far this channel's videos in each weekday/3-hour
window land above or below the base prediction, shrunk towards zero when a window has few
videos. It is private to the channel and is never part of the public base.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from sklearn.ensemble import GradientBoostingRegressor

from . import features

# Shrinkage: a window with n videos gets n / (n + SHRINK) of its measured offset.
SHRINK = 5.0


@dataclass
class BaseModel:
    gbr: GradientBoostingRegressor
    spec: dict

    def predict(self, rows: list[dict]) -> np.ndarray:
        if not rows:
            return np.zeros(0)
        return self.gbr.predict(features.encode(rows, self.spec))


def train_base(
    rows: list[dict],
    *,
    seed: int = 0,
    n_estimators: int = 150,
    max_depth: int = 3,
    learning_rate: float = 0.05,
    min_count: int = 5,
) -> BaseModel:
    if len(rows) < 2:
        raise ValueError("need at least 2 rows to train")
    spec = features.build_spec(rows, min_count=min_count)
    gbr = GradientBoostingRegressor(
        loss="squared_error",
        n_estimators=n_estimators,
        max_depth=max_depth,
        learning_rate=learning_rate,
        min_samples_leaf=5,
        subsample=0.8,
        random_state=seed,
    )
    gbr.fit(features.encode(rows, spec), features.target(rows))
    return BaseModel(gbr=gbr, spec=spec)


def _cell(row: dict) -> str:
    f = row["features"]
    return f"{f['weekday']}:{f['block']}"


def tune_channel(model: BaseModel, rows: list[dict], channel_key: str) -> dict:
    """Private per-channel table from that channel's own training rows."""
    residual = features.target(rows) - model.predict(rows)
    offset = float(residual.sum() / (len(rows) + SHRINK)) if len(rows) else 0.0
    sums: dict[str, list[float]] = {}
    for row, r in zip(rows, residual - offset):
        sums.setdefault(_cell(row), []).append(float(r))
    cells = {
        cell: {"n": len(v), "adjust": float(sum(v) / (len(v) + SHRINK))}
        for cell, v in sorted(sums.items())
    }
    return {"channelKey": channel_key, "shrink": SHRINK, "offset": offset, "cells": cells}


def apply_tuning(base_pred: np.ndarray, rows: list[dict], tuning: dict | None) -> np.ndarray:
    """Base prediction plus the channel's offset and window adjustment."""
    if tuning is None:
        return base_pred
    adjust = np.array([tuning["cells"].get(_cell(r), {"adjust": 0.0})["adjust"] for r in rows])
    return base_pred + tuning["offset"] + adjust
