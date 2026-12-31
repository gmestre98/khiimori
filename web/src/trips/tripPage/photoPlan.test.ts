import { describe, expect, it } from 'vitest'
import {
  encodedBytes,
  estimateSize,
  fillOrder,
  formatSize,
  keepOrder,
  type PlannedPhoto,
} from './photoPlan'

// As the server sends them: a photo without a caption has no caption at all.
const photos = (n: number, size = 3_000): PlannedPhoto[] =>
  Array.from({ length: n }, () => ({ size_bytes: size }))

function perDay(days: number[], keep: number): number[] {
  const { picks } = fillOrder(days.map((n) => photos(n)))
  const kept = days.map(() => 0)
  picks.slice(0, keep).forEach((p) => kept[p.day]++)
  return kept
}

describe('photo plan', () => {
  it('trims the fullest days first, down to the next fullest, then together', () => {
    expect(perDay([30, 20, 8], 58)).toEqual([30, 20, 8])
    expect(perDay([30, 20, 8], 48)).toEqual([20, 20, 8])
    expect(perDay([30, 20, 8], 28)).toEqual([10, 10, 8])
  })

  it('keeps at least one photo on every day that has any', () => {
    const { minimum } = fillOrder([photos(5), [], photos(1)])
    expect(minimum).toBe(2)
    expect(perDay([5, 0, 1], minimum)).toEqual([1, 0, 1])
  })

  it('keeps captioned photos first, then covers the whole day', () => {
    const day = photos(9)
    day[4] = { ...day[4], caption: 'The gate' }
    const order = keepOrder(day)
    expect(order.slice(0, 3)).toEqual([4, 0, 8])
    expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
  })

  it('announces sizes: phone photos are capped, originals are not', () => {
    const days = [photos(10, 4_000_000)]
    expect(estimateSize(days, 'original', 0).full).toBe(10 * encodedBytes(4_000_000))
    const phone = estimateSize(days, 'phone', 1000)
    expect(phone.full).toBe(1000 + 10 * encodedBytes(400_000))
    expect(phone.smallest).toBe(1000 + encodedBytes(400_000))
    expect(phone.keptWithin(phone.full / 2 + 1000)).toBe(5)
    expect(phone.keptWithin(1)).toBe(1)
    expect(phone.keptWithin(Infinity)).toBe(10)
  })

  it('formats sizes', () => {
    expect(formatSize(6_240_000)).toBe('6.2 MB')
    expect(formatSize(133_400_000)).toBe('133 MB')
    expect(formatSize(1_330_000_000)).toBe('1.3 GB')
  })
})
