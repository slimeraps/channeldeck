"""Strict reader for the export file. Mirrors src/shared/schemas/modelExport.ts.

Both sides are checked against the same fixtures in tests/fixtures (the TypeScript side in
src/main/domain/modelExportFixtures.test.ts), so a change to one that is not made to the
other fails a test. Bump SCHEMA_VERSION here and MODEL_FEATURE_SCHEMA_VERSION there together.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1

FORMATS = ("shorts", "videos")
SOURCES = ("autopost", "channeldeck", "outside")

_KEY = re.compile(r"^[0-9a-f]{16}$")

_TOP = {"schemaVersion", "exportedAt", "channel", "rows"}
_CHANNEL = {"channelKey", "zone", "titlesIncluded"}
_ROW = {"rowKey", "features", "targets"}
_ROW_OPTIONAL = {"titleData"}
_FEATURES = {
    "format", "weekday", "hour", "block", "durationSec", "tagCount", "game", "layout",
    "captions", "inSeries", "source", "clipViews", "clipAgeDays",
}  # fmt: skip
_TARGETS = {
    "score", "viewsPerDay", "views", "likes", "comments", "averageViewPercentage", "ageDays",
}  # fmt: skip
_TITLE_DATA = {"title", "shape"}
_SHAPE = {"length", "hasNumber", "hasEmoji", "isQuestion", "hasCapsWord", "hasHashtag"}


class ExportError(ValueError):
    """The file is not a valid export (or is a version this tool cannot read)."""


def _fail(where: str, message: str) -> None:
    raise ExportError(f"{where}: {message}")


def _keys(obj: Any, where: str, required: set[str], optional: set[str] = frozenset()) -> None:
    if not isinstance(obj, dict):
        _fail(where, "expected an object")
    missing = required - obj.keys()
    extra = obj.keys() - required - optional
    if missing:
        _fail(where, f"missing {sorted(missing)}")
    if extra:
        _fail(where, f"unknown fields {sorted(extra)}")


def _is_num(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _is_int(x: Any) -> bool:
    return isinstance(x, int) and not isinstance(x, bool)


def _num(obj: dict, key: str, where: str, *, nullable: bool = False, minimum: float = 0) -> None:
    v = obj[key]
    if v is None and nullable:
        return
    if not _is_num(v) or v != v or v < minimum:
        _fail(where, f"{key} must be a number >= {minimum}" + (" or null" if nullable else ""))


def _int(obj: dict, key: str, where: str, lo: int, hi: int | None = None) -> None:
    v = obj[key]
    if not _is_int(v) or v < lo or (hi is not None and v > hi):
        _fail(where, f"{key} must be an integer in [{lo}, {hi if hi is not None else 'inf'}]")


def _bool_or_null(obj: dict, key: str, where: str) -> None:
    if obj[key] is not None and not isinstance(obj[key], bool):
        _fail(where, f"{key} must be true, false or null")


def validate_export(data: Any) -> dict:
    """Return `data` if it is a valid export, else raise ExportError."""
    if isinstance(data, dict) and "schemaVersion" in data and data["schemaVersion"] != SCHEMA_VERSION:
        _fail(
            "file",
            f"schema version mismatch: the file is version {data['schemaVersion']!r}, "
            f"this tool reads version {SCHEMA_VERSION}",
        )
    _keys(data, "file", _TOP)
    if not isinstance(data["exportedAt"], str) or not data["exportedAt"].endswith("Z"):
        _fail("file", "exportedAt must be a UTC ISO-8601 string ending in Z")

    channel = data["channel"]
    _keys(channel, "channel", _CHANNEL)
    if not isinstance(channel["channelKey"], str) or not _KEY.match(channel["channelKey"]):
        _fail("channel", "channelKey must be 16 lowercase hex characters")
    if not isinstance(channel["zone"], str) or not channel["zone"]:
        _fail("channel", "zone must be a non-empty string")
    if not isinstance(channel["titlesIncluded"], bool):
        _fail("channel", "titlesIncluded must be true or false")

    if not isinstance(data["rows"], list):
        _fail("file", "rows must be a list")
    for i, row in enumerate(data["rows"]):
        where = f"rows[{i}]"
        _keys(row, where, _ROW, _ROW_OPTIONAL)
        if not isinstance(row["rowKey"], str) or not _KEY.match(row["rowKey"]):
            _fail(where, "rowKey must be 16 lowercase hex characters")
        if ("titleData" in row) != channel["titlesIncluded"]:
            _fail(where, "titleData must be on every row when titles are included, and on none otherwise")

        f = row["features"]
        _keys(f, f"{where}.features", _FEATURES)
        w = f"{where}.features"
        if f["format"] not in FORMATS:
            _fail(w, f"format must be one of {FORMATS}")
        _int(f, "weekday", w, 1, 7)
        _int(f, "hour", w, 0, 23)
        _int(f, "block", w, 0, 7)
        _num(f, "durationSec", w)
        _int(f, "tagCount", w, 0)
        for key in ("game", "layout"):
            if f[key] is not None and not isinstance(f[key], str):
                _fail(w, f"{key} must be a string or null")
        _bool_or_null(f, "captions", w)
        _bool_or_null(f, "inSeries", w)
        if f["source"] not in SOURCES:
            _fail(w, f"source must be one of {SOURCES}")
        _num(f, "clipViews", w, nullable=True)
        _num(f, "clipAgeDays", w, nullable=True)

        t = row["targets"]
        _keys(t, f"{where}.targets", _TARGETS)
        w = f"{where}.targets"
        _num(t, "score", w)
        _num(t, "viewsPerDay", w)
        _int(t, "views", w, 0)
        _int(t, "likes", w, 0)
        _int(t, "comments", w, 0)
        _num(t, "averageViewPercentage", w, nullable=True, minimum=-1e18)
        _num(t, "ageDays", w)

        if "titleData" in row:
            td = row["titleData"]
            _keys(td, f"{where}.titleData", _TITLE_DATA)
            if not isinstance(td["title"], str):
                _fail(f"{where}.titleData", "title must be a string")
            _keys(td["shape"], f"{where}.titleData.shape", _SHAPE)
    return data


def load_export(path: str | Path) -> dict:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise ExportError(f"{path}: not valid JSON ({e})") from e
    try:
        return validate_export(data)
    except ExportError as e:
        raise ExportError(f"{path}: {e}") from e
