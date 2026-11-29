import type { OAuth2Client } from 'google-auth-library'
import { isEditSpec } from '@shared/schemas/edit'
import type { InsightsInput, InsightsReport } from '@shared/schemas/insights'
import { type Clock, systemClock } from '../db/repos/common'
import type { Repos } from '../db/repos'
import { analyticsDates, num, tableRows } from '../domain/analytics'
import { analyzeVideos, type InsightCandidate } from '../domain/insights'
import { UserFacingError } from '../errors'
import { type AnalyticsApi, createAnalyticsApi } from '../google/analytics'
import type { VideoDetails, YouTubeApi } from '../google/youtube'
import { explainAnalyticsError } from './analytics'

/**
 * Video insights for one channel. Reads the newest uploads (up to MAX_UPLOADS) from the
 * uploads playlist and videos.list (about 1 Data API unit per 50 videos), adds lifetime
 * % viewed, shares and subscribers from YouTube Analytics (its own quota, one call per 200
 * videos), and what ChannelDeck knows about its own posts (autopost, game, layout,
 * captions). The comparison itself is pure (domain/insights). Cached for an hour.
 */

export const INSIGHTS_TTL_MS = 60 * 60 * 1000
export const MAX_UPLOADS = 500
/** Without a post saying otherwise, a video this short counts as a Short. */
export const SHORTS_MAX_SECONDS = 180
const ANALYTICS_BATCH = 200

export interface InsightsDeps {
  repos: Repos
  withAuth: <T>(accountId: number, fn: (auth: OAuth2Client) => Promise<T>) => Promise<T>
  withApi: <T>(accountId: number, fn: (api: YouTubeApi) => Promise<T>) => Promise<T>
  logger: { warn(...a: unknown[]): void }
  clock?: Clock
  /** IANA zone for posting day and time (default: this Mac's). */
  zone?: () => string
  /** Test hook. */
  createApi?: (auth: OAuth2Client) => AnalyticsApi
}

export type InsightsService = ReturnType<typeof createInsightsService>

interface ViewerStats {
  averageViewPercentage: number | null
  shares: number | null
  subscribersGained: number | null
}

export function createInsightsService(deps: InsightsDeps) {
  const { repos } = deps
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

  async function viewerStats(
    accountId: number,
    videos: readonly VideoDetails[]
  ): Promise<Map<string, ViewerStats>> {
    const stats = new Map<string, ViewerStats>()
    if (videos.length === 0) return stats
    const { endDate } = analyticsDates(clock(), 1)
    await deps
      .withAuth(accountId, async (auth) => {
        const api = createApi(auth)
        for (let i = 0; i < videos.length; i += ANALYTICS_BATCH) {
          const batch = videos.slice(i, i + ANALYTICS_BATCH)
          // Lifetime numbers: from the oldest video's publish day (Pacific) to today.
          const oldest = Math.min(...batch.map((v) => Date.parse(v.publishedAt)))
          const { startDate } = analyticsDates(new Date(oldest), 1)
          const table = await api.query({
            startDate,
            endDate,
            dimensions: ['video'],
            filters: `video==${batch.map((v) => v.id).join(',')}`,
            metrics: ['views', 'averageViewPercentage', 'shares', 'subscribersGained'],
            sort: '-views',
            maxResults: ANALYTICS_BATCH
          })
          for (const row of tableRows(table)) {
            if (typeof row['video'] !== 'string') continue
            stats.set(row['video'], {
              averageViewPercentage: num(row, 'averageViewPercentage'),
              shares: num(row, 'shares'),
              subscribersGained: num(row, 'subscribersGained')
            })
          }
        }
      })
      .catch(explainAnalyticsError)
    return stats
  }

  /** What ChannelDeck knows about the videos it uploaded, by YouTube video id. */
  function ownPosts(accountId: number) {
    const map = new Map<
      string,
      Pick<InsightCandidate, 'postId' | 'source' | 'game' | 'layout' | 'captions' | 'inSeries'> & {
        isShort: boolean
      }
    >()
    for (const post of repos.posts.list({ accountId })) {
      if (!post.youtubeVideoId || post.status === 'canceled') continue
      const render = post.renderJson
      const edit = isEditSpec(render) ? render : null
      map.set(post.youtubeVideoId, {
        postId: post.id,
        source: post.ruleId !== null ? 'autopost' : 'channeldeck',
        game: post.clipId ? (repos.clips.get(post.clipId)?.gameName ?? null) : null,
        layout: edit
          ? (edit.segments[0]?.layout?.kind ?? null)
          : render && 'kind' in render
            ? render.kind
            : null,
        captions: Boolean(edit?.captions?.enabled),
        inSeries: post.seriesId !== null,
        isShort: post.isShort
      })
    }
    return map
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
      const stats = await viewerStats(account.id, usable)
      const posts = ownPosts(account.id)

      const candidates: InsightCandidate[] = usable.map((v) => {
        const post = posts.get(v.id)
        const s = stats.get(v.id)
        return {
          videoId: v.id,
          title: v.title,
          publishedAt: new Date(v.publishedAt).toISOString(),
          durationSec: v.durationSec,
          views: v.views,
          averageViewPercentage: s?.averageViewPercentage ?? null,
          likes: v.likes,
          comments: v.comments,
          shares: s?.shares ?? null,
          subscribersGained: s?.subscribersGained ?? null,
          tagCount: v.tagCount,
          thumbnailUrl: v.thumbnailUrl,
          postId: post?.postId ?? null,
          source: post?.source ?? 'outside',
          game: post?.game ?? null,
          layout: post?.layout ?? null,
          captions: post?.captions ?? null,
          inSeries: post?.inSeries ?? null,
          isShort: post ? post.isShort : v.durationSec > 0 && v.durationSec <= SHORTS_MAX_SECONDS
        }
      })

      const report: InsightsReport = {
        accountId: account.id,
        ...analyzeVideos({
          videos: candidates,
          format,
          window,
          now,
          zone: zone(),
          channelTitle: account.channelTitle,
          scannedVideos: all.length
        }),
        fetchedAt: now.toISOString()
      }
      cache.set(key, { at: now.getTime(), report })
      return report
    }
  }
}
