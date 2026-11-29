import type { OAuth2Client } from 'google-auth-library'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDb, seedAccount, type TestDb } from '../../../tests/helpers/db'
import type { AnalyticsTable } from '../domain/analytics'
import type { AnalyticsQuery } from '../google/analytics'
import type { VideoDetails, YouTubeApi } from '../google/youtube'
import { createInsightsService, INSIGHTS_TTL_MS, trafficBatches } from './insights'

let t: TestDb
beforeEach(() => {
  t = createTestDb()
  t.clock.set('2026-11-28T20:00:00.000Z')
})
afterEach(() => t.close())

const NOW = Date.parse('2026-11-28T20:00:00.000Z')
const DAY = 86_400_000

function details(i: number, overrides: Partial<VideoDetails> = {}): VideoDetails {
  return {
    id: `v${i}`,
    title: `Video ${i}`,
    publishedAt: new Date(NOW - (5 + i) * DAY).toISOString(),
    durationSec: 40,
    tagCount: 2,
    thumbnailUrl: `https://i.ytimg.com/vi/v${i}/mqdefault.jpg`,
    views: 10_000 - i * 100,
    likes: 100,
    comments: 5,
    privacyStatus: 'public',
    wasLive: false,
    ...overrides
  }
}

const ids = (q: AnalyticsQuery) => (q.filters ?? '').replace('video==', '').split(',')

/** A fake YouTube Analytics that answers each kind of report the service asks for. */
function fakeAnalytics(
  options: {
    contentType?: (id: string) => string
    /** Spell a traffic source the way the fake YouTube should send it. */
    trafficSource?: (source: string) => string
    refuse?: (q: AnalyticsQuery) => boolean
  } = {}
) {
  const queries: AnalyticsQuery[] = []
  async function query(q: AnalyticsQuery): Promise<AnalyticsTable> {
    queries.push(q)
    if (options.refuse?.(q)) throw new Error('400 bad request')
    const dims = q.dimensions ?? []
    if (dims[0] === 'elapsedVideoTimeRatio') {
      // Everyone at the start, losing 0.5% per point: 99.5% at 0.01 … 50% at 1.0.
      return {
        columnHeaders: [{ name: 'elapsedVideoTimeRatio' }, { name: 'audienceWatchRatio' }],
        rows: Array.from({ length: 100 }, (_, i) => [(i + 1) / 100, 1 - (i + 1) * 0.005])
      }
    }
    if (dims.includes('insightTrafficSourceType')) {
      return {
        columnHeaders: [{ name: 'video' }, { name: 'insightTrafficSourceType' }, { name: 'views' }],
        rows: ids(q).flatMap((id) => [
          [id, options.trafficSource?.('SHORTS') ?? 'SHORTS', 80],
          [id, options.trafficSource?.('YT_SEARCH') ?? 'YT_SEARCH', 20]
        ])
      }
    }
    const withType = dims.includes('creatorContentType')
    const withEngaged = q.metrics.includes('engagedViews')
    return {
      columnHeaders: [
        { name: 'video' },
        ...(withType ? [{ name: 'creatorContentType' }] : []),
        { name: 'views' },
        { name: 'averageViewPercentage' },
        { name: 'shares' },
        { name: 'subscribersGained' },
        ...(withEngaged ? [{ name: 'engagedViews' }] : [])
      ],
      rows: ids(q).map((id) => [
        id,
        ...(withType ? [options.contentType?.(id) ?? 'SHORTS'] : []),
        100,
        64.5,
        3,
        2,
        ...(withEngaged ? [70] : [])
      ])
    }
  }
  return { queries, query }
}

