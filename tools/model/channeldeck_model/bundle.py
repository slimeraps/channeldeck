"""Writes and checks the model bundle the app loads (M3).

    <out>/base/model.json       public: the tree ensemble (no ids, no titles, no channel data)
    <out>/base/manifest.json    public: versions, row counts, metrics, sha256 of model.json
    <out>/channels/<key>.json   PRIVATE: that channel's tuning table; never publish this folder

model.json format "channeldeck-gbt-v1": prediction = init + learningRate * sum(tree outputs),
where each tree is walked from node 0: go left if x[feature[i]] <= threshold[i] else right,
stopping at a leaf (left[i] == -1) and adding value[i]. The comparison is done in float32
(Math.fround in JavaScript), exactly as scikit-learn does, so thresholds match.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from . import __version__, features
from .schema import SCHEMA_VERSION
from .train import BaseModel

FORMAT = "channeldeck-gbt-v1"


def _dump(obj: dict) -> bytes:
    return (json.dumps(obj, indent=2, sort_keys=True) + "\n").encode("utf-8")


def model_json(model: BaseModel) -> dict:
    gbr = model.gbr
    trees = []
    for stage in gbr.estimators_:
        t = stage[0].tree_
        trees.append(
            {
                "left": t.children_left.tolist(),
                "right": t.children_right.tolist(),
                "feature": t.feature.tolist(),
                "threshold": t.threshold.tolist(),
                "value": t.value[:, 0, 0].tolist(),
            }
        )
    return {
        "format": FORMAT,
        "target": "log(score)",
        "columns": features.column_names(model.spec),
        "spec": model.spec,
        "init": float(gbr.init_.constant_.ravel()[0]),
        "learningRate": float(gbr.learning_rate),
        "trees": trees,
    }


def predict_json(model: dict, x: list[float]) -> float:
    """Reference implementation of the bundle format; the app's loader must match it."""
    xs = np.float32(x)
    total = model["init"]
    for tree in model["trees"]:
        i = 0
        while tree["left"][i] != -1:
            i = tree["left"][i] if xs[tree["feature"][i]] <= tree["threshold"][i] else tree["right"][i]
        total += model["learningRate"] * tree["value"][i]
    return float(total)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_bundle(
    out: str | Path,
    model: BaseModel,
    tunings: dict[str, dict],
    report: dict,
    *,
    bundle_version: int,
    rows_total: int,
    trained_at: datetime | None = None,
) -> Path:
    out = Path(out)
    (out / "base").mkdir(parents=True, exist_ok=True)
    (out / "channels").mkdir(parents=True, exist_ok=True)

    model_bytes = _dump(model_json(model))
    (out / "base" / "model.json").write_bytes(model_bytes)
    manifest = {
        "bundleVersion": bundle_version,
        "featureSchemaVersion": SCHEMA_VERSION,
        "format": FORMAT,
        "modelFile": "model.json",
        "sha256": sha256_hex(model_bytes),
        "trainedAt": (trained_at or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "tool": f"channeldeck-model {__version__}",
        "rows": {"total": rows_total, "channels": report["channels"]},
        "publicSafe": True,
        "titlesUsed": False,
        "vocabMinCount": model.spec["minCount"],
        "finalFitOnAllRows": True,
        "evaluation": {
            k: report[k]
            for k in ("trainRows", "testRows", "base", "tuned", "baseline", "constant", "vsConstantP")
        },
        "releasable": report["releasable"],
        "reason": report["reason"],
    }
    (out / "base" / "manifest.json").write_bytes(_dump(manifest))
    for key, tuning in tunings.items():
        (out / "channels" / f"{key}.json").write_bytes(_dump(tuning))
    return out


def verify_bundle(out: str | Path) -> dict:
    """The manifest, if model.json still matches its checksum and the version is readable."""
    base = Path(out) / "base"
    manifest = json.loads((base / "manifest.json").read_text(encoding="utf-8"))
    if manifest["featureSchemaVersion"] != SCHEMA_VERSION:
        raise ValueError("bundle was trained on a different feature schema version")
    actual = sha256_hex((base / manifest["modelFile"]).read_bytes())
    if actual != manifest["sha256"]:
        raise ValueError("model.json does not match the checksum in manifest.json")
    return manifest
