import { DateTime } from 'luxon'
import {
  HEATMAP_BLOCK_HOURS,
  type InsightFormat,
  type InsightVideo
} from '@shared/schemas/insights'
import {
  MODEL_FEATURE_SCHEMA_VERSION,
  type ModelExport,
  type ModelRow,
  type TitleShape
} from '@shared/schemas/modelExport'
import { ageDays } from './insights'

/**
 * Model training export, pure: turns ranked insight videos into feature rows. No IO and no
 * hashing library here; the service passes `hashKey` so tests stay deterministic.
 *
 * Titles are handled apart from everything else: the raw title and its shape go into
 * `titleData` only when the channel opted in, so a public model can never be trained on them
 * by accident (see `shared/schemas/modelExport.ts`).
 */

// Same shapes the Insights traits test for (domain/insights.ts); kept here so the export format
// does not change when those traits do.
const EMOJI = /\p{Extended_Pictographic}/u

export function titleShape(title: string): TitleShape {
  return {
    length: [...title].length,
    hasNumber: /\d/.test(title),
    hasEmoji: EMOJI.test(title),
    isQuestion: title.includes('?'),
    hasCapsWord: /\b[A-Z]{3,}\b/.test(title),
    hasHashtag: /(^|\s)#\w/.test(title)
  }
}

export interface ModelExportPart {
  format: InsightFormat
  /** Output of `rankVideos` for that format (old enough to judge, scored). */
  ranked: readonly InsightVideo[]
}

export interface BuildExportArgs {
  parts: readonly ModelExportPart[]
  now: Date
  /** IANA zone the weekday and hour are worked out in. */
  zone: string
  /** YouTube channel id; only ever passed to `hashKey`, never written out. */
  channelId: string
  includeTitles: boolean
  /** Short stable hash (16 lowercase hex chars) of a string, salted per install. */
  hashKey: (value: string) => string
}

export function buildModelRow(
  v: InsightVideo,
  format: InsightFormat,
  args: Pick<BuildExportArgs, 'now' | 'zone' | 'includeTitles' | 'hashKey'>
): ModelRow {
  const local = DateTime.fromISO(v.publishedAt, { zone: 'utc' }).setZone(args.zone)
  if (!local.isValid)
    throw new Error(`Cannot work out local time for ${v.publishedAt} in ${args.zone}`)
  return {
    rowKey: args.hashKey(`video:${v.videoId}`),
    features: {
      format,
      weekday: local.weekday,
      hour: local.hour,
      block: Math.floor(local.hour / HEATMAP_BLOCK_HOURS),
      durationSec: v.durationSec,
      tagCount: v.tagCount,
      game: v.game,
      layout: v.layout,
      captions: v.captions,
      inSeries: v.inSeries,
      source: v.source,
      clipViews: v.clipViews,
      clipAgeDays: v.clipAgeDays
    },
    targets: {
      score: v.score,
      viewsPerDay: v.viewsPerDay,
      views: v.views,
      likes: v.likes,
      comments: v.comments,
      averageViewPercentage: v.averageViewPercentage,
      ageDays: Math.max(0, ageDays(v.publishedAt, args.now))
    },
    ...(args.includeTitles ? { titleData: { title: v.title, shape: titleShape(v.title) } } : {})
  }
}

/** The whole export file. A video that appears twice (same id) is written once. */
export function buildModelExport(args: BuildExportArgs): ModelExport {
  const seen = new Set<string>()
  const rows: ModelRow[] = []
  for (const part of args.parts) {
    for (const v of part.ranked) {
      if (seen.has(v.videoId)) continue
      seen.add(v.videoId)
      rows.push(buildModelRow(v, part.format, args))
    }
  }
  return {
    schemaVersion: MODEL_FEATURE_SCHEMA_VERSION,
    exportedAt: args.now.toISOString(),
    channel: {
      channelKey: args.hashKey(`channel:${args.channelId}`),
      zone: args.zone,
      titlesIncluded: args.includeTitles
    },
    rows
  }
}