function setup(
  videos: VideoDetails[],
  channelId: string,
  options: Parameters<typeof fakeAnalytics>[0] & { uploads?: string | null } = {}
) {
  const analytics = fakeAnalytics(options)
  const logs: string[] = []
  const api = {
    channelsMine: vi.fn(async () => [
      {
        channelId,
        title: 'T',
        handle: null,
        avatarUrl: null,
        uploadsPlaylistId: options.uploads === undefined ? 'UU1' : options.uploads
      }
    ]),
    playlistVideoIds: vi.fn(async () => videos.map((v) => v.id)),
    videoDetails: vi.fn(async (list: string[]) => videos.filter((v) => list.includes(v.id)))
  }
  const service = createInsightsService({
    repos: t.repos,
    clock: t.clock,
    zone: () => 'America/Los_Angeles',
    logger: { warn: () => {}, info: (...a: unknown[]) => logs.push(a.join(' ')) },
    withAuth: (_id, fn) => fn({} as OAuth2Client),
    withApi: (_id, fn) => fn(api as unknown as YouTubeApi),
    createApi: () => ({ query: analytics.query })
  })
  return { service, api, queries: analytics.queries, logs }
}

describe('insights report', () => {
  it('reads uploads, viewer stats, retention, traffic and our own posts, then compares', async () => {
    const account = seedAccount(t.repos)
    const post = t.repos.posts.create({
      accountId: account.id,
      status: 'draft',
      source: 'manual',
      title: 'Ours',
      filePath: '/Users/test/a.mp4',
      isShort: true
    })
    t.repos.posts.update(post.id, { youtubeVideoId: 'v0' })
    const videos = [
      ...Array.from({ length: 20 }, (_, i) => details(i)),
      details(90, { privacyStatus: 'unlisted' }),
      details(91, { wasLive: true }),
      // 10 minutes: never a Short, even if YouTube's label says so.
      details(92, { durationSec: 600 }),
      // Short enough to look like a Short, but YouTube says it's a regular video.
      details(93, { durationSec: 50 })
    ]
    const { service, queries, logs } = setup(videos, account.channelId, {
      contentType: (id) => (id === 'v93' ? 'VIDEO_ON_DEMAND' : 'SHORTS')
    })

    const report = await service.report({ accountId: account.id, format: 'shorts', window: '90' })

    expect(report.scannedVideos).toBe(24)
    expect(logs).toEqual([
      `[insights] account ${account.id}: 20 Shorts, 2 videos; decided by YouTube 21, post 0, length 1. YouTube labels: SHORTS ×21, VIDEO_ON_DEMAND ×1. Shorts by length only: none`
    ])
    // Unlisted, live, and the two regular videos are left out.
    expect(report.comparedVideos).toBe(20)
    expect(report.groupSize).toBe(4)
    expect(report.notes).toEqual([])
    expect(report.best[0]).toMatchObject({
      videoId: 'v0',
      postId: post.id,
      source: 'channeldeck',
      averageViewPercentage: 64.5,
      engagedViews: 70,
      shares: 3,
      captions: false,
      inSeries: false,
      traffic: { shorts_feed: 80, search: 20 }
    })
    // 40 s Short: 3 s is ratio 0.08 → 96% still watching; halfway 75%; the end 50%.
    expect(report.best[0]?.retention).toMatchObject({ hookSec: 3, atHook: 96, atHalf: 75 })
    expect(report.best[0]?.retention?.atEnd).toBeCloseTo(50)
    expect(report.worst[0]?.source).toBe('outside')
    expect(report.breakdowns.map((b) => b.key)).toContain('weekday')
    expect(report.prompt).toContain('https://youtu.be/v0')
    expect(report.prompt).toContain('Still watching at 3s / half / end')

    const stats = queries.filter((q) => q.dimensions?.[0] === 'video' && q.sort)
    expect(stats).toHaveLength(1)
    expect(stats[0]).toMatchObject({
      dimensions: ['video', 'creatorContentType'],
      sort: '-views',
      maxResults: 200,
      endDate: '2026-11-28',
      // From the oldest public video's publish day (Pacific): v93, 98 days back.
      startDate: '2026-08-22'
    })
    expect(stats[0]?.metrics).toContain('engagedViews')
    // Retention: one call per video in the best and worst groups, each its own video.
    const retention = queries.filter((q) => q.dimensions?.[0] === 'elapsedVideoTimeRatio')
    expect(retention).toHaveLength(8)
    expect(retention.every((q) => ids(q).length === 1)).toBe(true)
    // Traffic: all 8 in one call.
    const traffic = queries.filter((q) => q.dimensions?.includes('insightTrafficSourceType'))
    expect(traffic).toHaveLength(1)
    expect(ids(traffic[0] as AnalyticsQuery)).toHaveLength(8)
  })

  it('reads YouTube labels whatever their spelling style', async () => {
    const account = seedAccount(t.repos)
    const videos = [
      ...Array.from({ length: 14 }, (_, i) => details(i)),
      details(50, { durationSec: 90 })
    ]
    const { service } = setup(videos, account.channelId, {
      contentType: (id) => (id === 'v50' ? 'videoOnDemand' : 'shorts'),
      trafficSource: (source) => (source === 'SHORTS' ? 'shorts' : 'ytSearch')
    })
    const shorts = await service.report({ accountId: account.id, format: 'shorts', window: 'all' })
    expect(shorts.comparedVideos).toBe(14)
    expect(shorts.best[0]?.traffic).toMatchObject({ shorts_feed: 80, search: 20 })
  })

  it('falls back when YouTube refuses the Shorts split, and notes it', async () => {
    const account = seedAccount(t.repos)
    const { service, queries } = setup(
      Array.from({ length: 15 }, (_, i) => details(i)),
      account.channelId,
      { refuse: (q) => Boolean(q.dimensions?.includes('creatorContentType')) }
    )
    const report = await service.report({ accountId: account.id, format: 'shorts', window: 'all' })
    expect(report.comparedVideos).toBe(15)
    expect(report.best[0]?.engagedViews).toBe(70)
    expect(report.notes.join(' ')).toMatch(/counts as a Short when it’s 3 minutes or less/)
    expect(queries.filter((q) => q.sort === '-views')).toHaveLength(2)
  })

  it('still reports when retention and traffic are refused', async () => {
    const account = seedAccount(t.repos)
    const { service } = setup(
      Array.from({ length: 15 }, (_, i) => details(i)),
      account.channelId,
      {
        refuse: (q) =>
          q.dimensions?.[0] === 'elapsedVideoTimeRatio' ||
          Boolean(q.dimensions?.includes('insightTrafficSourceType'))
      }
    )
    const report = await service.report({ accountId: account.id, format: 'shorts', window: 'all' })
    expect(report.groupSize).toBe(4)
    expect(report.best.every((v) => v.retention === null && v.traffic === null)).toBe(true)
    expect(report.notes).toEqual([
      'Couldn’t read retention for 8 of 8 videos; they’re left out of the retention findings.',
      'Couldn’t read traffic sources; the report leaves them out.'
    ])
  })

  it('caches for an hour unless refreshed', async () => {
    const account = seedAccount(t.repos)
    const { service, api } = setup(
      Array.from({ length: 15 }, (_, i) => details(i)),
      account.channelId
    )
    const input = { accountId: account.id, format: 'shorts', window: 'all' } as const
    await service.report(input)
    await service.report(input)
    expect(api.playlistVideoIds).toHaveBeenCalledTimes(1)
    t.clock.advance(INSIGHTS_TTL_MS + 1)
    await service.report(input)
    expect(api.playlistVideoIds).toHaveBeenCalledTimes(2)
    await service.report({ ...input, refresh: true })
    expect(api.playlistVideoIds).toHaveBeenCalledTimes(3)
  })

  it('says so when YouTube returns no uploads playlist', async () => {
    const account = seedAccount(t.repos)
    const { service } = setup([], account.channelId, { uploads: null })
    await expect(
      service.report({ accountId: account.id, format: 'shorts', window: 'all' })
    ).rejects.toThrow(/didn’t return this channel’s uploads/)
  })
})

describe('trafficBatches', () => {
  it('keeps videos × days under 50,000 per call', () => {
    const now = new Date(NOW)
    const at = (days: number) => new Date(NOW - days * DAY).toISOString()
    // 100 videos a year old: 100 × 366 = 36,600, one call.
    const recent = Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, publishedAt: at(365) }))
    expect(trafficBatches(recent, now)).toHaveLength(1)
    // 60 videos five years old: at most 27 per call (27 × 1,827 = 49,329).
    const old = Array.from({ length: 60 }, (_, i) => ({ id: `o${i}`, publishedAt: at(1825) }))
    expect(trafficBatches(old, now).map((b) => b.length)).toEqual([27, 27, 6])
  })
})
