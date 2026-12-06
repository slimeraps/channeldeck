"""Loads several export files into one list of rows tagged with their channel."""

from __future__ import annotations

from pathlib import Path
from typing import Iterable

from .schema import ExportError, load_export, validate_export


def merge_exports(exports: Iterable[dict]) -> list[dict]:
    """Flat rows, each with a private `_channel` field. A row sent twice (same rowKey in the
    same channel) is kept once, so re-exporting a channel does not count its videos twice."""
    rows: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for export in exports:
        validate_export(export)
        channel = export["channel"]["channelKey"]
        for row in export["rows"]:
            key = (channel, row["rowKey"])
            if key in seen:
                continue
            seen.add(key)
            rows.append({**row, "_channel": channel})
    return rows


def load_dataset(paths: Iterable[str | Path]) -> list[dict]:
    paths = list(paths)
    if not paths:
        raise ExportError("no export files given")
    return merge_exports(load_export(p) for p in paths)


def by_channel(rows: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for r in rows:
        out.setdefault(r["_channel"], []).append(r)
    return out
