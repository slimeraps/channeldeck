"""Command line: python -m channeldeck_model <synth|check|train> ..."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import bundle, evaluate, synth, train
from .dataset import by_channel, load_dataset
from .schema import ExportError


def _cmd_synth(args: argparse.Namespace) -> int:
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for c in range(args.channels):
        data = synth.make_export(
            c, args.videos, args.seed, noise=args.noise, signal=args.signal, titles=args.titles
        )
        path = out / f"synthetic-channel-{c}.json"
        path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        print(f"wrote {path} ({args.videos} videos)")
    print("These files are synthetic: a model trained on them says nothing about a real channel.")
    return 0


def _cmd_check(args: argparse.Namespace) -> int:
    rows = load_dataset(args.exports)
    print(f"ok: {len(rows)} rows from {len(by_channel(rows))} channel(s)")
    return 0


def _cmd_train(args: argparse.Namespace) -> int:
    rows = load_dataset(args.exports)
    report = evaluate.evaluate(rows, seed=args.seed)
    print(json.dumps({k: v for k, v in report.items()}, indent=2))
    if not report["releasable"] and not args.force:
        print(f"\nNot releasable: {report['reason']}. Nothing written (use --force to write anyway).")
        return 1
    model = train.train_base(rows, seed=args.seed)
    tunings = {c: train.tune_channel(model, items, c) for c, items in by_channel(rows).items()}
    bundle.write_bundle(
        args.out, model, tunings, report, bundle_version=args.bundle_version, rows_total=len(rows)
    )
    print(f"\nWrote bundle v{args.bundle_version} to {args.out}")
    print("  base/      public-safe: model.json + manifest.json")
    print("  channels/  PRIVATE: per-channel tuning. Never commit or publish this folder.")
    if not report["releasable"]:
        print("  WARNING: written with --force; the manifest says releasable=false.")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="channeldeck_model", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("synth", help="write synthetic exports (pipeline test only)")
    s.add_argument("--out", required=True)
    s.add_argument("--channels", type=int, default=3)
    s.add_argument("--videos", type=int, default=150)
    s.add_argument("--seed", type=int, default=0)
    s.add_argument("--noise", type=float, default=0.5)
    s.add_argument("--signal", type=float, default=1.0, help="0 = pure noise")
    s.add_argument("--titles", action="store_true")
    s.set_defaults(fn=_cmd_synth)

    c = sub.add_parser("check", help="validate export files")
    c.add_argument("exports", nargs="+")
    c.set_defaults(fn=_cmd_check)

    t = sub.add_parser("train", help="evaluate, then write a bundle if it beats the baseline")
    t.add_argument("exports", nargs="+")
    t.add_argument("--out", required=True, help="bundle folder (keep it outside git)")
    t.add_argument("--bundle-version", type=int, required=True)
    t.add_argument("--seed", type=int, default=0)
    t.add_argument("--force", action="store_true", help="write even if not releasable")
    t.set_defaults(fn=_cmd_train)

    args = p.parse_args(argv)
    try:
        return args.fn(args)
    except ExportError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
