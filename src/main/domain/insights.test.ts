import { describe, expect, it } from 'vitest'
import { isoDurationSeconds } from '../google/youtube'
import {
  ageCurve,
  analyzeVideos,
  breakdowns,
  formatTimes,
  fromTo,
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
  it('keeps one format, drops videos too new or outside the window, ranks by views for their age', () => {
    const videos = [
      video(1, { views: 1000 }), // 10 days old: 100/day
      video(2, { views: 300, publishedAt: new Date(NOW.getTime() - 2 * DAY).toISOString() }), // too new
      video(3, { views: 5000, publishedAt: new Date(NOW.getTime() - 100 * DAY).toISOString() }), // outside 90
      video(4, { views: 3000 }), // 300/day
      video(5, { views: 9999, isShort: false })
    ]
    expect(rankVideos(videos, 'shorts', '90', NOW).map((v) => v.videoId)).toEqual(['v4', 'v1'])
    // v3 gets only 50 views a day, but 5,000 views at 100 days beats 1,000 at 10 days on this
    // channel's curve, so it isn't ranked last just for being old.
    const all = rankVideos(videos, 'shorts', 'all', NOW)
    expect(all.map((v) => v.videoId)).toEqual(['v4', 'v3', 'v1'])
    expect(all[1]?.score).toBeCloseTo(1) // the middle video is typical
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
    expect(result.worst[0]?.score).toBeLessThanOrEqual(result.worst[1]?.score ?? 0)
  })

  it('finds what the best share, in local time', () => {
    const texts = result.commonBest.map((f) => f.text)
    expect(texts).toContain('6 of 6 are posted in the evening (6 pm–12 am).')
    expect(texts).toContain('6 of 6 are Valorant clips.')
    // Shared by both groups: a habit, not something the best have in common.
    expect(texts).not.toContain('6 of 6 are autoposts.')
    expect(result.habits).toContain('autoposts')
    expect(texts).toContain('Length: 30s.')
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
    expect(evening?.about).toBe('choice')
    expect(result.differences.find((f) => f.text.includes('watching longer'))?.about).toBe('result')
  })

  it('sums the report up in plain sentences', () => {
    expect(result.summary[0]).toMatch(
      /^Your best 6 Shorts got \d+× the views of a typical Short the same age; your worst 6 got 1\.0×\.$/
    )
    expect(result.summary.at(-1)).toBe(
      'Clearest difference you control: best videos are more often posted in the evening (6 pm–12 am).'
    )
  })

  it('builds a prompt with both tables and escaped pipes', () => {
    expect(result.prompt).toContain('"Demo \\| Channel"')
    expect(result.prompt).toContain('## Best 6 (most views for their age)')
    expect(result.prompt).toContain('## Worst 6 (fewest views for their age)')
    expect(result.prompt).toContain('| Vs typical |')
    expect(result.prompt).toMatch(/Both groups mostly: .*autoposts/)
    expect(result.prompt).toContain('https://youtu.be/v9')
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
  it('gives median views per day and score by bucket', () => {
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
    // Same age, so the score is just views against the median video.
    expect(byLength?.rows.map((r) => [r.label, r.count, r.medianViewsPerDay])).toEqual([
      ['Under 15s', 2, 250],
      ['30–45s', 1, 50],
      ['45–60s', 1, 100]
    ])
    expect(byLength?.rows.map((r) => r.relative)).toEqual([
      expect.closeTo(2501 / 1501, 6),
      expect.closeTo(501 / 1501, 6),
      expect.closeTo(1001 / 1501, 6)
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
    expect(
      result.differences
        .filter((f) => f.text.includes('views from'))
        .every((f) => f.about === 'result')
    ).toBe(true)
  })

  it('says when YouTube barely showed the worst ones', () => {
    expect(result.summary).toContain(
      'YouTube barely showed your worst Shorts in the Shorts feed: typically 30% of their views came ' +
        'from there, against 90% for your best. More of their views came from Home, subscriptions and ' +
        'notifications instead. The feed shows a Short to more people when the first viewers keep ' +
        'watching, so the first seconds matter most.'
    )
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

describe('ageCurve', () => {
  it('fits how views grow with age, between flat and steady', () => {
    // Views stop growing after the first days: rank by total views.
    expect(
      ageCurve([
        { ageDays: 5, views: 999 },
        { ageDays: 50, views: 999 }
      ]).slope
    ).toBe(0)
    // Views grow with age at a steady rate: rank by views per day.
    expect(
      ageCurve([
        { ageDays: 10, views: 9999 },
        { ageDays: 100, views: 99_999 }
      ]).slope
    ).toBeCloseTo(1, 3)
    // Older videos with fewer views can't make the slope negative.
    expect(
      ageCurve([
        { ageDays: 5, views: 5000 },
        { ageDays: 50, views: 50 }
      ]).slope
    ).toBe(0)
    expect(ageCurve([])).toEqual({ intercept: 0, slope: 0 })
  })

  it('formats ranges without repeating the unit', () => {
    expect(fromTo('37 characters', '87 characters')).toBe('37 to 87 characters')
    expect(fromTo('24s', '31s')).toBe('24 to 31s')
    expect(fromTo('0:45', '1:10')).toBe('0:45 to 1:10')
    expect(fromTo('45s', '1:10')).toBe('45s to 1:10')
  })

  it('formats scores', () => {
    expect(formatTimes(12.4)).toBe('12×')
    expect(formatTimes(2.04)).toBe('2.0×')
    expect(formatTimes(0.44)).toBe('0.4×')
    expect(formatTimes(0.044)).toBe('0.04×')
    expect(formatTimes(0.004)).toBe('under 0.01×')
  })
})

describe('barely shown videos', () => {
  // 10 Shorts went up in the morning and got a dozen views, mostly fans who watched to the end;
  // the other 20 went up in the evening and got hundreds.
  const videos = Array.from({ length: 30 }, (_, i) => {
    const low = i < 10
    const day = new Date(NOW.getTime() - (5 + i) * DAY)
    day.setUTCHours(low ? 9 : 20, 0, 0, 0)
    return video(i, {
      publishedAt: day.toISOString(),
      views: low ? 3 + i : 400 + i * 10,
      averageViewPercentage: low ? 115 : 60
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

  it('stay in the comparison, rates included', () => {
    expect(result.worst.every((v) => v.views < 50)).toBe(true)
    expect(result.differences.map((f) => f.text)).toContain('Best videos lose viewers sooner.')
    expect(result.prompt).toContain('115%')
  })

  it('are compared with the rest on the things you decide', () => {
    expect(result.barelyShown?.count).toBe(10)
    expect(result.barelyShown?.findings.map((f) => f.text)).toContain(
      'Barely shown Shorts are more often posted in the morning (6 am–12 pm).'
    )
    expect(result.barelyShown?.findings.every((f) => f.about === 'choice')).toBe(true)
    expect(result.barelyShown?.findings[0]?.detail).toMatch(
      /^Barely shown: \d+ of 10\. The rest: \d+ of 20\.$/
    )
    expect(result.summary).toContain(
      '10 of your 30 Shorts got fewer than 50 views: YouTube barely showed them. Clearest ' +
        'difference from the rest: barely shown Shorts are more often posted in the morning (6 am–12 pm).'
    )
    expect(result.prompt).toContain('Barely shown (10 with under 50 views) vs. all the rest')
  })

  it('need a few on each side', () => {
    const few = analyzeVideos({
      videos: videos.slice(7),
      format: 'shorts',
      window: 'all',
      now: NOW,
      zone: 'UTC',
      channelTitle: 'Demo',
      scannedVideos: 23
    })
    expect(few.barelyShown).toBeNull()
    expect(few.summary).toContain(
      '3 of your 23 Shorts got fewer than 50 views: YouTube barely showed them.'
    )
  })
})

describe('posting-time heatmap', () => {
  // NOW is a Saturday. 9 Shorts went up on Saturdays at 7 pm and did well; 12 went up on
  // Tuesdays at 10 am, when an autopost rule posts, and did badly.
  const videos = [
    ...Array.from({ length: 9 }, (_, i) =>
      video(i, {
        publishedAt: new Date(Date.UTC(2026, 10, 21 - 7 * i, 19)).toISOString(),
        views: 5000 + i * 300
      })
    ),
    ...Array.from({ length: 12 }, (_, i) =>
      video(100 + i, {
        publishedAt: new Date(Date.UTC(2026, 10, 24 - 7 * i, 10)).toISOString(),
        views: 300 + i * 20
      })
    )
  ]
  const result = analyzeVideos({
    videos,
    format: 'shorts',
    window: 'all',
    now: NOW,
    zone: 'UTC',
    channelTitle: 'Demo',
    scannedVideos: 21,
    rules: [{ name: 'Daily', slots: ['10:30', 'bad'], weekdays: [2] }]
  })
  const heat = result.heatmap

  it('scores each weekday and 3-hour window', () => {
    expect(heat?.cells).toHaveLength(64)
    const saturdayEvening = heat?.cells.find((c) => c.weekday === 6 && c.block === 6)
    const tuesdayMorning = heat?.cells.find((c) => c.weekday === 2 && c.block === 3)
    expect(saturdayEvening?.count).toBe(9)
    expect(tuesdayMorning?.count).toBe(12)
    expect(saturdayEvening?.score).toBeGreaterThan(1.5)
    expect(tuesdayMorning?.score).toBeLessThan(1)
    expect(heat?.cells.filter((c) => c.count === 0).every((c) => c.score === null)).toBe(true)
    // Tuesday mornings don't beat typical, so they aren't a "best" window; the evening pooled
    // over every day is the same 9 Shorts as Saturday evening, so it ties and comes second.
    expect(heat?.best.map((c) => [c.weekday, c.block])).toEqual([
      [6, 6],
      [0, 6]
    ])
    expect(heat?.cells.find((c) => c.weekday === 0 && c.block === 3)?.count).toBe(12)
  })

  it('shows how an autopost rule’s windows have done', () => {
    expect(heat?.rules).toEqual([
      {
        name: 'Daily',
        cells: [{ weekday: 2, block: 3 }],
        count: 12,
        score: heat?.cells.find((c) => c.weekday === 2 && c.block === 3)?.score
      }
    ])
    expect(result.summary).toContainEqual(
      expect.stringMatching(
        /^Best posting window so far: Saturday 6–9 pm, [\d.]+× typical over 9 Shorts\. Your autopost rule "Daily" posts in windows that have done 0\.\d+×\.$/
      )
    )
    expect(result.prompt).toContain('## Posting windows')
    expect(result.prompt).toMatch(/- Saturday 6–9 pm: [\d.]+× \(9\)/)
    expect(result.prompt).toContain('Autopost rule "Daily" (posts in 1 of these windows each week)')
  })

  it('says nothing about windows with too few videos', () => {
    const few = analyzeVideos({
      videos: videos.slice(7),
      format: 'shorts',
      window: 'all',
      now: NOW,
      zone: 'UTC',
      channelTitle: 'Demo',
      scannedVideos: 14
    })
    expect(few.heatmap?.best.every((c) => c.count >= 3)).toBe(true)
    expect(few.summary.some((l) => l.startsWith('Best posting window'))).toBe(false)
  })
})
