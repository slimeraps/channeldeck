import json

import numpy as np
import pytest

from channeldeck_model import bundle, evaluate, features, synth, train
from channeldeck_model.dataset import by_channel, merge_exports


def dataset(channels=3, videos=150, **kw):
    return merge_exports(synth.make_export(c, videos, 1, **kw) for c in range(channels))


def strong(**kw):
    """Plenty of videos and a clear signal: the gate should let this through."""
    return dataset(videos=300, noise=0.3, **kw)


# --- dataset ------------------------------------------------------------------------------


def test_same_export_sent_twice_counts_once():
    e = synth.make_export(0, 20, 1)
    assert len(merge_exports([e, e])) == 20


def test_rows_keep_their_channel():
    rows = dataset(channels=2, videos=10)
    assert {r["_channel"] for r in rows} == {
        synth.make_export(0, 1)["channel"]["channelKey"],
        synth.make_export(1, 1)["channel"]["channelKey"],
    }


# --- features -----------------------------------------------------------------------------


def test_columns_match_encoded_width_and_rare_values_are_dropped():
    rows = dataset(channels=1, videos=60)
    rows[0]["features"]["game"] = "OneOffGame"
    spec = features.build_spec(rows, min_count=5)
    assert "OneOffGame" not in spec["games"]
    assert features.encode(rows, spec).shape == (60, len(features.column_names(spec)))


def test_unknown_game_encodes_as_all_zero():
    rows = dataset(channels=1, videos=60)
    spec = features.build_spec(rows, min_count=5)
    row = json.loads(json.dumps(rows[0]))
    row["features"]["game"] = "BrandNewGame"
    vec = features.encode([row], spec)[0]
    names = features.column_names(spec)
    assert all(vec[i] == 0 for i, n in enumerate(names) if n.startswith("game="))


def test_titles_never_become_features():
    with_titles = dataset(channels=1, videos=40, titles=True)
    without = dataset(channels=1, videos=40, titles=False)
    spec = features.build_spec(without)
    assert features.column_names(spec) == features.column_names(features.build_spec(with_titles))
    assert np.array_equal(features.encode(with_titles, spec), features.encode(without, spec))


# --- evaluation ---------------------------------------------------------------------------


def test_time_split_tests_on_the_newest_videos_of_each_channel():
    rows = dataset(channels=2, videos=50)
    tr, te, skipped = evaluate.time_split(rows)
    assert skipped == [] and len(te) == 20 and len(tr) == 80
    for channel, items in by_channel(rows).items():
        newest_train = min(r["targets"]["ageDays"] for r in tr if r["_channel"] == channel)
        oldest_test = max(r["targets"]["ageDays"] for r in te if r["_channel"] == channel)
        assert newest_train >= oldest_test  # nothing in test is older than anything in train


def test_small_channel_is_training_only():
    rows = dataset(channels=1, videos=150) + [
        {**r, "_channel": "ffff000000000001"} for r in dataset(channels=1, videos=10)
    ]
    _, te, skipped = evaluate.time_split(rows)
    assert skipped == ["ffff000000000001"]
    assert all(r["_channel"] != "ffff000000000001" for r in te)


def test_model_beats_the_heatmap_baseline_when_there_is_a_signal():
    report = evaluate.evaluate(strong())
    assert report["releasable"] is True, report
    assert report["base"]["rmse"] < report["baseline"]["rmse"]
    assert report["base"]["spearman"] > report["baseline"]["spearman"]


def test_pure_noise_is_not_releasable():
    report = evaluate.evaluate(dataset(signal=0.0))
    assert report["releasable"] is False


def test_noise_is_never_released_whatever_the_seed():
    # The gate once let pure noise through on 13 of 20 seeds because it only compared with the
    # (noisy) heatmap baseline. It must now also beat "typical for everything" with real
    # statistical confidence.
    for seed in range(12):
        rows = merge_exports(synth.make_export(c, 150, seed, signal=0.0) for c in range(3))
        assert evaluate.evaluate(rows)["releasable"] is False, seed


def test_too_few_test_videos_is_not_releasable():
    report = evaluate.evaluate(dataset(channels=1, videos=60))
    assert report["testRows"] < evaluate.MIN_TEST_ROWS
    assert report["releasable"] is False and "test videos" in report["reason"]


def test_no_channel_big_enough_to_hold_out_data():
    report = evaluate.evaluate(dataset(channels=2, videos=10))
    assert report["releasable"] is False and report["base"] is None


def test_training_is_deterministic():
    rows = dataset(channels=2, videos=80)
    a = train.train_base(rows, seed=3).predict(rows)
    b = train.train_base(rows, seed=3).predict(rows)
    assert np.array_equal(a, b)


# --- per-channel tuning -------------------------------------------------------------------


def test_tuning_shrinks_sparse_windows_and_ignores_unseen_ones():
    rows = dataset(channels=1, videos=100)
    model = train.train_base(rows)
    key = rows[0]["_channel"]
    tuning = train.tune_channel(model, rows, key)
    assert tuning["channelKey"] == key
    for cell in tuning["cells"].values():
        assert cell["n"] >= 1
    base = model.predict(rows[:3])
    unseen = {**rows[0], "features": {**rows[0]["features"], "weekday": 7, "block": 7}}
    tuning["cells"].pop("7:7", None)
    out = train.apply_tuning(model.predict([unseen]), [unseen], tuning)
    assert out[0] == pytest.approx(model.predict([unseen])[0] + tuning["offset"])
    assert train.apply_tuning(base, rows[:3], None) is base


# --- bundle -------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def written(tmp_path_factory):
    rows = strong(titles=True)
    report = evaluate.evaluate(rows)
    model = train.train_base(rows)
    tunings = {c: train.tune_channel(model, items, c) for c, items in by_channel(rows).items()}
    out = tmp_path_factory.mktemp("bundle")
    bundle.write_bundle(out, model, tunings, report, bundle_version=4, rows_total=len(rows))
    return out, model, rows, tunings


def test_json_trees_predict_exactly_what_sklearn_predicts(written):
    out, model, rows, _ = written
    spec = json.loads((out / "base" / "model.json").read_text())
    sample = rows[::7]
    expected = model.predict(sample)
    got = [bundle.predict_json(spec, row) for row in features.encode(sample, model.spec).tolist()]
    assert np.allclose(got, expected, atol=1e-9)


def test_manifest_has_checksum_and_versions(written):
    out, *_ = written
    manifest = bundle.verify_bundle(out)
    assert manifest["bundleVersion"] == 4
    assert manifest["featureSchemaVersion"] == 1
    assert manifest["publicSafe"] is True and manifest["titlesUsed"] is False
    assert manifest["releasable"] is True


def test_tampered_model_fails_verification(written):
    out, *_ = written
    path = out / "base" / "model.json"
    original = path.read_bytes()
    try:
        path.write_bytes(original.replace(b'"init"', b'"init" ', 1))
        with pytest.raises(ValueError, match="checksum"):
            bundle.verify_bundle(out)
    finally:
        path.write_bytes(original)


def test_public_files_hold_no_channel_titles_or_row_data(written):
    out, _, rows, tunings = written
    public = "".join(p.read_text() for p in (out / "base").iterdir())
    for channel in tunings:
        assert channel not in public
    assert "Synthetic clip" not in public
    assert not any(r["rowKey"] in public for r in rows)


def test_only_the_private_folder_names_channels(written):
    out, _, _, tunings = written
    assert {p.stem for p in (out / "channels").iterdir()} == set(tunings)
