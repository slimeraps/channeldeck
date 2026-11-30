import type { OAuth2Client } from 'google-auth-library'
import { isEditSpec } from '@shared/schemas/edit'
import type {
  InsightRetention,
  InsightsInput,
  InsightsReport,
  TrafficGroup
} from '@shared/schemas/insights'
import { type Clock, systemClock } from '../db/repos/common'
import type { Repos } from '../db/repos'
import { analyticsDates, num, tableRows } from '../domain/analytics'
import {
  analyzeVideos,
  groupIds,
  hookSeconds,
  type InsightCandidate,
  enumKey,
  retentionSummary,
  trafficShares
} from '../domain/insights'
import { UserFacingError } from '../errors'
import { type AnalyticsApi, type AnalyticsQuery, createAnalyticsApi } from '../google/analytics'
import { isApiNotEnabled } from '../google/errors'
import type { VideoDetails, YouTubeApi } from '../google/youtube'
import { explainAnalyticsError } from './analytics'

/**
 * Video insights for one channel.
 *
 * 1. The newest uploads (up to MAX_UPLOADS) from the uploads playlist and videos.list: about
 *    1 Data API unit per 25 videos.
 * 2. YouTube Analytics (its own quota): lifetime % viewed, engaged views, shares, subscribers
 *    and whether YouTube counts each video as a Short (one call per 200 videos).
 * 3. For the best and worst groups only: each video's retention curve (one call per video;
 *    the API takes a single video there) and its traffic sources (one call per batch).
 * 4. What ChannelDeck knows about its own posts (autopost, game, layout, captions, clip).
 *
 * The comparison itself is pure (domain/insights). Step 3 is best-effort: if YouTube refuses
 * it, the report still comes back, with a note. Cached for an hour.
 */

export const INSIGHTS_TTL_MS = 60 * 60 * 1000
export const MAX_UPLOADS = 500
/** Without YouTube or a post saying otherwise, a video this short counts as a Short. */
export const SHORTS_MAX_SECONDS = 180
const ANALYTICS_BATCH = 200
/** YouTube refuses a traffic source report when videos × days goes over this. */
const TRAFFIC_VIDEO_DAYS = 50_000
const RETENTION_PARALLEL = 5
const DAY_MS = 86_400_000

export interface InsightsDeps {
  repos: Repos
  withAuth: <T>(accountId: number, fn: (auth: OAuth2Client) => Promise<T>) => Promise<T>
  withApi: <T>(accountId: number, fn: (api: YouTubeApi) => Promise<T>) => Promise<T>
  logger: { warn(...a: unknown[]): void; info(...a: unknown[]): void }
  clock?: Clock
  /** IANA zone for posting day and time (default: this Mac's). */
  zone?: () => string
  /** Test hook. */
  createApi?: (auth: OAuth2Client) => AnalyticsApi
}

export type InsightsService = ReturnType<typeof createInsightsService>

interface ViewerStats {
  averageViewPercentage: number | null
  engagedViews: number | null
  shares: number | null
  subscribersGained: number | null
  /** YouTube's creatorContentType as an enumKey (SHORTS, VIDEOONDEMAND, …), if it said. */
  contentType: string | null
}

type OwnPost = Pick<
  InsightCandidate,
  'postId' | 'source' | 'game' | 'layout' | 'captions' | 'inSeries' | 'clipViews' | 'clipper'
> & { isShort: boolean; clipCreatedAt: string | null }

