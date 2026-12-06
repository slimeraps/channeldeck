# Local model advisor: plan

Branch: `feat/local-model-advisor` (the only branch for this work). Advise only: the model
never picks slots or posts anything.

## Goal

A creator (or Cody) picks a channel and asks a question about it, such as "when should I post
Shorts?" or "what's working for this channel?". A local model, trained on analytics exported
from the app, answers with numbers and an uncertainty range. No analytics leave the machine
unless the creator sends an export file.

## Decisions (2026-12-06)

- Approach: a tabular model does the predicting; a small local LLM (LoRA adapter) turns the
  creator's question into queries on it and phrases the answer. The LLM never invents numbers.
- One shared base model, tuned per channel.
- Export flow: the app writes a features file, the creator reviews it and sends it by hand, the
  model is trained on the Omen, pushed, and Cody's Claude wires it into the repo.
- Cody's Mac is an M5 with 16 GB RAM. A 1B-3B model at 4-bit fits next to Electron; 7B does not.
- Channels with too little data (under `MIN_VIDEOS`, 12) see the existing statistical insights
  plus a "the model needs more data" note.
- Titles are a training feature, with a per-channel opt-in toggle, off by default.
- **Distribution split.** The public repo and releases hold only a base model trained on
  non-identifying features (timing, format, length, game, layout, captions, series, clip
  age and views). Per-channel tuning and anything derived from titles stays on the creator's
  Mac or in private storage. Cody's Claude may tighten this, never loosen it.

## Rules for this branch

- **No real analytics in git, ever.** Export files, training data and anything derived from
  titles are git-ignored (`model-exports/`, `tools/model/data/`). Only synthetic fixtures may
  be committed.
- Work happens on `feat/local-model-advisor` only. Two machines commit to it, on different
  files: `git pull --rebase` before every push. M1 touches `src/`; M2 touches `tools/model/`.
- The file format is `MODEL_FEATURE_SCHEMA_VERSION` in `src/shared/schemas/modelExport.ts`.
  Changing a field means bumping the version and updating both sides.
- Stop after each phase and wait for "go". Add a README Unreleased entry before any PR.

## Phases

- **M0 Feature schema. Done** (`a7c28eb`). `shared/schemas/modelExport.ts` (strict zod) and pure
  `domain/modelFeatures.ts`. Ids are salted hashes; titles only with the opt-in.
- **M1 Export in the app. (MacBook)** A per-channel titles opt-in setting (default off), IPC
  `model:export` (the 4-step channel checklist in CLAUDE.md), a service that builds the file from
  `rankVideos` output and writes it where the creator chooses, and a review screen showing the
  row count and what is included. The salted hash key is created per install and kept in
  settings. Never includes tokens or `secret.*`. Needs the DB tests, which don't run on the
  Windows machine (Application Control blocks the SQLite binary).
- **M2 Training tool. (Omen)** `tools/model/`, Python 3.11, outside the app bundle. Loads export
  files, refuses a schema-version mismatch, trains the shared tabular base (gradient boosting)
  plus a per-channel adjustment, evaluates on a time-based split against the existing
  statistical baseline, and writes the bundle. Starts with synthetic data to prove the pipeline;
  its first model is meaningless until real exports exist.
- **M3 Bundle and loader.** `manifest.json` (version, feature-schema version, training date, row
  counts, sha256, base-model-only flag). `main/model/` checks the checksum and schema version
  before loading and refuses a mismatch. Settings shows "model v3, trained on N videos".
- **M4 Advice.** Pure `domain/modelAdvice.ts` plus a service: best weekday and hour windows with an
  uncertainty range, shown in Insights next to the heatmap and labelled as a suggestion.
- **M5 Small LLM.** 1B-3B model, 4-bit, run locally (llama.cpp or MLX, to decide after a small
  spike on arm64 Electron). LoRA adapter trained on the Omen (QLoRA, 8 GB VRAM) on
  question -> structured query -> explanation pairs. The LLM calls `modelAdvice`; it never
  makes up a number.
- **M6 Packaging and Mac check.** `asarUnpack` for any native runtime, size budget, self-test
  addition. Verified by hand on a Mac.

## Risks

- Data volume is unknown per channel. M2 reports its own holdout error; if the model doesn't
  beat the statistical baseline, nothing ships.
- Titles are sensitive: opt-in, off by default, never in a public bundle.
- Weights can leak some of what they were trained on, which is why the public model is
  restricted to non-identifying features.
- The LLM runtime on arm64 Electron is the least certain piece.
- Where private bundles live is for Cody's Claude to decide within the split above, before M3.

## What exists on main to build on

- `video_snapshots`: views, likes and comments at fixed ages for every public upload.
- `domain/insights.ts`: age-normalised ranking, trait comparison, the posting-time heatmap.
- `google/analytics.ts`: YouTube Analytics v2 wrapper. `clips`: Twitch views, game.
- Gates already in use: `MIN_VIDEOS = 12`, `MIN_AGE_DAYS = 3`.

## Machines

- Omen: RTX 5070 Laptop (8 GB VRAM), 31 GB RAM, Python 3.11. Fine for tabular training and
  LoRA/QLoRA on a 1B-4B model; not for full fine-tuning of 7B+.
- MacBook: runs the real app, the DB tests and the macOS-only pieces (keychain, packaging).
