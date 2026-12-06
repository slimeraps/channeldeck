import { z } from 'zod'

/**
 * Model training export: one channel's videos as plain feature rows, written to a file the
 * creator reviews and sends to the person who trains the model. Nothing is uploaded by the app.
 *
 * Privacy split (see the model advisor plan):
 * - `features` and `targets` are non-identifying (timing, format, length, game, layout, …) and
 *   may feed a model that is published.
 * - `titleData` exists only when the channel opted in to titles. Anything learned from it must
 *   stay private (the creator's Mac or private storage), never in a public model.
 * - Never put tokens, secrets, channel names, channel ids, video ids, clipper names or URLs here.
 */

/** Bump when a field is added, removed or changes meaning; the loader refuses a mismatch. */
export const MODEL_FEATURE_SCHEMA_VERSION = 1

export const MODEL_FORMATS = ['shorts', 'videos'] as const
export type ModelFormat = (typeof MODEL_FORMATS)[number]

export const MODEL_SOURCES = ['autopost', 'channeldeck', 'outside'] as const

/** Shape of a title, worked out from the text; present only with `titleData`. */
export const titleShapeSchema = z
  .object({
    length: z.number().int().nonnegative(),
    hasNumber: z.boolean(),
    hasEmoji: z.boolean(),
    isQuestion: z.boolean(),
    hasCapsWord: z.boolean(),
    hasHashtag: z.boolean()
  })
  .strict()
export type TitleShape = z.infer<typeof titleShapeSchema>

export const modelFeaturesSchema = z
  .object({
    format: z.enum(MODEL_FORMATS),
    /** ISO weekday in the channel's zone: 1 = Monday … 7 = Sunday. */
    weekday: z.number().int().min(1).max(7),
    /** Hour of day in the channel's zone, 0–23. */
    hour: z.number().int().min(0).max(23),
    /** 3-hour block of the day (0–7), the same grid as the Insights heatmap. */
    block: z.number().int().min(0).max(7),
    durationSec: z.number().nonnegative(),
    tagCount: z.number().int().nonnegative(),
    /** Twitch category name (public), when the video came from a banked clip. */
    game: z.string().nullable(),
    layout: z.string().nullable(),
    captions: z.boolean().nullable(),
    inSeries: z.boolean().nullable(),
    source: z.enum(MODEL_SOURCES),
    clipViews: z.number().nonnegative().nullable(),
    clipAgeDays: z.number().nonnegative().nullable()
  })
  .strict()
export type ModelFeatures = z.infer<typeof modelFeaturesSchema>

/** What happened to the video: what the model learns to predict. */
export const modelTargetsSchema = z
  .object({
    /** Views compared with a typical video of this channel and format at the same age (1 = typical). */
    score: z.number().nonnegative(),
    viewsPerDay: z.number().nonnegative(),
    views: z.number().int().nonnegative(),
    likes: z.number().int().nonnegative(),
    comments: z.number().int().nonnegative(),
    /** 0–100, or null when YouTube Analytics has no number. */
    averageViewPercentage: z.number().nullable(),
    /** Days between publishing and the export. */
    ageDays: z.number().nonnegative()
  })
  .strict()
export type ModelTargets = z.infer<typeof modelTargetsSchema>

export const modelRowSchema = z
  .object({
    /** Salted hash of the video id: lets two exports be merged without exposing the id. */
    rowKey: z.string().regex(/^[0-9a-f]{16}$/),
    features: modelFeaturesSchema,
    targets: modelTargetsSchema,
    /** Only when the channel opted in to titles. */
    titleData: z.object({ title: z.string(), shape: titleShapeSchema }).strict().optional()
  })
  .strict()
export type ModelRow = z.infer<typeof modelRowSchema>

export const modelExportSchema = z
  .object({
    schemaVersion: z.literal(MODEL_FEATURE_SCHEMA_VERSION),
    exportedAt: z.iso.datetime(),
    channel: z
      .object({
        /** Salted hash of the YouTube channel id; never the id or the name. */
        channelKey: z.string().regex(/^[0-9a-f]{16}$/),
        /** IANA zone the weekday and hour were worked out in. */
        zone: z.string().min(1),
        titlesIncluded: z.boolean()
      })
      .strict(),
    rows: z.array(modelRowSchema)
  })
  .strict()
  .refine((e) => e.rows.every((r) => (r.titleData !== undefined) === e.channel.titlesIncluded), {
    message:
      'titleData must be present on every row when titles are included, and on none otherwise'
  })
export type ModelExport = z.infer<typeof modelExportSchema>
