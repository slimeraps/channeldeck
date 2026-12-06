"""Synthetic exports with a known, planted signal.

Used to prove the pipeline end to end before real exports exist, and as test fixtures. A model
trained on this data says nothing about any real channel. Channel keys start with `ffff` so a
synthetic file is never mistaken for a real one.
"""

from __future__ import annotations

import hashlib
import math
import random
from datetime import datetime, timezone

from .schema import SCHEMA_VERSION

GAMES = ("Valorant", "Minecraft", "Just Chatting", "Fortnite")
LAYOUTS = ("blur", "crop", "split")
EXPORTED_AT = datetime(2026, 12, 6, 12, 0, tzinfo=timezone.utc)


def _key(text: str, prefix: str = "") -> str:
    return (prefix + hashlib.sha256(text.encode()).hexdigest())[:16]


def title_shape(title: str) -> dict:
    return {
        "length": len(title),
        "hasNumber": any(c.isdigit() for c in title),
        "hasEmoji": False,
        "isQuestion": "?" in title,
        "hasCapsWord": any(w.isupper() and len(w) >= 3 for w in title.split()),
        "hasHashtag": "#" in title,
    }


def true_log_score(f: dict, channel_idx: int) -> float:
    """The planted signal, in log score. Each channel has its own best evening hour."""
    peak = 17 + channel_idx % 4
    value = 0.0
    if abs(f["hour"] - peak) <= 1:
        value += 0.6
    if f["weekday"] in (6, 7) and f["hour"] >= 17:
        value += 0.3
    if f["captions"]:
        value += 0.25
    if f["format"] == "shorts" and f["durationSec"] < 35:
        value += 0.2
    if f["source"] == "outside":
        value -= 0.2
    return value


def make_export(
    channel_idx: int,
    n_videos: int,
    seed: int = 0,
    *,
    noise: float = 0.5,
    signal: float = 1.0,
    titles: bool = False,
) -> dict:
    """One channel's export. `signal=0` gives pure noise (nothing to learn)."""
    rng = random.Random(f"{seed}:{channel_idx}")
    rows = []
    for i in range(n_videos):
        hour = rng.randrange(24)
        is_short = rng.random() < 0.75
        has_clip = rng.random() < 0.6
        f = {
            "format": "shorts" if is_short else "videos",
            "weekday": rng.randint(1, 7),
            "hour": hour,
            "block": hour // 3,
            "durationSec": float(rng.randint(15, 59) if is_short else rng.randint(120, 900)),
            "tagCount": rng.randint(0, 12),
            "game": rng.choice(GAMES) if has_clip else None,
            "layout": rng.choice(LAYOUTS) if is_short else None,
            "captions": rng.choice([True, False]) if is_short else None,
            "inSeries": rng.choice([True, False]),
            "source": rng.choice(["autopost", "channeldeck", "outside"]),
            "clipViews": float(rng.randint(5, 3000)) if has_clip else None,
            "clipAgeDays": round(rng.uniform(0, 10), 2) if has_clip else None,
        }
        log_score = signal * true_log_score(f, channel_idx) + rng.gauss(0, noise)
        score = math.exp(log_score)
        age_days = round(rng.uniform(4, 400), 3)
        views_per_day = score * 200
        row = {
            "rowKey": _key(f"synthetic:{channel_idx}:{i}"),
            "features": f,
            "targets": {
                "score": score,
                "viewsPerDay": views_per_day,
                "views": int(views_per_day * max(age_days, 1)),
                "likes": int(score * 20),
                "comments": int(score * 2),
                "averageViewPercentage": round(min(100.0, 40 + 10 * log_score), 2),
                "ageDays": age_days,
            },
        }
        if titles:
            title = f"Synthetic clip {i}"
            row["titleData"] = {"title": title, "shape": title_shape(title)}
        rows.append(row)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "exportedAt": EXPORTED_AT.isoformat().replace("+00:00", "Z"),
        "channel": {
            "channelKey": _key(f"synthetic-channel:{channel_idx}", prefix="ffff"),
            "zone": "America/New_York",
            "titlesIncluded": titles,
        },
        "rows": rows,
    }
