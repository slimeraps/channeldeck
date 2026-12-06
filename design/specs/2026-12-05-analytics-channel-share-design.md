# Analytics: views by channel (donut) — design

Date: 2026-12-05 · Size: small change

## Why

On Analytics → Overview with **All channels** selected, the Views tile shows one added-up number. Cody wants to see at a glance how much each channel contributes to that total.

## Goals

- A "Views by channel" card that appears only for **All channels**: a donut with the total in the middle, and a list beside it with each channel's dot, name, views and share (%).
- The donut's total equals the Views tile. Same date range, same channels.

## Non-goals

- No breakdown of other metrics (watch time, subscribers, likes).
- No click-to-filter (clicking a channel doesn't switch the page to it).
- No new YouTube API calls or quota.

## Anti-goals

- Numbers that don't add up to the Views tile.
- A card that shows up when it says nothing (a single channel at 100%).

## Approaches considered

- **A. Donut card under the stat tiles, with a list beside it.** Picked: easiest to read, numbers visible without hovering, fits how the page already stacks sections.
- B. Small pie beside "Views per day": compact, but squeezes the daily chart (worst on 90 days).
- C. Tiny pie inside the Views tile: smallest, but the numbers only show on hover.

## Design

**Data (main).** The All channels report is already built from one report per channel (`services/analytics.ts`, combined by the pure `combineReports()` in `domain/analytics.ts`). Add `byChannel: { accountId, views }[]` to `analyticsReportSchema`, filled from each channel report's `totals.views` and sorted by views, highest first. A single-channel report gets a one-entry list. Channels left out (in `skipped`) aren't in it, so it always sums to `totals.views`. The report cache is in memory, so the new field needs no migration.

**UI (renderer).** New `components/analytics/ChannelShare.tsx`, placed in `AnalyticsPage` `Report` between the stat tiles and "Views per day", styled like the other cards (`rounded-xl border bg-card`).

- Donut drawn as plain SVG, like `DailyChart` (no chart library). Each slice uses the channel's own `color`, with a small gap between slices. Center: compact total ("105K") and "views".
- List: dot, channel title, views (whole number), share.

## Calls I made (Claude's, open to change)

- Shown only when `accountId === 'all'` **and** at least two channels are in `byChannel`. With one left (others skipped), the card is hidden.
- If the total is 0 views, the card shows "No views in this range." instead of an empty ring.
- Share is a whole %; a non-zero share under 1% shows as "<1%". Channels with 0 views stay in the list at 0% (no slice).
- Hovering a slice or a list row highlights that channel in both and dims the rest, matching the daily chart's hover.
- A removed channel (no longer in accounts) shows as "Removed channel" in a gray slice, as Top videos already does.
- Two channels can share a color (colors are user-picked). The list order and position make it clear enough, so no extra handling.

## Tests

- `domain/analytics.test.ts`: `combineReports` fills `byChannel`, sorted, summing to `totals.views`.
- A pure helper for slice math (shares, "<1%", gap/offsets), unit-tested next to it.
- Typecheck, lint, tests, and a check in `npm run dev` with All channels selected.

## Docs

- README: entry under **Unreleased**.
- Website: one line in the Analytics section of `docs/features.html`.
