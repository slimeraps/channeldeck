import {
  EARLY_MILESTONES,
  EARLY_PEERS_MIN,
  type EarlyVerdict,
  type EarlyViews
} from '@shared/schemas/earlyViews'

/**
 * Early views, pure: which milestones are due for a video, and how its views compare with the
 * channel's earlier uploads at the same milestone.
 */

const HOUR_MS = 3_600_000

/** Twice the typical views or more. */
export const TAKING_OFF_RATIO = 2
/** Under 40% of the typical views. */
export const SLOW_RATIO = 0.4

/** Shorts are at most 3 minutes; without a ChannelDeck post to ask, length decides. */
export const SHORT_MAX_SEC = 180

/**
 * The latest a milestone may be saved: a quarter past it, plus half an hour. A count taken
 * later than that (the Mac was asleep) would make the video look better than it was, so that
 * milestone is skipped.
 */
export function milestoneDeadlineHours(milestone: number): number {
  return milestone * 1.25 + 0.5
}

/** Once a video is past this age nothing more is saved for it. */
export const TRACK_HOURS = milestoneDeadlineHours(Math.max(...EARLY_MILESTONES))

export function ageHours(publishedAtUtc: string, now: Date): number {
  return (now.getTime() - Date.parse(publishedAtUtc)) / HOUR_MS
}

/** Milestones that can be saved right now: reached, not too late, not saved yet. */
export function dueMilestones(age: number, saved: ReadonlySet<number>): number[] {
  return EARLY_MILESTONES.filter(
    (m) => !saved.has(m) && age >= m && age <= milestoneDeadlineHours(m)
  )
}

/** When the video went public: YouTube's time, or a ChannelDeck post's publish time if later. */
export function publicSince(youtubePublishedAt: string, postPublishAtUtc: string | null): string {
  if (!postPublishAtUtc) return youtubePublishedAt
  return Date.parse(postPublishAtUtc) > Date.parse(youtubePublishedAt)
    ? new Date(Date.parse(postPublishAtUtc)).toISOString()
    : new Date(Date.parse(youtubePublishedAt)).toISOString()
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

/** How a video's views at a milestone compare with earlier uploads' views at that milestone. */
export function earlyVerdict(
  publishedAtUtc: string,
  milestoneHours: number,
  views: number,
  peerViews: readonly number[]
): EarlyViews {
  if (peerViews.length < EARLY_PEERS_MIN) {
    return {
      publishedAtUtc,
      milestoneHours,
      views,
      typicalViews: null,
      peers: peerViews.length,
      ratio: null,
      verdict: 'learning'
    }
  }
  const typical = median(peerViews)
  const ratio = views / Math.max(1, typical)
  const verdict: EarlyVerdict =
    ratio >= TAKING_OFF_RATIO ? 'taking_off' : ratio < SLOW_RATIO ? 'slow' : 'typical'
  return {
    publishedAtUtc,
    milestoneHours,
    views,
    typicalViews: typical,
    peers: peerViews.length,
    ratio,
    verdict
  }
}
