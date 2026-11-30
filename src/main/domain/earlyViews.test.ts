import { describe, expect, it } from 'vitest'
import {
  ageHours,
  dueMilestones,
  earlyVerdict,
  milestoneDeadlineHours,
  publicSince,
  TRACK_HOURS
} from './earlyViews'

describe('dueMilestones', () => {
  it('saves a milestone once it is reached, while it is still close enough', () => {
    expect(dueMilestones(0.9, new Set())).toEqual([])
    expect(dueMilestones(1.2, new Set())).toEqual([1])
    expect(dueMilestones(1.2, new Set([1]))).toEqual([])
    expect(dueMilestones(24.5, new Set([1, 3]))).toEqual([24])
  })

  it('skips a milestone the Mac slept through instead of saving it late', () => {
    expect(milestoneDeadlineHours(1)).toBe(1.75)
    expect(dueMilestones(2, new Set())).toEqual([])
    expect(dueMilestones(20, new Set())).toEqual([])
    expect(dueMilestones(170, new Set())).toEqual([168])
    expect(TRACK_HOURS).toBe(210.5)
  })
})

describe('publicSince', () => {
  it('uses the later of YouTube’s time and the post’s publish time', () => {
    expect(publicSince('2026-11-20T10:00:00Z', null)).toBe('2026-11-20T10:00:00Z')
    expect(publicSince('2026-11-20T10:00:00Z', '2026-11-20T17:00:00.000Z')).toBe(
      '2026-11-20T17:00:00.000Z'
    )
    expect(publicSince('2026-11-20T10:00:00Z', '2026-11-19T17:00:00.000Z')).toBe(
      '2026-11-20T10:00:00.000Z'
    )
    expect(ageHours('2026-11-20T10:00:00Z', new Date('2026-11-20T13:30:00Z'))).toBe(3.5)
  })
})

const P = '2026-11-20T10:00:00.000Z'

describe('earlyVerdict', () => {
  const peers = [100, 120, 80, 90, 110] // typical 100

  it('compares with the middle of earlier uploads at the same milestone', () => {
    expect(earlyVerdict(P, 24, 250, peers)).toEqual({
      publishedAtUtc: P,
      milestoneHours: 24,
      views: 250,
      typicalViews: 100,
      peers: 5,
      ratio: 2.5,
      verdict: 'taking_off'
    })
    expect(earlyVerdict(P, 24, 200, peers).verdict).toBe('taking_off')
    expect(earlyVerdict(P, 24, 60, peers).verdict).toBe('typical')
    expect(earlyVerdict(P, 24, 39, peers).verdict).toBe('slow')
    expect(earlyVerdict(P, 24, 0, [0, 0, 0, 0, 0]).verdict).toBe('slow')
  })

  it('learns first when there are too few earlier uploads', () => {
    expect(earlyVerdict(P, 1, 40, [10, 20])).toEqual({
      publishedAtUtc: P,
      milestoneHours: 1,
      views: 40,
      typicalViews: null,
      peers: 2,
      ratio: null,
      verdict: 'learning'
    })
  })
})
