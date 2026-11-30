import { z } from 'zod'

/**
 * Early views: how a new upload is doing in its first days, against the channel's own uploads
 * of the same kind (Shorts or videos) at the same point.
 */

/** Hours after going public when a video's views are saved: 1 h, 3 h, 6 h, 12 h, 1–2 days, 7 days. */
export const EARLY_MILESTONES = [1, 3, 6, 12, 24, 48, 168] as const

/** Earlier uploads compared against, newest first. */
export const EARLY_PEERS_MAX = 30
/** Fewer earlier uploads than this at a milestone: no verdict yet, just the count. */
export const EARLY_PEERS_MIN = 5

export const EARLY_VERDICTS = ['taking_off', 'typical', 'slow', 'learning'] as const
export type EarlyVerdict = (typeof EARLY_VERDICTS)[number]

export const earlyViewsSchema = z.object({
  /** When the video went public. */
  publishedAtUtc: z.string(),
  /** The latest milestone saved, in hours after going public. */
  milestoneHours: z.number().int(),
  views: z.number().int(),
  /** Median views of earlier uploads at the same milestone, or null while learning. */
  typicalViews: z.number().nullable(),
  /** How many earlier uploads the typical number comes from. */
  peers: z.number().int(),
  /** views ÷ typical (1 = typical), or null while learning. */
  ratio: z.number().nullable(),
  verdict: z.enum(EARLY_VERDICTS)
})
export type EarlyViews = z.infer<typeof earlyViewsSchema>

/** "1h", "24h", "2 days", "7 days". */
export function milestoneLabel(hours: number): string {
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)} days`
}
