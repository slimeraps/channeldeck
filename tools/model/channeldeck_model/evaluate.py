"""Honest evaluation: train on the older videos, test on the newest, compare with what the app
already does.

The baseline is the app's own posting-time heatmap logic, per channel: the median log score
of the weekday and 3-hour window (when it has at least HEATMAP_MIN_COUNT videos), else of that
window pooled over every day, else the channel's median. A model that does not beat it has
learned nothing the app cannot already say, so it is not releasable.
"""

from __future__ import annotations

import math
from statistics import median

import numpy as np
from scipy.stats import spearmanr, wilcoxon

from . import features, train
from .dataset import by_channel

HEATMAP_MIN_COUNT = 3  # same as HEATMAP_MIN_COUNT in src/shared/schemas/insights.ts
TEST_FRACTION = 0.2
MIN_CHANNEL_ROWS = 20  # a channel with fewer videos is used for training only
MIN_TEST_ROWS = 30  # fewer test videos than this and the comparison means nothing
ALPHA = 0.05  # a result this likely to be luck (or less) counts as real


def time_split(rows: list[dict]) -> tuple[list[dict], list[dict], list[str]]:
    """(train, test, skipped channel keys). Per channel, the newest videos are the test set."""
    train_rows: list[dict] = []
    test_rows: list[dict] = []
    skipped: list[str] = []
    for channel, items in sorted(by_channel(rows).items()):
        if len(items) < MIN_CHANNEL_ROWS:
            train_rows += items
            skipped.append(channel)
            continue
        oldest_first = sorted(items, key=lambda r: (-r["targets"]["ageDays"], r["rowKey"]))
        n_test = max(1, math.ceil(len(items) * TEST_FRACTION))
        train_rows += oldest_first[:-n_test]
        test_rows += oldest_first[-n_test:]
    return train_rows, test_rows, skipped


def baseline_predictions(train_rows: list[dict], test_rows: list[dict]) -> np.ndarray:
    """Heatmap-style prediction for each test row, from that channel's training rows."""
    logs = {id(r): v for r, v in zip(train_rows, features.target(train_rows))}
    per_channel = by_channel(train_rows)
    out = []
    for row in test_rows:
        mine = per_channel.get(row["_channel"], [])
        f = row["features"]
        cell = [logs[id(r)] for r in mine if (r["features"]["weekday"], r["features"]["block"]) == (f["weekday"], f["block"])]
        pooled = [logs[id(r)] for r in mine if r["features"]["block"] == f["block"]]
        if len(cell) >= HEATMAP_MIN_COUNT:
            out.append(median(cell))
        elif len(pooled) >= HEATMAP_MIN_COUNT:
            out.append(median(pooled))
        else:
            out.append(median(logs[id(r)] for r in mine) if mine else 0.0)
    return np.array(out)


def metrics(pred: np.ndarray, actual: np.ndarray) -> dict:
    rmse = float(np.sqrt(np.mean((pred - actual) ** 2)))
    rho, p = 0.0, 1.0
    if len(actual) >= 3 and np.ptp(pred) != 0 and np.ptp(actual) != 0:
        res = spearmanr(pred, actual)
        if not math.isnan(res.statistic):
            rho, p = float(res.statistic), float(res.pvalue)
    return {"rmse": round(rmse, 6), "spearman": round(rho, 6), "spearmanP": round(p, 6)}


def better_than_constant_p(pred: np.ndarray, constant: np.ndarray, actual: np.ndarray) -> float:
    """p-value that the model's squared errors are NOT smaller than predicting a constant
    (paired Wilcoxon signed-rank, one-sided). Small = the model really is better."""
    diff = (pred - actual) ** 2 - (constant - actual) ** 2
    if not np.any(diff):
        return 1.0
    return float(wilcoxon(diff, alternative="less").pvalue)


def evaluate(rows: list[dict], *, seed: int = 0, **train_args) -> dict:
    train_rows, test_rows, skipped = time_split(rows)
    report: dict = {
        "trainRows": len(train_rows),
        "testRows": len(test_rows),
        "channels": len(by_channel(rows)),
        "skippedChannels": len(skipped),
        "minTestRows": MIN_TEST_ROWS,
    }
    if len(test_rows) == 0:
        report.update(base=None, tuned=None, baseline=None, constant=None, beatsBaseline=False)
        report["releasable"] = False
        report["reason"] = "no channel has enough videos to hold out a test set"
        return report

    model = train.train_base(train_rows, seed=seed, **train_args)
    actual = features.target(test_rows)
    base_pred = model.predict(test_rows)

    tuned_pred = base_pred.copy()
    tunings = {
        c: train.tune_channel(model, items, c) for c, items in by_channel(train_rows).items()
    }
    for i, row in enumerate(test_rows):
        tuned_pred[i] = train.apply_tuning(base_pred[i : i + 1], [row], tunings.get(row["_channel"]))[0]

    constant = np.full(len(test_rows), float(np.median(features.target(train_rows))))
    report["base"] = metrics(base_pred, actual)
    report["tuned"] = metrics(tuned_pred, actual)
    report["baseline"] = metrics(baseline_predictions(train_rows, test_rows), actual)
    report["constant"] = metrics(constant, actual)

    beats = (
        report["base"]["rmse"] < report["baseline"]["rmse"]
        and report["base"]["spearman"] > report["baseline"]["spearman"]
    )
    report["beatsBaseline"] = bool(beats)
    # Beating a noisy baseline is not enough: with no signal at all a model can still edge past
    # it by luck. It must also be clearly better than guessing "typical" for every video, and
    # its ranking of videos must be better than chance.
    vs_constant_p = better_than_constant_p(base_pred, constant, actual)
    report["vsConstantP"] = round(vs_constant_p, 6)
    real = vs_constant_p < ALPHA and report["base"]["spearmanP"] < ALPHA
    enough = len(test_rows) >= MIN_TEST_ROWS
    report["releasable"] = bool(beats and real and enough)
    if not enough:
        report["reason"] = f"only {len(test_rows)} test videos (need {MIN_TEST_ROWS})"
    elif not beats:
        report["reason"] = "the shared model does not beat the app's own posting-time heatmap"
    elif not real:
        report["reason"] = "the shared model is not clearly better than guessing typical for every video"
    else:
        report["reason"] = "ok"
    return report
