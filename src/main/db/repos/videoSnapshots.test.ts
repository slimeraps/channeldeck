import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestDb, seedAccount, type TestDb } from '../../../../tests/helpers/db'
import type { VideoSnapshotInput } from './videoSnapshots'

let t: TestDb
beforeEach(() => {
  t = createTestDb()
})
afterEach(() => t.close())

function snap(accountId: number, overrides: Partial<VideoSnapshotInput>): VideoSnapshotInput {
  return {
    accountId,
    youtubeVideoId: 'v1',
    publishedAtUtc: '2026-11-10T12:00:00.000Z',
    isShort: true,
    milestoneHours: 1,
    takenAtUtc: '2026-11-10T13:05:00.000Z',
    ageHours: 1.08,
    views: 100,
    likes: 5,
    comments: 1,
    ...overrides
  }
}

describe('videoSnapshots repo', () => {
  it('saves each milestone once and finds the latest', () => {
    const { id } = seedAccount(t.repos)
    const repo = t.repos.videoSnapshots
    repo.record(snap(id, {}))
    repo.record(snap(id, { views: 999 })) // same video and milestone: ignored
    repo.record(snap(id, { milestoneHours: 3, views: 300 }))
    expect([...(repo.savedMilestones(['v1', 'v2']).get('v1') ?? [])]).toEqual([1, 3])
    expect(repo.latest(['v1']).get('v1')).toMatchObject({ milestoneHours: 3, views: 300 })
    expect(repo.latest(['v2']).size).toBe(0)
    repo.deleteForAccount(id)
    expect(repo.latest(['v1']).size).toBe(0)
  })

  it('compares with earlier uploads of the same kind on the same channel', () => {
    const a = seedAccount(t.repos).id
    const b = seedAccount(t.repos).id
    const repo = t.repos.videoSnapshots
    for (let i = 0; i < 35; i++) {
      repo.record(
        snap(a, {
          youtubeVideoId: `s${i}`,
          publishedAtUtc: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(),
          views: i
        })
      )
    }
    repo.record(snap(a, { youtubeVideoId: 'long', isShort: false, views: 5000 }))
    repo.record(snap(b, { youtubeVideoId: 'other', views: 7000 }))
    repo.record(snap(a, { youtubeVideoId: 's-24h', milestoneHours: 24, views: 8000 }))

    const peers = repo.peerViews({
      accountId: a,
      isShort: true,
      milestoneHours: 1,
      before: '2026-11-01T00:00:00.000Z'
    })
    // Newest first, at most 30, only Shorts on channel a at 1 h published before the cutoff.
    expect(peers).toHaveLength(30)
    expect(peers[0]).toBe(30)
    expect(peers.every((v) => v <= 30)).toBe(true)
  })
})
