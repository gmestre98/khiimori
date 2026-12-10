import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import * as api from '../lib/api'
import type { Day, Trip } from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { writeCache } from '../lib/resourceCache'
import { useTravelogue } from './travelogue'

vi.mock('../lib/api', async (orig) => {
  const actual = await orig<typeof import('../lib/api')>()
  return { ...actual, fetchDay: vi.fn(), fetchJournalEntry: vi.fn(), listPhotos: vi.fn() }
})

const trip = {
  id: 'trip-tv',
  start_date: '2026-06-01',
  end_date: '2026-06-08',
} as Trip

const dayOf = (date: string, i: number): Day => ({
  id: `d${i}`,
  trip_id: 'trip-tv',
  date,
  index: i,
  notes: '',
  stays: [],
  plan_items: [],
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('useTravelogue', () => {
  it('fetches a few days at a time, not every day at once', async () => {
    let inFlight = 0
    let peak = 0
    vi.mocked(api.fetchDay).mockImplementation(async (_t, date) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 10))
      inFlight--
      return dayOf(date, Number(date.slice(-2)))
    })
    vi.mocked(api.fetchJournalEntry).mockRejectedValue(new api.JournalEntryNotFoundError())
    const { result } = renderHook(() => useTravelogue(trip))
    await waitFor(() => expect(result.current.summaries).toHaveLength(8))
    expect(api.fetchDay).toHaveBeenCalledTimes(8)
    expect(peak).toBeLessThanOrEqual(3)
  })

  it('shows what the phone has kept before the server answers', async () => {
    const dates = api.datesInRange(trip.start_date, trip.end_date)
    await Promise.all(dates.map((d, i) => writeCache(cacheKeys.day(trip.id, d), dayOf(d, i))))
    await writeCache(cacheKeys.journal(trip.id, 'd0'), { body: 'Kept on the phone.' })
    vi.mocked(api.fetchDay).mockImplementation(() => new Promise(() => {}))
    const { result } = renderHook(() => useTravelogue(trip))
    await waitFor(() => expect(result.current.summaries).toHaveLength(8))
    expect(result.current.summaries?.[0].body).toBe('Kept on the phone.')
  })
})
