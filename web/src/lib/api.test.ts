import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apiFetch,
  setUnauthorizedHandler,
  reorderPlanItems,
  movePlanItem,
  promotePlanItem,
  demotePlanItem,
  setPlanItemStatus,
  staticMapUrl,
  fetchDayRoute,
  geocodeLocation,
  fetchAutocomplete,
  exportTripToGoogleDoc,
  DriveActionRequiredError,
  UnauthorizedError,
} from './api'

afterEach(() => {
  setUnauthorizedHandler(null)
  vi.restoreAllMocks()
})

describe('apiFetch 401 interceptor', () => {
  it('sends credentials and invokes the unauthorized handler on 401', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 401 }))

    await apiFetch('/me')

    expect(onUnauthorized).toHaveBeenCalledOnce()
    expect(fetchSpy.mock.calls[0][1]?.credentials).toBe('include')
  })

  it('does not invoke the handler on a 2xx response', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))

    await apiFetch('/me')

    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('does not invoke the handler on a non-401 error response', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 500 }))

    await apiFetch('/me')

    expect(onUnauthorized).not.toHaveBeenCalled()
  })
})

describe('reorderPlanItems', () => {
  it('posts day_id and item_ids to the reorder endpoint', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }))

    await reorderPlanItems('trip-1', 'day-1', ['a', 'b', 'c'])

    expect(spy).toHaveBeenCalledOnce()
    const [url, init] = spy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/trips/trip-1/plan-items/reorder')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ day_id: 'day-1', item_ids: ['a', 'b', 'c'] })
  })

  it('throws UnauthorizedError on 401', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 401 }))
    await expect(reorderPlanItems('trip-1', 'day-1', [])).rejects.toMatchObject({
      name: 'UnauthorizedError',
    })
  })
})

describe('movePlanItem', () => {
  it('posts day_id to the move endpoint', async () => {
    const item = { id: 'item-1', trip_id: 'trip-1', title: 'T', sort_order: 0, status: 'planned' }
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(item), { status: 200 }))

    await movePlanItem('trip-1', 'item-1', 'day-2')

    const [url, init] = spy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/trips/trip-1/plan-items/item-1/move')
    expect(JSON.parse(init.body as string)).toEqual({ day_id: 'day-2' })
  })
})

describe('promotePlanItem', () => {
  it('posts day_id to the promote endpoint', async () => {
    const item = { id: 'item-1', trip_id: 'trip-1', title: 'T', sort_order: 0, status: 'planned' }
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(item), { status: 200 }))

    await promotePlanItem('trip-1', 'item-1', 'day-1')

    const [url, init] = spy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/trips/trip-1/plan-items/item-1/promote')
    expect(JSON.parse(init.body as string)).toEqual({ day_id: 'day-1' })
  })
})

describe('demotePlanItem', () => {
  it('posts to the demote endpoint', async () => {
    const item = { id: 'item-1', trip_id: 'trip-1', title: 'T', sort_order: 0, status: 'planned' }
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(item), { status: 200 }))

    await demotePlanItem('trip-1', 'item-1')

    const [url, init] = spy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/trips/trip-1/plan-items/item-1/demote')
    expect(init.method).toBe('POST')
  })
})

describe('setPlanItemStatus', () => {
  it('posts the status to the status endpoint', async () => {
    const item = { id: 'item-1', trip_id: 'trip-1', title: 'T', sort_order: 0, status: 'done' }
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(item), { status: 200 }))

    await setPlanItemStatus('trip-1', 'item-1', 'done')

    const [url, init] = spy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/trips/trip-1/plan-items/item-1/status')
    expect(JSON.parse(init.body as string)).toEqual({ status: 'done' })
  })
})

// --- M07.3 S2: staticMapUrl pins in itinerary order with accent colour -------

describe('staticMapUrl', () => {
  it('returns null for empty waypoints', () => {
    expect(staticMapUrl([])).toBeNull()
  })

  it('includes accent colour in every marker param', () => {
    const url = staticMapUrl([{ lat: 48.8566, lng: 2.3522 }])
    expect(url).not.toBeNull()
    // URLSearchParams encodes colons; decode before asserting (PRD §5.10)
    expect(decodeURIComponent(url!)).toContain('color:')
  })

  it('preserves itinerary order: waypoints appear in the same order as the input', () => {
    const wps = [
      { lat: 1.0, lng: 2.0 },
      { lat: 3.0, lng: 4.0 },
      { lat: 5.0, lng: 6.0 },
    ]
    const url = staticMapUrl(wps)!
    const params = new URLSearchParams(url.split('?')[1])
    const markers = params.getAll('markers')
    expect(markers[0]).toContain('1,2')
    expect(markers[1]).toContain('3,4')
    expect(markers[2]).toContain('5,6')
  })

  it('adds a path for route when there are multiple waypoints', () => {
    const wps = [
      { lat: 1.0, lng: 2.0 },
      { lat: 3.0, lng: 4.0 },
    ]
    const url = staticMapUrl(wps)!
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.getAll('path').length).toBeGreaterThan(0)
  })

  it('does not add a path for a single waypoint', () => {
    const url = staticMapUrl([{ lat: 1.0, lng: 2.0 }])!
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.getAll('path')).toHaveLength(0)
  })

  // S3: indicative route styling — route polyline carries weight and colour.
  it('route path carries weight and colour style prefix', () => {
    const wps = [
      { lat: 1.0, lng: 2.0 },
      { lat: 3.0, lng: 4.0 },
    ]
    const url = staticMapUrl(wps)!
    const decoded = decodeURIComponent(url)
    expect(decoded).toContain('weight:')
    expect(decoded).toContain('color:')
  })
})

