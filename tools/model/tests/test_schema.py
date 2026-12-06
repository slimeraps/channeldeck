import copy
import json
from pathlib import Path

import pytest

from channeldeck_model.schema import ExportError, load_export, validate_export

FIXTURES = Path(__file__).parent / "fixtures"


def fixture(name="export_v1.json") -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def test_fixtures_are_valid():
    assert len(load_export(FIXTURES / "export_v1.json")["rows"]) == 14
    titled = load_export(FIXTURES / "export_v1_titles.json")
    assert titled["channel"]["titlesIncluded"] is True
    assert all("titleData" in r for r in titled["rows"])


def test_version_mismatch_names_both_versions():
    d = fixture()
    d["schemaVersion"] = 2
    with pytest.raises(ExportError, match=r"version 2.*reads version 1"):
        validate_export(d)


@pytest.mark.parametrize(
    "mutate, message",
    [
        (lambda d: d["rows"][0].update(videoId="abc"), "unknown fields"),
        (lambda d: d["rows"][0]["features"].update(clipper="x"), "unknown fields"),
        (lambda d: d["rows"][0]["features"].update(hour=24), "hour"),
        (lambda d: d["rows"][0]["features"].update(weekday=0), "weekday"),
        (lambda d: d["rows"][0]["features"].update(hour=True), "hour"),
        (lambda d: d["rows"][0]["features"].update(source="youtube"), "source"),
        (lambda d: d["rows"][0]["targets"].update(score=-1), "score"),
        (lambda d: d["rows"][0].update(rowKey="not-hex"), "rowKey"),
        (lambda d: d["channel"].update(channelKey="UC123"), "channelKey"),
        (lambda d: d["channel"].update(titlesIncluded=True), "titleData"),
        (lambda d: d.update(exportedAt="2026-12-06T12:00:00+01:00"), "exportedAt"),
    ],
)
def test_rejects_bad_files(mutate, message):
    d = copy.deepcopy(fixture())
    mutate(d)
    with pytest.raises(ExportError, match=message):
        validate_export(d)


def test_titles_flag_must_match_rows():
    d = fixture("export_v1_titles.json")
    d["channel"]["titlesIncluded"] = False
    with pytest.raises(ExportError, match="titleData"):
        validate_export(d)


def test_not_json_is_a_clear_error(tmp_path):
    p = tmp_path / "x.json"
    p.write_text("{nope", encoding="utf-8")
    with pytest.raises(ExportError, match="not valid JSON"):
        load_export(p)
