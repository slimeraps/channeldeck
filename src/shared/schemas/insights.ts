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

/** Traffic sources, grouped the way YouTube Studio shows them. */
export const TRAFFIC_GROUPS = [
  'shorts_feed',
  'browse',
  'suggested',
  'search',
  'channel',
  'external',
  'other'
] as const
export type TrafficGroup = (typeof TRAFFIC_GROUPS)[number]

export const TRAFFIC_LABELS: Record<TrafficGroup, string> = {
  shorts_feed: 'the Shorts feed',
  browse: 'Home, subscriptions and notifications',
  suggested: 'suggested videos',
  search: 'YouTube search',
  channel: 'your channel page',
  external: 'outside YouTube',
  other: 'other places'
}

/** A video with fewer views than this was barely shown by YouTube (see `barelyShown`). */
export const BARELY_SHOWN_VIEWS = 50

export const insightRetentionSchema = z.object({
  /** Seconds the hook is measured at (3 for Shorts, 30 for videos). */
  hookSec: z.number(),
  /** % of viewers still watching at the hook point (loops can push it over 100). */
  atHook: z.number(),
  atHalf: z.number(),
  atEnd: z.number(),
  /** Where the curve drops the most, in seconds from the start. */
  biggestDropSec: z.number()
})
export type InsightRetention = z.infer<typeof insightRetentionSchema>

export const insightVideoSchema = z.object({
  videoId: z.string(),
  title: z.string(),
  publishedAt: z.iso.datetime(),
  durationSec: z.number(),
  views: z.number(),
  viewsPerDay: z.number(),
  /**
   * Views compared with a typical video of the same age on this channel (1 = typical, 3 = three
   * times as many). What videos are ranked by, so older videos aren't punished for being old.
   */
  score: z.number(),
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
  inSeries: z.boolean().nullable(),
  /** Views past the first frame (for Shorts, plays that weren't swiped away straight off). */
  engagedViews: z.number().nullable(),
  /** Best and worst groups only: how many viewers are still watching (retention curve). */
  retention: insightRetentionSchema.nullable(),
  /** Best and worst groups only: % of views from each kind of traffic source. */
  traffic: z.record(z.enum(TRAFFIC_GROUPS), z.number()).nullable(),
  /** For a video made from a Twitch clip: the clip's Twitch views, age when posted, clipper. */
  clipViews: z.number().nullable(),
  clipAgeDays: z.number().nullable(),
  clipper: z.string().nullable()
})
export type InsightVideo = z.infer<typeof insightVideoSchema>

export const INSIGHT_KINDS = ['common_best', 'common_worst', 'difference', 'barely_shown'] as const

export const insightFindingSchema = z.object({
  kind: z.enum(INSIGHT_KINDS),
  /**
   * choice = something you decide (time, length, title, game, layout, clip);
   * result = how viewers and YouTube responded (retention, traffic, likes).
   */
  about: z.enum(['choice', 'result']),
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

export const insightBreakdownSchema = z.object({
  key: z.string(),
  /** e.g. "By posting day". */
  title: z.string(),
  rows: z.array(
    z.object({
      label: z.string(),
      count: z.number().int(),
      medianViewsPerDay: z.number(),
      /** Median score (views vs. a typical video of the same age; 1 = typical). */
      relative: z.number()
    })
  )
})
export type InsightBreakdown = z.infer<typeof insightBreakdownSchema>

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
  /** The report in a few plain sentences, most useful first. */
  summary: z.array(z.string()),
  /** Traits most of the best AND most of the worst share ("autoposts"): habits, not causes. */
  habits: z.array(z.string()),
  /**
   * Videos with fewer than BARELY_SHOWN_VIEWS views compared with every other video on the
   * things you decide (time, length, title, game, …): why some barely got shown. Null when
   * either side has too few videos to compare.
   */
  barelyShown: z
    .object({
      count: z.number().int(),
      findings: z.array(insightFindingSchema)
    })
    .nullable(),
  best: z.array(insightVideoSchema),
  worst: z.array(insightVideoSchema),
  commonBest: z.array(insightFindingSchema),
  commonWorst: z.array(insightFindingSchema),
  differences: z.array(insightFindingSchema),
  /** Median views per day by posting day, time, length, … over every compared video. */
  breakdowns: z.array(insightBreakdownSchema),
  /** Median views per day of every compared video. */
  medianViewsPerDay: z.number(),
  /** Things that couldn't be read (shown small under the report). */
  notes: z.array(z.string()),
  /** Markdown for "Copy for Claude" (empty when there aren't enough videos). */
  prompt: z.string(),
  fetchedAt: z.iso.datetime()
})
export type InsightsReport = z.infer<typeof insightsReportSchema>
