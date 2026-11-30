import type { Repos } from '../db/repos'
import {
  ageHours,
  dueMilestones,
  publicSince,
  SHORT_MAX_SEC,
  TRACK_HOURS
} from '../domain/earlyViews'
import { nextQuotaReset } from '../domain/quota'
import { classifyGoogleError } from '../google/errors'
import type { YouTubeApi } from '../google/youtube'
import type { JobType } from './runner'

/**
 * Early views: saves each new public upload's view count at 1 h, 3 h, 6 h, 12 h, 24 h, 48 h and
 * 7 days after it went public, for every connected channel (uploads made outside ChannelDeck
 * too). Every 30 minutes it reads the channel's newest 50 uploads (playlistItems.list, 1 unit)
 * and, only when a video is new or has a milestone due, their statistics (videos.list, 1 unit
 * per 50). About 50–60 units a day per channel.
 */

export const DISCOVERY_INTERVAL_MS = 30 * 60_000
/** Newest uploads looked at per channel. */
const NEWEST = 50

export interface EarlyViewsDeps {
  repos: Repos
  withApi: <T>(accountId: number, fn: (api: YouTubeApi) => Promise<T>) => Promise<T>
  emitChanged: () => void
  logger: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void }
  clock?: () => Date
}

interface Tracked {
  accountId: number
  publishedAtUtc: string
  isShort: boolean
}

export function createEarlyViewsJob(deps: EarlyViewsDeps): JobType<number> {
  const { repos, logger } = deps
  const clock = deps.clock ?? (() => new Date())
  const lastDiscovery = new Map<number, number>()
  const uploadsPlaylist = new Map<number, string>()
  /** Public uploads still inside their 7-day window. */
  const tracked = new Map<string, Tracked>()
  /** Per channel: uploads already looked at that need nothing more (too old, or tracked). */
  const settled = new Map<number, Set<string>>()
  /** Quota ran out: nothing until the next Pacific midnight. */
  let pausedUntil = 0

  function activeAccounts() {
    return repos.accounts.list().filter((a) => a.enabled && a.tokenStatus === 'ok')
  }

  function dueVideos(accountId: number, now: Date): string[] {
    const ids = [...tracked].filter(([, t]) => t.accountId === accountId).map(([id]) => id)
    if (ids.length === 0) return []
    const saved = repos.videoSnapshots.savedMilestones(ids)
    return ids.filter((id) => {
      const t = tracked.get(id) as Tracked
      return dueMilestones(ageHours(t.publishedAtUtc, now), saved.get(id) ?? new Set()).length > 0
    })
  }

  function discoveryDue(accountId: number, now: Date): boolean {
    const last = lastDiscovery.get(accountId)
    return last === undefined || now.getTime() - last >= DISCOVERY_INTERVAL_MS
  }

  async function playlistFor(accountId: number, channelId: string, api: YouTubeApi) {
    const cached = uploadsPlaylist.get(accountId)
    if (cached) return cached
    const channel = (await api.channelsMine()).find((c) => c.channelId === channelId)
    if (!channel?.uploadsPlaylistId) return null
    uploadsPlaylist.set(accountId, channel.uploadsPlaylistId)
    return channel.uploadsPlaylistId
  }

  async function runFor(accountId: number): Promise<void> {
    const account = repos.accounts.get(accountId)
    if (!account || account.removedAt || account.tokenStatus !== 'ok') return
    const now = clock()
    const discover = discoveryDue(accountId, now)
    if (discover) lastDiscovery.set(accountId, now.getTime())
    const done = settled.get(accountId) ?? new Set<string>()
    settled.set(accountId, done)

    const recorded = await deps.withApi(accountId, async (api) => {
      const fetch = new Set(dueVideos(accountId, now))
      if (discover) {
        const playlist = await playlistFor(accountId, account.channelId, api)
        if (playlist) {
          for (const id of await api.playlistVideoIds(playlist, NEWEST)) {
            if (!done.has(id)) fetch.add(id)
          }
        }
      }
      const ids = [...fetch].slice(0, 50)
      if (ids.length === 0) return 0

      const details = await api.videoDetails(ids)
      const posts = new Map(
        repos.posts
          .list({ accountId })
          .filter((p) => p.youtubeVideoId)
          .map((p) => [p.youtubeVideoId as string, p])
      )
      const saved = repos.videoSnapshots.savedMilestones(details.map((d) => d.id))
      const takenAt = clock()
      let count = 0
      for (const id of ids) {
        if (!details.some((d) => d.id === id)) tracked.delete(id) // deleted or gone private
      }
      for (const d of details) {
        // Private and scheduled uploads stay unsettled, so they're looked at again once public.
        if (d.privacyStatus !== 'public' || d.wasLive) {
          tracked.delete(d.id)
          if (d.wasLive) done.add(d.id)
          continue
        }
        const post = posts.get(d.id)
        const since = publicSince(d.publishedAt, post?.publishAtUtc ?? null)
        const age = ageHours(since, takenAt)
        if (age > TRACK_HOURS) {
          tracked.delete(d.id)
          done.add(d.id)
          continue
        }
        const isShort = post ? post.isShort : d.durationSec > 0 && d.durationSec <= SHORT_MAX_SEC
        tracked.set(d.id, { accountId, publishedAtUtc: since, isShort })
        done.add(d.id)
        for (const m of dueMilestones(age, saved.get(d.id) ?? new Set())) {
          repos.videoSnapshots.record({
            accountId,
            youtubeVideoId: d.id,
            publishedAtUtc: since,
            isShort,
            milestoneHours: m,
            takenAtUtc: takenAt.toISOString(),
            ageHours: age,
            views: d.views,
            likes: d.likes,
            comments: d.comments
          })
          count += 1
        }
      }
      return count
    })
    if (recorded > 0) {
      logger.info(`[early-views] ${account.channelTitle}: saved ${recorded} milestone(s)`)
      deps.emitChanged()
    }
  }

  return {
    name: 'early-views',
    concurrency: () => 1,
    key: (accountId) => `early-views-${accountId}`,

    findWork(now) {
      if (now.getTime() < pausedUntil) return []
      return activeAccounts()
        .filter((a) => discoveryDue(a.id, now) || dueVideos(a.id, now).length > 0)
        .map((a) => a.id)
    },

    async run(accountId) {
      try {
        await runFor(accountId)
      } catch (error) {
        const c = classifyGoogleError((error as { cause?: unknown }).cause ?? error)
        if (c.kind === 'quota') pausedUntil = nextQuotaReset(clock()).getTime()
        logger.warn(`[early-views] account ${accountId}: ${c.kind}`, c.message)
      }
    }
  }
}
