import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDb, seedAccount, type TestDb } from '../../../tests/helpers/db'
import type { VideoDetails, YouTubeApi } from '../google/youtube'
import { createEarlyViewsJob } from './earlyViews'

const HOUR = 3_600_000
const START = '2026-11-12T12:00:00.000Z'

let t: TestDb
beforeEach(() => {
  t = createTestDb()
})
afterEach(() => t.close())

function details(id: string, overrides: Partial<VideoDetails> = {}): VideoDetails {
  return {
    id,
    title: id,
    publishedAt: START,
    durationSec: 30,
    tagCount: 0,
    thumbnailUrl: null,
    views: 100,
    likes: 1,
    comments: 0,
    privacyStatus: 'public',
    wasLive: false,
    ...overrides
  }
}

function setup(videos: VideoDetails[]) {
  const account = seedAccount(t.repos, { channelId: 'UC_me' })
  const api = {
    channelsMine: vi.fn(async () => [
      { channelId: 'UC_me', title: 'Me', handle: null, avatarUrl: null, uploadsPlaylistId: 'UU_me' }
    ]),
    playlistVideoIds: vi.fn(async () => videos.map((v) => v.id)),
    videoDetails: vi.fn(async (ids: string[]) => videos.filter((v) => ids.includes(v.id)))
  }
  const emitChanged = vi.fn()
  const job = createEarlyViewsJob({
    repos: t.repos,
    withApi: async (_id, fn) => fn(api as unknown as YouTubeApi),
    emitChanged,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    clock: t.clock
  })
  async function tick() {
    for (const item of job.findWork(t.clock())) await job.run(item, new AbortController().signal)
  }
  return { account, api, job, tick, emitChanged }
}

function saved(id: string) {
  return [...(t.repos.videoSnapshots.savedMilestones([id]).get(id) ?? [])].sort((a, b) => a - b)
}

describe('early views job', () => {
  it('saves views at each milestone, skipping one the Mac slept through', async () => {
    const short = details('short')
    const { api, tick, emitChanged } = setup([short])

    t.clock.set(new Date(Date.parse(START) + 1.2 * HOUR).toISOString())
    await tick()
    expect(saved('short')).toEqual([1])
    expect(emitChanged).toHaveBeenCalledTimes(1)
    expect(t.repos.videoSnapshots.latest(['short']).get('short')).toMatchObject({
      views: 100,
      isShort: true,
      publishedAtUtc: START
    })

    // Nothing due and the channel was just checked: no calls.
    t.clock.advance(10 * 60_000)
    await tick()
    expect(api.videoDetails).toHaveBeenCalledTimes(1)

    // 3 h: due right away, even between channel checks.
    t.clock.set(new Date(Date.parse(START) + 3.05 * HOUR).toISOString())
    short.views = 400
    await tick()
    expect(saved('short')).toEqual([1, 3])

    // Asleep from 3 h to 25 h: 6 h and 12 h are skipped, 24 h is saved.
    t.clock.set(new Date(Date.parse(START) + 25 * HOUR).toISOString())
    await tick()
    expect(saved('short')).toEqual([1, 3, 24])
    // The channel's uploads playlist is looked up once.
    expect(api.channelsMine).toHaveBeenCalledTimes(1)
  })

  it('leaves out private, live and old uploads, and tells Shorts from videos', async () => {
    const { tick } = setup([
      details('private', { privacyStatus: 'private' }),
      details('live', { wasLive: true }),
      details('old', { publishedAt: '2026-11-01T12:00:00.000Z' }),
      details('long', { durationSec: 600 })
    ])
    t.clock.set(new Date(Date.parse(START) + 1.1 * HOUR).toISOString())
    await tick()
    expect(saved('private')).toEqual([])
    expect(saved('live')).toEqual([])
    expect(saved('old')).toEqual([])
    expect(t.repos.videoSnapshots.latest(['long']).get('long')?.isShort).toBe(false)
  })

  it('counts from a ChannelDeck post’s publish time and uses its Short flag', async () => {
    const { account, tick } = setup([details('mine', { durationSec: 600 })])
    t.repos.posts.create({
      accountId: account.id,
      status: 'queued',
      title: 'Mine',
      visibilityMode: 'schedule',
      publishAtUtc: new Date(Date.parse(START) + 2 * HOUR).toISOString(),
      isShort: true,
      youtubeVideoId: 'mine'
    })
    t.clock.set(new Date(Date.parse(START) + 2 * HOUR).toISOString())
    await tick()
    expect(saved('mine')).toEqual([]) // public for 0 h, not 2 h
    t.clock.advance(1.1 * HOUR)
    await tick()
    expect(t.repos.videoSnapshots.latest(['mine']).get('mine')).toMatchObject({
      milestoneHours: 1,
      isShort: true
    })
  })

  it('stops until midnight Pacific when the quota runs out', async () => {
    const { api, job, tick } = setup([details('short')])
    api.playlistVideoIds.mockRejectedValueOnce({
      message: 'quota',
      response: {
        status: 403,
        data: { error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } }
      }
    })
    await tick()
    t.clock.advance(HOUR)
    expect(job.findWork(t.clock())).toEqual([])
    t.clock.set('2026-11-13T08:30:00.000Z') // past midnight in Los Angeles
    expect(job.findWork(t.clock())).toHaveLength(1)
  })
})
