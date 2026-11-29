import { z } from 'zod'

/**
 * Video insights: one channel's videos ranked by views per day since publishing, the best
 * and worst groups compared trait by trait, and a ready-made prompt for Claude. Worked out on
 * this Mac from YouTube data; nothing is sent anywhere.
 */

export const INSIGHT_FORMATS = ['shorts', 'videos'] as const
export type InsightFormat = (typeof INSIGHT_FORMATS)[number]

/** How far back to look: published in the last 90 or 365 days, or every upload. */
export const INSIGHT_WINDOWS = ['90', '365', 'all'] as const
export type InsightWindow = (typeof INSIGHT_WINDOWS)[number]

export const insightsInputSchema = z
  .object({
    accountId: z.number().int().positive(),
    format: z.enum(INSIGHT_FORMATS),
    window: z.enum(INSIGHT_WINDOWS),
    /** Skip the one-hour cache. */
    refresh: z.boolean().default(false)
  })
  .strict()
export type InsightsInput = z.input<typeof insightsInputSchema>

export const INSIGHT_SOURCES = ['autopost', 'channeldeck', 'outside'] as const
export type InsightSource = (typeof INSIGHT_SOURCES)[number]

export const insightVideoSchema = z.object({
  videoId: z.string(),
  title: z.string(),
  publishedAt: z.iso.datetime(),
  durationSec: z.number(),
  views: z.number(),
  viewsPerDay: z.number(),
  /** 0–100, or null when YouTube Analytics has no number for it. */
  averageViewPercentage: z.number().nullable(),
  likes: z.number(),
  comments: z.number(),
  shares: z.number().nullable(),
  subscribersGained: z.number().nullable(),
  tagCount: z.number().int(),
  thumbnailUrl: z.string().nullable(),
  /** The ChannelDeck post that uploaded it, if any. */
  postId: z.string().nullable(),
  source: z.enum(INSIGHT_SOURCES),
  /** Twitch game, when the video came from a banked clip. */
  game: z.string().nullable(),
  /** Vertical layout kind, when ChannelDeck rendered it. */
  layout: z.string().nullable(),
  captions: z.boolean().nullable(),
  inSeries: z.boolean().nullable()
})
export type InsightVideo = z.infer<typeof insightVideoSchema>

export const INSIGHT_KINDS = ['common_best', 'common_worst', 'difference'] as const

export const insightFindingSchema = z.object({
  kind: z.enum(INSIGHT_KINDS),
  /** The finding, as a sentence. */
  text: z.string(),
  /** The numbers behind it (e.g. "Worst videos: 2 of 10"). */
  detail: z.string(),
  /** strong = unlikely to be chance; possible = worth watching; common = describes a group. */
  strength: z.enum(['strong', 'possible', 'common']),
  /** Videos with the trait, best group first. */
  videoIds: z.array(z.string())
})
export type InsightFinding = z.infer<typeof insightFindingSchema>

export const insightsReportSchema = z.object({
  accountId: z.number().int(),
  format: z.enum(INSIGHT_FORMATS),
  window: z.enum(INSIGHT_WINDOWS),
  /** Uploads looked at (newest first, up to the cap). */
  scannedVideos: z.number().int(),
  /** Videos that fit the format and window and are old enough to judge. */
  comparedVideos: z.number().int(),
  /** Size of the best and the worst group (0 when there aren't enough videos). */
  groupSize: z.number().int(),
  /** Set when there aren't enough videos to compare. */
  notEnough: z.string().nullable(),
  best: z.array(insightVideoSchema),
  worst: z.array(insightVideoSchema),
  commonBest: z.array(insightFindingSchema),
  commonWorst: z.array(insightFindingSchema),
  differences: z.array(insightFindingSchema),
  /** Markdown for "Copy for Claude" (empty when there aren't enough videos). */
  prompt: z.string(),
  fetchedAt: z.iso.datetime()
})
export type InsightsReport = z.infer<typeof insightsReportSchema>
