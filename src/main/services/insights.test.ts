import type { OAuth2Client } from 'google-auth-library'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDb, seedAccount, type TestDb } from '../../../tests/helpers/db'
import type { AnalyticsTable } from '../domain/analytics'
import type { AnalyticsQuery } from '../google/analytics'
import type { VideoDetails, YouTubeApi } from '../google/youtube'
import { createInsightsService, INSIGHTS_TTL_MS } from './insights'

let t: TestDb
beforeEach(() => {
  t = createTestDb()
  t.clock.set('2026-11-28T20:00:00.000Z')
})
afterEach(() => t.close())

const DAY = 86_400_000

function details(i: number, overrides: Partial<VideoDetails> = {}): VideoDetails {
  return {
    id: `v${i}`,
    title: `Video ${i}`,
    publishedAt: new Date(Date.parse('2026-11-28T20:00:00.000Z') - (5 + i) * DAY).toISOString(),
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

function setup(videos: VideoDetails[], channelId: string, uploads: string | null = 'UU1') {
  const queries: AnalyticsQuery[] = []
  const api = {
    channelsMine: vi.fn(async () => [
      { channelId, title: 'T', handle: null, avatarUrl: null, uploadsPlaylistId: uploads }
    ]),
    playlistVideoIds: vi.fn(async () => videos.map((v) => v.id)),
    videoDetails: vi.fn(async (ids: string[]) => videos.filter((v) => ids.includes(v.id)))
  }
  const service = createInsightsService({
    repos: t.repos,
    clock: t.clock,
    zone: () => 'America/Los_Angeles',
    logger: { warn: () => {} },
    withAuth: (_id, fn) => fn({} as OAuth2Client),
    withApi: (_id, fn) => fn(api as unknown as YouTubeApi),
    createApi: () => ({
      async query(q): Promise<AnalyticsTable> {
        queries.push(q)
        const ids = (q.filters ?? '').replace('video==', '').split(',')
        return {
          columnHeaders: [
            { name: 'video' },
            { name: 'views' },
            { name: 'averageViewPercentage' },
            { name: 'shares' },
            { name: 'subscribersGained' }
          ],
          rows: ids.map((id) => [id, 100, 64.5, 3, 2])
        }
      }
    })
  })
  return { service, api, queries }
}

describe('insights report', () => {
  it('reads uploads, adds viewer stats and our own posts, then compares', async () => {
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
      details(92, { durationSec: 600 })
    ]
    const { service, queries } = setup(videos, account.channelId)

    const report = await service.report({
      accountId: account.id,
      format: 'shorts',
      window: '90',
      refresh: false
    })

    expect(report.scannedVideos).toBe(23)
    // Unlisted, live and the 10-minute video are left out.
    expect(report.comparedVideos).toBe(20)
    expect(report.groupSize).toBe(4)
    expect(report.best[0]).toMatchObject({
      videoId: 'v0',
      postId: post.id,
      source: 'channeldeck',
      averageViewPercentage: 64.5,
      shares: 3,
      captions: false,
      inSeries: false
    })
    expect(report.worst[0]?.source).toBe('outside')
    expect(report.prompt).toContain('https://youtu.be/v0')

    expect(queries).toHaveLength(1)
    expect(queries[0]).toMatchObject({
      dimensions: ['video'],
      sort: '-views',
      maxResults: 200,
      endDate: '2026-11-28'
    })
    // From the oldest public video's publish day (Pacific): v92, 97 days back.
    expect(queries[0]?.startDate).toBe('2026-08-23')
    expect(queries[0]?.filters?.split(',')).toHaveLength(21)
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
    const { service } = setup([], account.channelId, null)
    await expect(
      service.report({ accountId: account.id, format: 'shorts', window: 'all' })
    ).rejects.toThrow(/didn’t return this channel’s uploads/)
  })
})
