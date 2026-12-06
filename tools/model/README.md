# ChannelDeck model training tool (M2)

Trains the model advisor from export files the app writes (M1). It lives outside the app
bundle and runs on the machine you train on (the Omen). Plan: `design/plans/2026-12-06-local-model-advisor.md`.

> **Real analytics never go in git.** Keep export files and bundles outside the repo, or in
> `model-exports/` or `tools/model/data/` (both git-ignored). Everything committed here is
> synthetic.

## Setup (Python 3.11+)

```powershell
cd tools/model
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
```

macOS: `.venv/bin/python` instead of `.venv\Scripts\python`.

## Use

```powershell
# Check files are valid exports (also refuses a different schema version)
.venv\Scripts\python -m channeldeck_model check a.json b.json

# Evaluate, and write a bundle only if the model is releasable
.venv\Scripts\python -m channeldeck_model train a.json b.json --out ..\..\..\bundles\v1 --bundle-version 1

# Pipeline test with synthetic data (the model says nothing about a real channel)
.venv\Scripts\python -m channeldeck_model synth --out ..\..\..\synth --channels 3 --videos 300 --noise 0.3
.venv\Scripts\python -m pytest
```

## What it does

1. **Reads** exports strictly (`schema.py`, mirrors `src/shared/schemas/modelExport.ts`). A file
   with another `schemaVersion`, an unknown field, or titles that disagree with its flag is
   refused. The same fixtures are checked by the app's tests (`modelExportFixtures.test.ts`).
2. **Evaluates honestly** (`evaluate.py`). Per channel, the newest 20% of videos are the test set;
   the model never sees them. It is compared with the app's own posting-time heatmap and with
   "typical for everything". A bundle is **releasable** only if the shared model beats the heatmap
   _and_ is better than guessing typical _and_ ranks videos better than chance (p < 0.05), on at
   least 30 test videos. Otherwise nothing is written (`--force` overrides, and the manifest then
   says `releasable: false`).
3. **Trains** (`train.py`): gradient-boosted trees on log(score), shared across channels, from
   non-identifying features only. Then a small per-channel adjustment per weekday and 3-hour
   window, shrunk when a window has few videos.
4. **Writes a bundle** (`bundle.py`):
   - `base/model.json` + `base/manifest.json`: public-safe (no ids, titles or channel data).
   - `channels/<channelKey>.json`: **private** tuning. Never commit or publish this folder.

## Things to know

- **The gate is strict on purpose.** On synthetic data it released 0 of 40 pure-noise datasets,
  and a clear signal passed 14 of 20 at 900 rows and 19 of 20 at 1800. Few videos means "not
  enough data yet", not "no pattern". An earlier version only beat the heatmap and let noise
  through 13 of 20 times.
- **Per-channel tuning did not help on synthetic data** (slightly worse than the base alone),
  so the app should not rely on it until a real export shows otherwise.
- **Titles are not used in training yet.** `manifest.titlesUsed` is `false`. When they are, they
  go in the private per-channel layer only, never the public base.
- **`game` and `layout`** become columns only if seen at least 5 times (`vocabMinCount`).
- **For the app's loader (M3):** `model.json` format `channeldeck-gbt-v1`. Prediction is
  `init + learningRate * sum(tree values)`; walk each tree from node 0, go left when
  `x[feature] <= threshold`, stop at a leaf (`left == -1`). Compare in float32
  (`Math.fround`), as `bundle.predict_json` does; a test checks it equals scikit-learn exactly.
  Check `sha256` and `featureSchemaVersion` before loading, and refuse a mismatch.
- **Not done:** one 80/20 split gives few test videos. Rolling-origin evaluation would use
  more data and detect weaker signals.
