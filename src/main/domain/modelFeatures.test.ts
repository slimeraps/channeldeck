import { describe, expect, it } from 'vitest'
import { modelExportSchema } from '@shared/schemas/modelExport'
import { type InsightCandidate, rankVideos } from './insights'
import { buildModelExport, buildModelRow, titleShape } from './modelFeatures'

const NOW = new Date('2026-11-28T12:00:00.000Z')
const DAY = 86_400_000

/** Deterministic stand-in for the service's salted hash: 16 hex chars. */
function fakeHash(value: string): string {
  let h = 0
  for (const ch of value) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return h.toString(16).padStart(8, '0').repeat(2)
}

function candidate(i: number, overrides: Partial<InsightCandidate> = {}): InsightCandidate {
  return {
    videoId: `vid${i}`,
    title: `Clip number ${i}`,
    publishedAt: new Date(NOW.getTime() - (10 + i) * DAY).toISOString(),
    durationSec: 30,
    views: 1000 + i * 10,
    averageViewPercentage: 50,
    likes: 20,
    comments: 2,
    shares: 1,
    subscribersGained: 1,
    tagCount: 3,
    thumbnailUrl: 'https://example.invalid/thumb.jpg',
    postId: 'post-secret',
    source: 'autopost',
    game: 'Valorant',
    layout: 'blur',
    captions: true,
    inSeries: false,
    engagedViews: null,
    retention: null,
    traffic: null,
    clipViews: 120,
    clipAgeDays: 2,
    clipper: 'SomeClipper',
    isShort: true,
    ...overrides
  }
}

const baseArgs = {
  now: NOW,
  zone: 'America/New_York',
  channelId: 'UC-secret-channel-id',
  includeTitles: false,
  hashKey: fakeHash
}

function ranked(count = 14) {
  return rankVideos(
    Array.from({ length: count }, (_, i) => candidate(i)),
    'shorts',
    'all',
    NOW
  )
}

describe('titleShape', () => {
  it('flags number, emoji, question, caps word and hashtag', () => {
    expect(titleShape('WOW 3 kills? 🔥 #fyp')).toEqual({
      length: [...'WOW 3 kills? 🔥 #fyp'].length,
      hasNumber: true,
      hasEmoji: true,
      isQuestion: true,
      hasCapsWord: true,
      hasHashtag: true
    })
    expect(titleShape('plain title')).toMatchObject({
      hasNumber: false,
      hasEmoji: false,
      isQuestion: false,
      hasCapsWord: false,
      hasHashtag: false
    })
  })
})

describe('buildModelRow', () => {
  it('works out weekday, hour and block in the channel zone, not UTC', () => {
    // 2026-11-28 02:30 UTC is Friday 21:30 in New York (UTC-5): ISO weekday 5, hour 21, block 7.
    const v = ranked(1)[0]
    expect(v).toBeDefined()
    const row = buildModelRow(
      { ...(v as NonNullable<typeof v>), publishedAt: '2026-11-28T02:30:00.000Z' },
      'shorts',
      baseArgs
    )
    expect(row.features).toMatchObject({ weekday: 5, hour: 21, block: 7 })
  })

  it('throws on an invalid zone instead of writing a wrong time', () => {
    const v = ranked(1)[0] as NonNullable<ReturnType<typeof ranked>[number]>
    expect(() => buildModelRow(v, 'shorts', { ...baseArgs, zone: 'Not/AZone' })).toThrow()
  })
})

describe('buildModelExport', () => {
  it('produces a file that passes its own schema', () => {
    const file = buildModelExport({ ...baseArgs, parts: [{ format: 'shorts', ranked: ranked() }] })
    expect(file.rows).toHaveLength(14)
    expect(() => modelExportSchema.parse(file)).not.toThrow()
  })

  it('leaves out titles unless the channel opted in', () => {
    const off = buildModelExport({ ...baseArgs, parts: [{ format: 'shorts', ranked: ranked() }] })
    expect(off.channel.titlesIncluded).toBe(false)
    expect(off.rows.every((r) => r.titleData === undefined)).toBe(true)
    expect(JSON.stringify(off)).not.toContain('Clip number')

    const on = buildModelExport({
      ...baseArgs,
      includeTitles: true,
      parts: [{ format: 'shorts', ranked: ranked() }]
    })
    expect(on.channel.titlesIncluded).toBe(true)
    expect(on.rows.every((r) => r.titleData?.title.startsWith('Clip number'))).toBe(true)
    expect(() => modelExportSchema.parse(on)).not.toThrow()
  })

  it('never writes ids, names, urls or clipper names', () => {
    const json = JSON.stringify(
      buildModelExport({
        ...baseArgs,
        includeTitles: true,
        parts: [{ format: 'shorts', ranked: ranked() }]
      })
    )
    for (const secret of [
      'vid0',
      'UC-secret-channel-id',
      'post-secret',
      'SomeClipper',
      'example.invalid'
    ]) {
      expect(json).not.toContain(secret)
    }
  })

  it('writes a video that appears in two parts once', () => {
    const r = ranked()
    const file = buildModelExport({
      ...baseArgs,
      parts: [
        { format: 'shorts', ranked: r },
        { format: 'videos', ranked: r.slice(0, 3) }
      ]
    })
    expect(file.rows).toHaveLength(14)
  })

  it('is deterministic for the same input', () => {
    const a = buildModelExport({ ...baseArgs, parts: [{ format: 'shorts', ranked: ranked() }] })
    const b = buildModelExport({ ...baseArgs, parts: [{ format: 'shorts', ranked: ranked() }] })
    expect(a).toEqual(b)
  })

  it('rejects a file whose titles do not match its titlesIncluded flag', () => {
    const file = buildModelExport({
      ...baseArgs,
      includeTitles: true,
      parts: [{ format: 'shorts', ranked: ranked() }]
    })
    const tampered = { ...file, channel: { ...file.channel, titlesIncluded: false } }
    expect(modelExportSchema.safeParse(tampered).success).toBe(false)
  })

  it('rejects unknown fields so identifying data cannot slip in', () => {
    const file = buildModelExport({ ...baseArgs, parts: [{ format: 'shorts', ranked: ranked() }] })
    const tampered = { ...file, rows: [{ ...(file.rows[0] as object), videoId: 'vid0' }] }
    expect(modelExportSchema.safeParse(tampered).success).toBe(false)
  })
})
