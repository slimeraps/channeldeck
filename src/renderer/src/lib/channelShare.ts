/**
 * Slice math for the "Views by channel" donut. Positions are in percent of the ring (0–100),
 * the unit an SVG circle with circumference 100 uses for stroke-dasharray/offset.
 */

/** Space left after each drawn slice so neighbours don't touch. */
export const SLICE_GAP = 0.8
/** Shortest slice drawn, so a channel with a tiny share is still visible. */
export const MIN_SLICE = 0.6

export interface ChannelSlice {
  accountId: number
  views: number
  /** 0–1 of the total. */
  share: number
  /** Where the slice starts on the ring (0–100). */
  start: number
  /** Drawn length on the ring (0–100); 0 means no slice. */
  length: number
}

/** A channel's share of the total as a whole percent; "<1%" for a small but real share. */
export function shareLabel(views: number, total: number): string {
  if (total <= 0 || views <= 0) return '0%'
  const percent = (views / total) * 100
  return percent < 1 ? '<1%' : `${Math.round(percent)}%`
}

/** One slice per entry, in the entries' order, starting at the top of the ring. */
export function channelSlices(
  entries: readonly { accountId: number; views: number }[],
  total: number
): ChannelSlice[] {
  const drawn = total > 0 ? entries.filter((e) => e.views > 0).length : 0
  let start = 0
  return entries.map((e) => {
    const share = total > 0 && e.views > 0 ? e.views / total : 0
    const span = share * 100
    const length = share === 0 ? 0 : drawn === 1 ? 100 : Math.max(MIN_SLICE, span - SLICE_GAP)
    const slice = { accountId: e.accountId, views: e.views, share, start, length }
    start += span
    return slice
  })
}
