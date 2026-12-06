# Views by Channel Donut Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Analytics → Overview with All channels, show a donut card of each channel's share of total views.

**Architecture:** Each channel report carries `byChannel` (one entry); `combineReports()` concatenates and sorts them, so the All channels report sums to `totals.views`. The renderer draws the card from a pure slice helper.

**Tech Stack:** TypeScript, zod, React, Tailwind, plain SVG, Vitest.

**Spec:** `design/specs/2026-12-05-analytics-channel-share-design.md`

## Global Constraints

- No new YouTube API calls. No chart library (plain SVG like `DailyChart`).
- Card only when `report.accountId === 'all'` and `byChannel.length >= 2`.
- Share: whole %, non-zero under 1% → `"<1%"`. Zero total → "No views in this range."
- Slice color = channel `color`; missing channel → "Removed channel", gray.

## Review Focus

- One channel holds 100% and another 0: the 0-view channel draws no slice (no gap artefact), list shows 0%. → Task 2 test.
- Tiny share (e.g. 3 of 100,000 views): label "<1%", and the slice still gets a visible minimum length. → Task 2 test.
- Shares rounding to 101% or 99% in total: acceptable; labels are per channel, not forced to sum. (No test; noted.)
- A skipped channel must not appear in `byChannel`. → Task 1 (service test already covers skipped; assert `byChannel` there).

---

### Task 1: `byChannel` in the report

**Files:**

- Modify: `src/shared/schemas/analytics.ts` (`analyticsReportSchema`)
- Modify: `src/main/domain/analytics.ts` (`combineReports`, `AnalyticsReportCore`)
- Modify: `src/main/services/analytics.ts` (`channelReport`)
- Test: `src/main/domain/analytics.test.ts`, `src/main/services/analytics.test.ts`

**Interfaces:**

- Produces: `AnalyticsReport.byChannel: { accountId: number; views: number }[]`, sorted by views desc. `AnalyticsReportCore` gains `'byChannel'`.

- [ ] Test: in `combineReports` "adds counts…", give `a` `byChannel: [{accountId: 1, views: 100}]`, `b` `[{accountId: 2, views: 300}]`; expect `all.byChannel` `[{2,300},{1,100}]`. Empty case: `byChannel` `[]`.
- [ ] Test (service): All channels report with one skipped channel → `byChannel` lists only the fulfilled channels and sums to `totals.views`.
- [ ] Run `npm test -- analytics` → fails.
- [ ] Implement: schema field; `channelReport` sets `[{ accountId, views: totals.views }]`; `combineReports` flattens `r.byChannel` and sorts desc.
- [ ] Run tests → pass.

### Task 2: slice math + `ChannelShare` card

**Files:**

- Create: `src/renderer/src/lib/channelShare.ts`, `src/renderer/src/lib/channelShare.test.ts`
- Create: `src/renderer/src/components/analytics/ChannelShare.tsx`
- Modify: `src/renderer/src/pages/AnalyticsPage.tsx` (`Report`, between stat grid and "Views per day")

**Interfaces:**

- Consumes: `AnalyticsReport['byChannel']`, `AccountView[]`.
- Produces: `shareLabel(views: number, total: number): string` and
  `channelSlices(entries: {accountId: number; views: number}[], total: number): Slice[]`
  where `Slice = { accountId; views; share; start; length }` in percent of the ring (0–100), with a gap of `SLICE_GAP = 0.8` taken from each drawn slice and a minimum drawn length of `MIN_SLICE = 0.6`. Entries with 0 views get `length: 0`.

- [ ] Tests: `shareLabel(0,0)` → `'0%'`; `shareLabel(3,100000)` → `'<1%'`; `shareLabel(58,100)` → `'58%'`; `shareLabel(0,100)` → `'0%'`. `channelSlices` with views 61200/31500/12600: starts ascend, each `length = share*100 - SLICE_GAP`; with `[100, 0]` → second has length 0 and the first is the full ring (no gap when only one slice is drawn); tiny share → `length === MIN_SLICE`.
- [ ] Run → fail; implement; run → pass.
- [ ] `ChannelShare({ report, channels })`: returns null unless all + ≥2 entries; zero total → message; else SVG donut (r 15.915, stroke 5, rotated −90°), compact total in center, list rows (dot, title, `whole` views, `shareLabel`). Hover state shared by slice and row; others `opacity-50` (as `DailyChart`).
- [ ] Wire into `Report`.

### Task 3: docs, verify, ship

- [ ] README: Unreleased entry (dated 2026-12-05).
- [ ] `docs/features.html` Analytics section: one sentence on the views-by-channel donut.
- [ ] `npm run typecheck && npm run lint && npm test && npm run format:check`; launch `npm run dev`, check the card with All channels.
- [ ] Commit, PR, merge (Cody's go given), release, install.
