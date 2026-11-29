import { describe, expect, it } from 'vitest'
import { isoDurationSeconds } from '../google/youtube'
import {
  analyzeVideos,
  fisherExact,
  groupSizeFor,
  type InsightCandidate,
  mannWhitney,
  rankVideos
} from './insights'

const NOW = new Date('2026-11-28T12:00:00.000Z')
const DAY = 86_400_000

function video(i: number, overrides: Partial<InsightCandidate> = {}): InsightCandidate {
  return {
    videoId: `v${i}`,
    title: `Video ${i}`,
    publishedAt: new Date(NOW.getTime() - 10 * DAY).toISOString(),
    durationSec: 30,
    views: 1000,
    averageViewPercentage: 50,
    likes: 20,
    comments: 2,
    shares: 1,
    subscribersGained: 1,
    tagCount: 3,
    thumbnailUrl: null,
    postId: null,
    source: 'outside',
    game: null,
    layout: null,
    captions: null,
    inSeries: null,
    isShort: true,
    ...overrides
  }
}

describe('statistics', () => {
  it('fisherExact matches known two-sided values', () => {
    expect(fisherExact(8, 10, 2, 10)).toBeCloseTo(0.023, 3)
    expect(fisherExact(5, 10, 5, 10)).toBe(1)
    expect(fisherExact(10, 10, 0, 10)).toBeLessThan(0.0001)
  })

  it('mannWhitney finds a clean split and no split', () => {
    expect(mannWhitney([1, 2, 3, 4, 5], [6, 7, 8, 9, 10])).toBeCloseTo(0.0122, 3)
    expect(mannWhitney([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 6)
    expect(mannWhitney([], [1])).toBe(1)
  })
})

describe('isoDurationSeconds', () => {
  it('reads YouTube durations', () => {
    expect(isoDurationSeconds('PT45S')).toBe(45)
    expect(isoDurationSeconds('PT1M5S')).toBe(65)
    expect(isoDurationSeconds('PT2H')).toBe(7200)
    expect(isoDurationSeconds('P1DT1S')).toBe(86401)
    expect(isoDurationSeconds('P0D')).toBe(0)
    expect(isoDurationSeconds('nonsense')).toBe(0)
    expect(isoDurationSeconds(null)).toBe(0)
  })
})

describe('rankVideos', () => {
  it('keeps one format, drops videos too new or outside the window, ranks by views per day', () => {
    const videos = [
      video(1, { views: 1000 }), // 10 days old: 100/day
      video(2, { views: 300, publishedAt: new Date(NOW.getTime() - 2 * DAY).toISOString() }), // too new
      video(3, { views: 5000, publishedAt: new Date(NOW.getTime() - 100 * DAY).toISOString() }), // 50/day, outside 90
      video(4, { views: 3000 }), // 300/day
      video(5, { views: 9999, isShort: false })
    ]
    expect(rankVideos(videos, 'shorts', '90', NOW).map((v) => v.videoId)).toEqual(['v4', 'v1'])
    expect(rankVideos(videos, 'shorts', 'all', NOW).map((v) => v.videoId)).toEqual([
      'v4',
      'v1',
      'v3'
    ])
    expect(rankVideos(videos, 'videos', 'all', NOW).map((v) => v.videoId)).toEqual(['v5'])
    expect(rankVideos(videos, 'shorts', '90', NOW)[0]?.viewsPerDay).toBeCloseTo(300)
  })

  it('sizes groups at a fifth, within limits', () => {
    expect(groupSizeFor(11)).toBe(0)
    expect(groupSizeFor(12)).toBe(4)
    expect(groupSizeFor(30)).toBe(6)
    expect(groupSizeFor(1000)).toBe(50)
  })
})

describe('analyzeVideos', () => {
  // 30 Shorts: the evening ones (in Los Angeles) with short titles and Valorant do best.
  const videos = Array.from({ length: 30 }, (_, i) => {
    const good = i < 10
    const day = new Date(NOW.getTime() - (5 + i) * DAY)
    // 03:00Z is 7 pm the day before in Los Angeles; 18:00Z is 10 am.
    day.setUTCHours(good ? 3 : 18, 0, 0, 0)
    return video(i, {
      title: good ? `clutch ${i}` : `A much longer title that explains everything, part ${i}`,
      publishedAt: day.toISOString(),
      views: good ? 50_000 + i * 100 : 500 + i,
      averageViewPercentage: good ? 80 : 35,
      game: good ? 'Valorant' : 'Fortnite',
      source: 'autopost'
    })
  })

  const result = analyzeVideos({
    videos,
    format: 'shorts',
    window: '90',
    now: NOW,
    zone: 'America/Los_Angeles',
    channelTitle: 'Demo | Channel',
    scannedVideos: 30
  })

  it('compares the top and bottom fifth', () => {
    expect(result.notEnough).toBeNull()
    expect(result.groupSize).toBe(6)
    expect(result.best.every((v) => v.title.startsWith('clutch'))).toBe(true)
    // Worst first in the worst group.
    expect(result.worst[0]?.viewsPerDay).toBeLessThanOrEqual(result.worst[1]?.viewsPerDay ?? 0)
  })

  it('finds what the best share, in local time', () => {
    const texts = result.commonBest.map((f) => f.text)
    expect(texts).toContain('6 of 6 are posted in the evening (6 pm–12 am).')
    expect(texts).toContain('6 of 6 are Valorant clips.')
    // Shared by both groups, so it's in common but not a difference.
    expect(texts).toContain('6 of 6 are autoposts.')
  })

  it('finds what the worst share', () => {
    expect(result.commonWorst.map((f) => f.text)).toContain('6 of 6 are Fortnite clips.')
  })

  it('reports real differences only, strongest first', () => {
    const texts = result.differences.map((f) => f.text)
    expect(texts).toContain('Best videos are more often posted in the evening (6 pm–12 am).')
    expect(texts).toContain('Worst videos are more often Fortnite clips.')
    expect(texts).toContain('Best videos have shorter titles.')
    expect(texts).toContain('Best videos keep viewers watching longer.')
    expect(texts.some((t) => t.includes('autopost'))).toBe(false)
    expect(
      result.differences.every((f) => f.strength === 'strong' || f.strength === 'possible')
    ).toBe(true)
    const evening = result.differences.find((f) => f.text.includes('evening'))
    expect(evening?.detail).toBe('Best: 6 of 6. Worst: 0 of 6.')
    expect(evening?.videoIds).toHaveLength(6)
  })

  it('builds a prompt with both tables and escaped pipes', () => {
    expect(result.prompt).toContain('"Demo \\| Channel"')
    expect(result.prompt).toContain('## Best 6 (highest views per day)')
    expect(result.prompt).toContain('## Worst 6 (lowest views per day)')
    expect(result.prompt).toContain('https://youtu.be/v0')
    expect(result.prompt).toContain('What my best videos do differently')
  })

  it('says when there are too few videos', () => {
    const few = analyzeVideos({
      videos: videos.slice(0, 5),
      format: 'shorts',
      window: '90',
      now: NOW,
      zone: 'UTC',
      channelTitle: 'Demo',
      scannedVideos: 5
    })
    expect(few.groupSize).toBe(0)
    expect(few.notEnough).toMatch(/at least 12 public Shorts.*This channel has 5\./)
    expect(few.prompt).toBe('')
  })
})
