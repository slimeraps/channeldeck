import { describe, expect, it } from 'vitest'
import { MIN_SLICE, SLICE_GAP, channelSlices, shareLabel } from './channelShare'

describe('shareLabel', () => {
  it('rounds to a whole percent', () => {
    expect(shareLabel(58, 100)).toBe('58%')
    expect(shareLabel(61200, 105300)).toBe('58%')
  })

  it('says <1% for a small but real share', () => {
    expect(shareLabel(3, 100000)).toBe('<1%')
  })

  it('is 0% with no views', () => {
    expect(shareLabel(0, 100)).toBe('0%')
    expect(shareLabel(0, 0)).toBe('0%')
  })
})

describe('channelSlices', () => {
  const entries = [
    { accountId: 1, views: 61200 },
    { accountId: 2, views: 31500 },
    { accountId: 3, views: 12600 }
  ]

  it('lays slices around the ring in order, with a gap after each', () => {
    const slices = channelSlices(entries, 105300)
    expect(slices.map((s) => s.accountId)).toEqual([1, 2, 3])
    expect(slices[0]?.start).toBe(0)
    for (let i = 1; i < slices.length; i++) {
      const prev = slices[i - 1]
      const cur = slices[i]
      expect(cur?.start).toBeCloseTo((prev?.start ?? 0) + (prev?.share ?? 0) * 100)
    }
    for (const s of slices) expect(s.length).toBeCloseTo(s.share * 100 - SLICE_GAP)
  })

  it('draws one full ring when only one channel has views', () => {
    const slices = channelSlices(
      [
        { accountId: 1, views: 100 },
        { accountId: 2, views: 0 }
      ],
      100
    )
    expect(slices[0]).toMatchObject({ start: 0, length: 100, share: 1 })
    expect(slices[1]).toMatchObject({ length: 0, share: 0 })
  })

  it('keeps a tiny share visible', () => {
    const slices = channelSlices(
      [
        { accountId: 1, views: 99997 },
        { accountId: 2, views: 3 }
      ],
      100000
    )
    expect(slices[1]?.length).toBe(MIN_SLICE)
  })

  it('draws nothing when there are no views', () => {
    const slices = channelSlices(
      [
        { accountId: 1, views: 0 },
        { accountId: 2, views: 0 }
      ],
      0
    )
    expect(slices.every((s) => s.length === 0 && s.share === 0)).toBe(true)
  })
})
