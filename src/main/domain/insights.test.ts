import { describe, expect, it } from 'vitest'
import { isoDurationSeconds } from '../google/youtube'
import {
  analyzeVideos,
  breakdowns,
  fisherExact,
  groupSizeFor,
  type InsightCandidate,
  mannWhitney,
  rankVideos,
  retentionSummary,
  topTraffic,
  trafficShares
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
    engagedViews: null,
    retention: null,
    traffic: null,
    clipViews: null,
    clipAgeDays: null,
    clipper: null,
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

describe('retentionSummary', () => {
  // 100 points, losing 0.5% each, with a cliff of 20% between 0.10 and 0.11.
  const curve = Array.from({ length: 100 }, (_, i) => {
    const ratio = (i + 1) / 100
    return { ratio, watch: 1 - ratio * 0.5 - (ratio > 0.1 ? 0.2 : 0) }
  })

  it('reads the hook, halfway and end points and finds the biggest drop', () => {
    const r = retentionSummary(curve, 30, 3)
    expect(r?.hookSec).toBe(3)
    expect(r?.atHook).toBeCloseTo(95) // 3 s of 30 s = ratio 0.10
    expect(r?.atHalf).toBeCloseTo(55)
    expect(r?.atEnd).toBeCloseTo(30)
    expect(r?.biggestDropSec).toBe(3) // the cliff right after 0.10 of 30 s
  })

  it('needs a curve and a length', () => {
    expect(retentionSummary([], 30, 3)).toBeNull()
    expect(retentionSummary(curve, 0, 3)).toBeNull()
  })
})

describe('trafficShares', () => {
  it('groups YouTube traffic sources into percentages', () => {
    const shares = trafficShares([
      { source: 'SHORTS', views: 60 },
      { source: 'SUBSCRIBER', views: 20 },
      { source: 'YT_SEARCH', views: 10 },
      { source: 'HASHTAGS', views: 5 },
      { source: 'SOUND_PAGE', views: 5 }
    ])
    expect(shares).toMatchObject({ shorts_feed: 60, browse: 20, search: 15, other: 5 })
    expect(topTraffic(shares)).toBe('the Shorts feed 60%')
    expect(trafficShares([{ source: 'SHORTS', views: 0 }])).toBeNull()
    // Same sources spelled the other way round.
    expect(
      trafficShares([
        { source: 'shorts', views: 3 },
        { source: 'ytSearch', views: 1 }
      ])
    ).toMatchObject({ shorts_feed: 75, search: 25 })
    expect(topTraffic(null)).toBeNull()
  })
})

describe('breakdowns', () => {
  it('gives median views per day by bucket, relative to the channel', () => {
    const vids = rankVideos(
      [
        video(1, { durationSec: 10, views: 3000 }),
        video(2, { durationSec: 12, views: 2000 }),
        video(3, { durationSec: 40, views: 500 }),
        video(4, { durationSec: 50, views: 1000 })
      ],
      'shorts',
      'all',
      NOW
    )
    const byLength = breakdowns(vids, 'shorts', 'UTC').find((b) => b.key === 'length')
    expect(byLength?.rows).toEqual([
      { label: 'Under 15s', count: 2, medianViewsPerDay: 250, relative: 250 / 150 },
      { label: '30–45s', count: 1, medianViewsPerDay: 50, relative: 50 / 150 },
      { label: '45–60s', count: 1, medianViewsPerDay: 100, relative: 100 / 150 }
    ])
    // Every video was posted the same way, so there's nothing to break down by source.
    expect(breakdowns(vids, 'shorts', 'UTC').some((b) => b.key === 'source')).toBe(false)
  })
})

describe('retention, traffic and clip findings', () => {
  const videos = Array.from({ length: 30 }, (_, i) => {
    const good = i < 10
    return video(i, {
      views: good ? 50_000 + i : 500 + i,
      retention: { hookSec: 3, atHook: good ? 85 : 50, atHalf: 60, atEnd: 40, biggestDropSec: 1 },
      traffic: {
        shorts_feed: good ? 90 : 30,
        browse: good ? 5 : 40,
        suggested: 0,
        search: 5,
        channel: good ? 0 : 25,
        external: 0,
        other: 0
      },
      engagedViews: good ? (50_000 + i) * 0.8 : (500 + i) * 0.4,
      clipViews: good ? 900 : 40,
      clipAgeDays: good ? 1 : 20,
      clipper: good ? 'modsquad' : 'random'
    })
  })
  const result = analyzeVideos({
    videos,
    format: 'shorts',
    window: 'all',
    now: NOW,
    zone: 'UTC',
    channelTitle: 'Demo',
    scannedVideos: 30
  })
  const texts = result.differences.map((f) => f.text)

  it('compares the hook, swipe-aways and traffic sources', () => {
    expect(texts).toContain('Best videos hold more viewers through the first 3 seconds.')
    expect(texts).toContain('Best videos get swiped away less (more engaged views per play).')
    expect(texts).toContain('Best videos get more of their views from the Shorts feed.')
    expect(texts).toContain('Best videos get less of their views from your channel page.')
  })

  it('compares the Twitch clips behind the videos', () => {
    expect(texts).toContain('Best videos come from clips with more Twitch views.')
    expect(texts).toContain('Best videos were posted sooner after the clip was made.')
    expect(result.commonBest.map((f) => f.text)).toContain('6 of 6 are clipped by modsquad.')
  })

  it('puts retention and traffic in the Claude prompt', () => {
    expect(result.prompt).toContain('| 85% / 60% / 40% |')
    expect(result.prompt).toContain('the Shorts feed 90%')
    expect(result.prompt).toContain('Stayed (not swiped)')
    expect(result.prompt).toContain('## Breakdowns over all compared videos')
  })
})