describe('fetchDayRoute', () => {
  it('posts locations and returns waypoints', async () => {
    const payload = { waypoints: [{ lat: 48.8566, lng: 2.3522 }] }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(payload), { status: 200 }),
    )

    const res = await fetchDayRoute(['Paris, France'])
    expect(res.waypoints).toHaveLength(1)
    expect(res.waypoints[0]?.lat).toBeCloseTo(48.8566)
  })

  it('preserves positional null slots for unresolvable stops', async () => {
    // Server returns one slot per input, null where a middle stop didn't resolve.
    const payload = {
      waypoints: [{ lat: 48.8566, lng: 2.3522 }, null, { lat: 45.764, lng: 4.8357 }],
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(payload), { status: 200 }),
    )

    const res = await fetchDayRoute(['Paris', 'nowhere', 'Lyon'])
    expect(res.waypoints).toHaveLength(3)
    expect(res.waypoints[1]).toBeNull()
    expect(res.waypoints[2]?.lat).toBeCloseTo(45.764)
  })

  it('throws UnauthorizedError on 401', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 401 }))
    await expect(fetchDayRoute(['Paris'])).rejects.toBeInstanceOf(UnauthorizedError)
  })
})

describe('geocodeLocation', () => {
  it('returns coordinates when the location resolves', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ lat: 48.8606, lng: 2.3376 }), { status: 200 }),
      )

    const coords = await geocodeLocation('Louvre, Paris')
    expect(coords).not.toBeNull()
    expect(coords?.lat).toBeCloseTo(48.8606)
    // The location is URL-encoded into the query string.
    expect(spy.mock.calls[0][0]).toContain('location=Louvre%2C%20Paris')
  })

  it('returns null when the location is not found (404)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('location not found', { status: 404 }),
    )
    await expect(geocodeLocation('Nowheresville')).resolves.toBeNull()
  })

  it('throws on a transient failure so callers can distinguish it from "not found"', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 502 }))
    await expect(geocodeLocation('Paris')).rejects.toThrow()
  })

  it('throws UnauthorizedError on 401', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 401 }))
    await expect(geocodeLocation('Paris')).rejects.toBeInstanceOf(UnauthorizedError)
  })
})

describe('fetchAutocomplete', () => {
  it('returns the suggestions list and encodes the input', async () => {
    const payload = {
      suggestions: [
        { description: 'Louvre Museum, Paris, France', place_id: 'abc' },
        { description: 'Louvre-Rivoli, Paris, France', place_id: 'def' },
      ],
    }
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }))

    const got = await fetchAutocomplete('lou vre')
    expect(got).toHaveLength(2)
    expect(got[0].description).toBe('Louvre Museum, Paris, France')
    expect(spy.mock.calls[0][0]).toContain('input=lou%20vre')
  })

  it('returns an empty array when the response has no suggestions', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    await expect(fetchAutocomplete('x')).resolves.toEqual([])
  })

  it('throws UnauthorizedError on 401', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 401 }))
    await expect(fetchAutocomplete('lou')).rejects.toBeInstanceOf(UnauthorizedError)
  })
})

describe('exportTripToGoogleDoc', () => {
  const result = { doc_url: 'd', folder_url: 'f', exported_at: 'x' }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
  const running = () => json(202, { status: 'running', since: '2026-01-01T00:00:00.5Z' })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps asking while the export is still running', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(running())
      .mockResolvedValueOnce(running())
      .mockResolvedValueOnce(json(200, result))

    const done = expect(exportTripToGoogleDoc('t1')).resolves.toEqual(result)
    await vi.runAllTimersAsync()
    await done

    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[0][1]?.method).toBe('POST')
    // Polls never start another export.
    expect(fetchSpy.mock.calls[1][1]?.method).toBeUndefined()
    expect(String(fetchSpy.mock.calls[1][0])).toContain(
      '/trips/t1/export/google-doc?since=2026-01-01T00%3A00%3A00.5Z',
    )
  })

  it('survives a dropped connection and a gateway timeout while waiting', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(running())
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response('', { status: 504 }))
      .mockResolvedValueOnce(json(200, result))

    const done = expect(exportTripToGoogleDoc('t1')).resolves.toEqual(result)
    await vi.runAllTimersAsync()
    await done
  })

  it('gives up after repeated connection failures', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(running())
      .mockRejectedValue(new TypeError('network'))

    const done = expect(exportTripToGoogleDoc('t1')).rejects.toThrow('network')
    await vi.runAllTimersAsync()
    await done
    expect(fetchSpy).toHaveBeenCalledTimes(6)
  })

  it('pauses between answers that come back at once, and gives up in the end', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => running())

    const done = expect(exportTripToGoogleDoc('t1')).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(10_000)
    // The POST, the first poll, then one poll every 2 seconds.
    expect(fetchSpy).toHaveBeenCalledTimes(7)
    await vi.runAllTimersAsync()
    await done
  })

  it('asks once more after the phone slept past the limit', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(running())
      .mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 60 * 60_000)
        throw new TypeError('network')
      })
      .mockResolvedValueOnce(json(200, result))

    const done = expect(exportTripToGoogleDoc('t1')).resolves.toEqual(result)
    await vi.runAllTimersAsync()
    await done
  })

  it('reports a failure that surfaces while waiting', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(running())
      .mockResolvedValueOnce(json(409, { error: { code: 'drive_reconnect_required' } }))

    await expect(exportTripToGoogleDoc('t1')).rejects.toBeInstanceOf(DriveActionRequiredError)
  })
})