/** Splits videos (newest first) so each batch's videos × days stays under YouTube's cap. */
export function trafficBatches(
  videos: readonly { id: string; publishedAt: string }[],
  now: Date
): string[][] {
  const sorted = [...videos].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
  const batches: string[][] = []
  let batch: string[] = []
  for (const v of sorted) {
    // Sorted newest first, so this video is the oldest so far: it sets the batch's range.
    const days = Math.ceil((now.getTime() - Date.parse(v.publishedAt)) / DAY_MS) + 1
    if (batch.length > 0 && (batch.length + 1) * days > TRAFFIC_VIDEO_DAYS) {
      batches.push(batch)
      batch = []
    }
    batch.push(v.id)
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

export function createInsightsService(deps: InsightsDeps) {
  const { repos, logger } = deps
  const clock = deps.clock ?? systemClock
  const zone = deps.zone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const createApi = deps.createApi ?? createAnalyticsApi
  const cache = new Map<string, { at: number; report: InsightsReport }>()

  async function uploads(accountId: number, channelId: string): Promise<VideoDetails[]> {
    return deps.withApi(accountId, async (api) => {
      const channel = (await api.channelsMine()).find((c) => c.channelId === channelId)
      if (!channel?.uploadsPlaylistId) {
        throw new UserFacingError(
          'YouTube didn’t return this channel’s uploads. Sign in to the channel again on the Channels page, then try again.'
        )
      }
      const ids = await api.playlistVideoIds(channel.uploadsPlaylistId, MAX_UPLOADS)
      const details: VideoDetails[] = []
      for (let i = 0; i < ids.length; i += 50) {
        details.push(...(await api.videoDetails(ids.slice(i, i + 50))))
      }
      return details
    })
  }

  /** The Pacific day a video went up: the start of its lifetime range. */
  function startOf(publishedAt: string): string {
    return analyticsDates(new Date(publishedAt), 1).startDate
  }

  /**
   * Lifetime stats per video. Asks for the Short/video split and engaged views first; if
   * YouTube refuses that combination, falls back to the plain report.
   */
  async function viewerStats(
    api: AnalyticsApi,
    videos: readonly VideoDetails[],
    endDate: string,
    notes: Set<string>,
    /** Raw creatorContentType values YouTube sent, with row counts (for the log). */
    labels: Map<string, number>
  ): Promise<Map<string, ViewerStats>> {
    const stats = new Map<string, ViewerStats>()
    const base = ['views', 'averageViewPercentage', 'shares', 'subscribersGained']
    const attempts: Pick<AnalyticsQuery, 'dimensions' | 'metrics'>[] = [
      { dimensions: ['video', 'creatorContentType'], metrics: [...base, 'engagedViews'] },
      { dimensions: ['video'], metrics: [...base, 'engagedViews'] },
      { dimensions: ['video'], metrics: base }
    ]
    for (let i = 0; i < videos.length; i += ANALYTICS_BATCH) {
      const batch = videos.slice(i, i + ANALYTICS_BATCH)
      const oldest = batch.reduce((a, v) => (v.publishedAt < a ? v.publishedAt : a), endDate)
      const range = {
        startDate: startOf(oldest),
        endDate,
        filters: `video==${batch.map((v) => v.id).join(',')}`,
        sort: '-views',
        maxResults: ANALYTICS_BATCH
      }
      let rows: ReturnType<typeof tableRows> | null = null
      for (const [n, attempt] of attempts.entries()) {
        try {
          rows = tableRows(await api.query({ ...range, ...attempt }))
          if (n > 0) {
            notes.add(
              'YouTube didn’t say which videos are Shorts, so a video ChannelDeck didn’t post counts as a Short when it’s 3 minutes or less.'
            )
          }
          break
        } catch (error) {
          if (isApiNotEnabled(error) || n === attempts.length - 1) throw error
          logger.warn(`[insights] analytics attempt ${n + 1} refused, trying a simpler one`, error)
        }
      }
      // A video can come back in more than one row (one per content type): add them up.
      const views = new Map<string, Map<string, number>>()
      for (const row of rows ?? []) {
        const id = row['video']
        if (typeof id !== 'string') continue
        const raw = row['creatorContentType']
        const type = typeof raw === 'string' ? enumKey(raw) : ''
        if ('creatorContentType' in row) {
          const label = String(raw)
          labels.set(label, (labels.get(label) ?? 0) + 1)
        }
        const v = num(row, 'views')
        const prev = stats.get(id)
        const prevViews = [...(views.get(id)?.values() ?? [])].reduce((a, b) => a + b, 0)
        const pct = num(row, 'averageViewPercentage')
        stats.set(id, {
          averageViewPercentage:
            prevViews + v > 0
              ? ((prev?.averageViewPercentage ?? 0) * prevViews + pct * v) / (prevViews + v)
              : pct,
          engagedViews:
            'engagedViews' in row
              ? (prev?.engagedViews ?? 0) + num(row, 'engagedViews')
              : (prev?.engagedViews ?? null),
          shares: (prev?.shares ?? 0) + num(row, 'shares'),
          subscribersGained: (prev?.subscribersGained ?? 0) + num(row, 'subscribersGained'),
          contentType: null
        })
        const byType = views.get(id) ?? new Map<string, number>()
        byType.set(type, (byType.get(type) ?? 0) + v)
        views.set(id, byType)
      }
      for (const [id, byType] of views) {
        const top = [...byType.entries()]
          .filter(([t]) => t !== '' && t !== enumKey('UNSPECIFIED'))
          .sort((a, b) => b[1] - a[1])[0]
        const s = stats.get(id)
        if (s && top) s.contentType = top[0]
      }
    }
    return stats
  }

  async function retentionFor(
    api: AnalyticsApi,
    videos: readonly InsightCandidate[],
    hookSec: number,
    endDate: string
  ): Promise<{ curves: Map<string, InsightRetention>; failed: number }> {
    const curves = new Map<string, InsightRetention>()
    let failed = 0
    const queue = [...videos]
    async function worker() {
      for (let v = queue.shift(); v; v = queue.shift()) {
        try {
          const table = await api.query({
            startDate: startOf(v.publishedAt),
            endDate,
            dimensions: ['elapsedVideoTimeRatio'],
            filters: `video==${v.videoId}`,
            metrics: ['audienceWatchRatio']
          })
          const summary = retentionSummary(
            tableRows(table).map((r) => ({
              ratio: num(r, 'elapsedVideoTimeRatio'),
              watch: num(r, 'audienceWatchRatio')
            })),
            v.durationSec,
            hookSec
          )
          if (summary) curves.set(v.videoId, summary)
        } catch (error) {
          failed += 1
          logger.warn(`[insights] retention for ${v.videoId} failed`, error)
        }
      }
    }
    await Promise.all(Array.from({ length: RETENTION_PARALLEL }, worker))
    return { curves, failed }
  }

  async function trafficFor(
    api: AnalyticsApi,
    videos: readonly InsightCandidate[],
    endDate: string,
    now: Date
  ): Promise<{ traffic: Map<string, Record<TrafficGroup, number>>; failed: boolean }> {
    const traffic = new Map<string, Record<TrafficGroup, number>>()
    const byId = new Map(videos.map((v) => [v.videoId, v]))
    try {
      for (const ids of trafficBatches(
        videos.map((v) => ({ id: v.videoId, publishedAt: v.publishedAt })),
        now
      )) {
        const oldest = ids
          .map((id) => byId.get(id)?.publishedAt ?? endDate)
          .reduce((a, b) => (b < a ? b : a))
        const table = await api.query({
          startDate: startOf(oldest),
          endDate,
          dimensions: ['video', 'insightTrafficSourceType'],
          filters: `video==${ids.join(',')}`,
          metrics: ['views']
        })
        const rows = new Map<string, { source: string; views: number }[]>()
        for (const row of tableRows(table)) {
          const id = row['video']
          const source = row['insightTrafficSourceType']
          if (typeof id !== 'string' || typeof source !== 'string') continue
          rows.set(id, [...(rows.get(id) ?? []), { source, views: num(row, 'views') }])
        }
        for (const [id, list] of rows) {
          const shares = trafficShares(list)
          if (shares) traffic.set(id, shares)
        }
      }
      return { traffic, failed: false }
    } catch (error) {
      logger.warn('[insights] traffic sources failed', error)
      return { traffic, failed: true }
    }
  }

  /** What ChannelDeck knows about the videos it uploaded, by YouTube video id. */
  function ownPosts(accountId: number): Map<string, OwnPost> {
    const map = new Map<string, OwnPost>()
    for (const post of repos.posts.list({ accountId })) {
      if (!post.youtubeVideoId || post.status === 'canceled') continue
      const render = post.renderJson
      const edit = isEditSpec(render) ? render : null
      const clip = post.clipId ? repos.clips.get(post.clipId) : undefined
      map.set(post.youtubeVideoId, {
        postId: post.id,
        source: post.ruleId !== null ? 'autopost' : 'channeldeck',
        game: clip?.gameName ?? null,
        layout: edit
          ? (edit.segments[0]?.layout?.kind ?? null)
          : render && 'kind' in render
            ? render.kind
            : null,
        captions: Boolean(edit?.captions?.enabled),
        inSeries: post.seriesId !== null,
        clipViews: clip ? clip.viewCount : null,
        clipper: clip?.creatorName ?? null,
        clipCreatedAt: clip?.createdAtUtc ?? null,
        isShort: post.isShort
      })
    }
    return map
  }

  /**
   * Short or regular video. A Short can't be longer than 3 minutes, so anything longer is a
   * video whatever else says otherwise; then YouTube's own label; then our post; then length.
   */
  function formatOf(
    v: VideoDetails,
    s: ViewerStats | undefined,
    post: OwnPost | undefined
  ): { isShort: boolean; by: 'length' | 'youtube' | 'post' } {
    if (v.durationSec > SHORTS_MAX_SECONDS) return { isShort: false, by: 'length' }
    if (s?.contentType === enumKey('SHORTS')) return { isShort: true, by: 'youtube' }
    if (s?.contentType === enumKey('VIDEO_ON_DEMAND')) return { isShort: false, by: 'youtube' }
    if (post) return { isShort: post.isShort, by: 'post' }
    return { isShort: v.durationSec > 0, by: 'length' }
  }

  return {
    async report(input: InsightsInput): Promise<InsightsReport> {
      const format = input.format
      const window = input.window
      const key = `${input.accountId}:${format}:${window}`
      const now = clock()
      const cached = cache.get(key)
      if (!input.refresh && cached && now.getTime() - cached.at < INSIGHTS_TTL_MS) {
        return cached.report
      }
      const account = repos.accounts.get(input.accountId)
      if (!account || account.removedAt) throw new UserFacingError('That channel isn’t connected.')

      const all = await uploads(account.id, account.channelId)
      // Only finished public uploads; livestreams and premieres follow other rules.
      const usable = all.filter((v) => v.privacyStatus === 'public' && !v.wasLive)
      const posts = ownPosts(account.id)
      const notes = new Set<string>()
      const { endDate } = analyticsDates(now, 1)

      const report = await deps
        .withAuth(account.id, async (auth) => {
          const api = createApi(auth)
          const labels = new Map<string, number>()
          const stats = usable.length
            ? await viewerStats(api, usable, endDate, notes, labels)
            : new Map<string, ViewerStats>()
          const formats = new Map(
            usable.map((v) => [v.id, formatOf(v, stats.get(v.id), posts.get(v.id))])
          )
          // Which signal decided each video's format, so a misfiled video can be traced.
          const decided = [...formats.entries()]
          logger.info(
            `[insights] account ${account.id}: ${decided.filter(([, f]) => f.isShort).length} Shorts, ` +
              `${decided.filter(([, f]) => !f.isShort).length} videos; decided by YouTube ` +
              `${decided.filter(([, f]) => f.by === 'youtube').length}, post ` +
              `${decided.filter(([, f]) => f.by === 'post').length}, length ` +
              `${decided.filter(([, f]) => f.by === 'length').length}. YouTube labels: ` +
              ([...labels].map(([label, n]) => `${label} ×${n}`).join(', ') || 'none') +
              '. Shorts by length only: ' +
              (decided
                .filter(([, f]) => f.isShort && f.by === 'length')
                .map(([id]) => id)
                .join(', ') || 'none')
          )

          const candidates: InsightCandidate[] = usable
            .filter((v) => stats.get(v.id)?.contentType !== enumKey('LIVE_STREAM'))
            .map((v) => {
              const post = posts.get(v.id)
              const s = stats.get(v.id)
              const publishedAt = new Date(v.publishedAt).toISOString()
              return {
                videoId: v.id,
                title: v.title,
                publishedAt,
                durationSec: v.durationSec,
                views: v.views,
                averageViewPercentage: s?.averageViewPercentage ?? null,
                likes: v.likes,
                comments: v.comments,
                shares: s?.shares ?? null,
                subscribersGained: s?.subscribersGained ?? null,
                engagedViews: s?.engagedViews ?? null,
                tagCount: v.tagCount,
                thumbnailUrl: v.thumbnailUrl,
                postId: post?.postId ?? null,
                source: post?.source ?? 'outside',
                game: post?.game ?? null,
                layout: post?.layout ?? null,
                captions: post?.captions ?? null,
                inSeries: post?.inSeries ?? null,
                clipViews: post?.clipViews ?? null,
                clipper: post?.clipper ?? null,
                clipAgeDays: post?.clipCreatedAt
                  ? Math.max(0, (Date.parse(publishedAt) - Date.parse(post.clipCreatedAt)) / DAY_MS)
                  : null,
                retention: null,
                traffic: null,
                isShort: formats.get(v.id)?.isShort ?? false
              }
            })

          // Retention and traffic for the two groups only (retention is one call per video).
          const ids = new Set(groupIds(candidates, format, window, now))
          const group = candidates.filter((c) => ids.has(c.videoId))
          if (group.length > 0) {
            const [retention, traffic] = await Promise.all([
              retentionFor(api, group, hookSeconds(format), endDate),
              trafficFor(api, group, endDate, now)
            ])
            if (retention.failed > 0) {
              notes.add(
                `Couldn’t read retention for ${retention.failed} of ${group.length} videos; they’re left out of the retention findings.`
              )
            }
            if (traffic.failed) {
              notes.add('Couldn’t read traffic sources; the report leaves them out.')
            }
            for (const c of group) {
              c.retention = retention.curves.get(c.videoId) ?? null
              c.traffic = traffic.traffic.get(c.videoId) ?? null
            }
          }

          return {
            accountId: account.id,
            ...analyzeVideos({
              videos: candidates,
              format,
              window,
              now,
              zone: zone(),
              channelTitle: account.channelTitle,
              scannedVideos: all.length,
              notes: [...notes],
              // Autopost slots use the Mac's zone too, so they line up with the heatmap.
              rules: repos.autopostRules
                .list()
                .filter(
                  (r) =>
                    r.enabled &&
                    r.youtubeAccountId === account.id &&
                    (r.format === 'short') === (format === 'shorts')
                )
                .map((r) => ({ name: r.name, slots: r.slotsJson, weekdays: r.weekdaysJson }))
            }),
            fetchedAt: now.toISOString()
          } satisfies InsightsReport
        })
        .catch(explainAnalyticsError)

      cache.set(key, { at: now.getTime(), report })
      return report
    }
  }
}
