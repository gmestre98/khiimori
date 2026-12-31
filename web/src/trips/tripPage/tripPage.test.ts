import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Day, Photo, PlanItem, Trip } from '../../lib/api'
import * as api from '../../lib/api'
import { buildTripPage, fileName } from './buildTripPage'
import { loadAllTrips, loadTripPage, type TripPageData } from './tripPageData'
import { dateRange, renderTripPage } from './tripPageHtml'

const trip: Trip = {
  id: 't1',
  owner_id: 'u1',
  name: 'Porto <b>& back</b>',
  destinations: ['Porto'],
  start_date: '2024-06-10',
  end_date: '2024-06-11',
  base_currency: 'EUR',
  cover: '',
  status: 'active',
  created_at: '',
  updated_at: '',
  is_current: false,
}

const item = (over: Partial<PlanItem>): PlanItem => ({
  id: 'i',
  trip_id: 't1',
  title: 'Item',
  sort_order: 0,
  status: 'planned',
  ...over,
})
const day = (n: number, over: Partial<Day> = {}): Day => ({
  id: `d${n}`,
  trip_id: 't1',
  date: `2024-06-1${n}`,
  index: n,
  notes: '',
  stays: [],
  plan_items: [],
  ...over,
})
// As the server sends it: no caption or thumbnail when there isn't one.
const photo = (id: string): Photo => ({
  id,
  journal_entry_id: 'j',
  storage_url: `https://photos.test/trips/t1/${id}`,
  size_bytes: 3000,
  created_at: '',
})
const data = (over: Partial<TripPageData> = {}): TripPageData => ({
  trip,
  days: [
    { day: day(0), voices: [], photos: [] },
    { day: day(1), voices: [], photos: [] },
  ],
  people: [],
  rollup: null,
  ...over,
})
const render = (d: TripPageData) =>
  renderTripPage([d], { fonts: [], photos: new Map(), images: new Set(), now: new Date() })
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html')

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('trip page', () => {
  it('writes text from the trip as text, never as markup', () => {
    const doc = parse(
      render(
        data({
          days: [
            {
              day: day(0, {
                title: '<img src=x onerror=alert(1)>',
                plan_items: [
                  item({
                    title: '</section><script>alert(1)</script>',
                    location: '"><script>x</script>',
                    link: 'javascript:alert(1)',
                  }),
                ],
              }),
              voices: [{ name: '', text: 'a\u0000b <script>bad()</script>' }],
              photos: [],
            },
          ],
        }),
      ),
    )
    expect(doc.querySelectorAll('script')).toHaveLength(1)
    expect(doc.querySelectorAll('[onerror]')).toHaveLength(0)
    expect(doc.querySelector('h1')?.textContent).toBe('Porto <b>& back</b>')
    expect(doc.querySelector('.diary')?.textContent).toContain('ab <script>bad()</script>')
    expect([...doc.links].every((a) => !a.href.startsWith('javascript:'))).toBe(true)
  })

  it('loads nothing from outside and jumps to every section', () => {
    const doc = parse(
      render(
        data({
          people: [
            {
              id: 'n1',
              trip_id: 't1',
              day_id: 'd1',
              body: 'Come back soon',
              author_name: 'Rosa',
              author_from: 'Pinhão',
              drawing_url: '',
              created_at: '',
            },
          ],
          rollup: {
            trip_total: 100,
            by_category: { Food: 100 },
            by_day: {},
            by_day_category: {},
            planned_trip_total: 200,
            planned_by_category: { Food: 200 },
            planned_by_day: {},
          },
        }),
      ),
    )
    expect(doc.querySelectorAll('link,script[src],img[src^="http"]')).toHaveLength(0)
    const targets = [...doc.querySelectorAll('nav a')].map((a) => a.getAttribute('href')!)
    expect(targets).toEqual(['#people', '#d1', '#d2', '#money'])
    targets.forEach((t) => expect(doc.querySelector(t)).not.toBeNull())
    expect(doc.querySelector('#people')?.textContent).toContain('Rosa, Pinhão')
    expect(doc.querySelector('#money')?.textContent).toContain('€100 spent, out of €200 planned.')
    expect(doc.querySelector('label[for="flip"]')).not.toBeNull()
  })

  it('shows prices only when asked to', () => {
    const days = [
      { day: day(0, { plan_items: [item({ title: 'Boat', cost: 25 })] }), voices: [], photos: [] },
    ]
    expect(render(data({ days }))).not.toContain('€25')
  })

  it('writes dates and file names people can read', () => {
    expect(dateRange('2026-06-10', '2026-06-14')).toBe('10–14 June 2026')
    expect(dateRange('2026-06-28', '2026-07-02')).toBe('28 June – 2 July 2026')
    expect(dateRange('2026-12-30', '2027-01-02')).toBe('30 December 2026 – 2 January 2027')
    expect(fileName('Japan: Spring/2026')).toBe('Japan Spring 2026.html')
    expect(fileName('...')).toBe('Trip.html')
  })
})

function textOf(file: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.readAsText(file)
  })
}

describe('all trips in one page', () => {
  const second: TripPageData = {
    ...data({ trip: { ...trip, id: 't2', name: 'Oslo' } }),
    group: 'Past',
  }
  const first: TripPageData = { ...data(), group: 'Past' }

  it('opens on a list, and every link leads to its own trip', () => {
    const doc = parse(
      renderTripPage([first, second], {
        fonts: [],
        photos: new Map(),
        images: new Set(['cover-t2']),
        now: new Date(),
        all: true,
      }),
    )
    const cards = [...doc.querySelectorAll('.list a')]
    expect(cards.map((a) => a.getAttribute('href'))).toEqual(['#t1', '#t2'])
    expect(cards[1].textContent).toContain('Oslo')
    expect([...doc.querySelectorAll('.list h2')].map((h) => h.textContent)).toEqual(['Past'])
    const ids = [...doc.querySelectorAll('[id]')].map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    doc.querySelectorAll('.trip').forEach((t, i) => {
      const [back, ...rest] = [...t.querySelectorAll('a[href^="#"]')]
      expect(back.getAttribute('href')).toBe(`#c${i + 1}`)
      expect(rest).toHaveLength(2)
      rest.forEach((a) => expect(t.querySelector(a.getAttribute('href')!)).not.toBeNull())
    })
  })

  it('reads the trips in the app’s order, tries again, and names the one that fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 })
    vi.spyOn(api, 'fetchJournalSettings').mockResolvedValue(api.DEFAULT_JOURNAL_SETTINGS)
    vi.spyOn(api, 'fetchSharingData').mockResolvedValue({ members: [], invitations: [] })
    vi.spyOn(api, 'fetchJournalEntry').mockRejectedValue(new api.JournalEntryNotFoundError())
    vi.spyOn(api, 'listPhotos').mockResolvedValue([])
    const fetchDay = vi.spyOn(api, 'fetchDay').mockResolvedValue(day(0))
    const opts = { photos: true, diary: true, prices: false, people: false }
    const trips = { current: [], upcoming: [second.trip], past: [first.trip] }
    const load = () => loadAllTrips(trips, opts, new AbortController().signal, () => {})

    fetchDay.mockRejectedValueOnce(new Error('blip'))
    expect((await load()).map((t) => [t.trip.name, t.group])).toEqual([
      ['Oslo', 'Upcoming'],
      [trip.name, 'Past'],
    ])
    fetchDay.mockRejectedValue(new Error('API returned HTTP 500'))
    await expect(load()).rejects.toThrow('Oslo: API returned HTTP 500')
    vi.useRealTimers()
  })
})

describe('building the file', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('photos.test')) return new Response('', { status: 404 })
        if (url.endsWith('expired')) return new Response('', { status: 403 })
        // jsdom's own Blob: Node's can't be read by its FileReader.
        const blob = new Blob([new Uint8Array(30_000)], { type: 'image/png' })
        return { ok: true, status: 200, blob: async () => blob }
      }),
    )
  })
  const build = (d: TripPageData, limit = Infinity) =>
    buildTripPage([d], { quality: 'original', limit, signal: new AbortController().signal })
  const withPhotos = (...ids: string[][]) =>
    data({
      days: ids.map((list, i) => ({ day: day(i), voices: [], photos: list.map((p) => photo(p)) })),
    })

  it('puts every photo inside the file', async () => {
    const built = await build(withPhotos(['a', 'b'], ['c']))
    expect(built).toMatchObject({ photosIn: 3, photosTotal: 3, failed: 0 })
    const doc = parse(await textOf(built.file))
    const srcs = [...doc.querySelectorAll('.photos img')].map((i) => i.getAttribute('src')!)
    expect(srcs).toHaveLength(3)
    srcs.forEach((s) => expect(s).toMatch(/^data:image\/png;base64,/))
    // Each opens full screen and closes again through links that exist.
    const links = [...doc.querySelectorAll('.photos a')].map((a) => a.getAttribute('href')!)
    expect(links).toEqual(['#p1-0', '#s1-0', '#p1-1', '#s1-1', '#p2-0', '#s2-0'])
    links.forEach((l) => expect(doc.querySelector(l)).not.toBeNull())
  })

  it('stays under the limit, trims the fullest day and says so', async () => {
    const all = await build(withPhotos(['a', 'b', 'c', 'd'], ['e']))
    const limit = all.file.size - 50_000
    const built = await build(withPhotos(['a', 'b', 'c', 'd'], ['e']), limit)
    expect(built.file.size).toBeLessThanOrEqual(limit)
    expect(built).toMatchObject({ photosIn: 3, photosTotal: 5 })
    const doc = parse(await textOf(built.file))
    expect(doc.querySelectorAll('#d2 .photos img')).toHaveLength(1)
    expect(doc.querySelector('#d1 .count')?.textContent).toBe('2 of 4 photos')
  })

  it('puts the cover in, loaded from the app with the session', async () => {
    const jpeg = new Blob([new Uint8Array(10)], { type: 'image/jpeg' })
    const html = new Blob(['<!doctype html>'], { type: 'text/html' })
    const cover = '/trips/t1/cover/0123456789ab'
    // Like Hosting: any address it doesn't know gets the app's page.
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const known = url === api.apiUrl(cover) && init?.credentials === 'include'
      return { ok: true, status: 200, blob: async () => (known ? jpeg : html) }
    })
    vi.stubGlobal('fetch', fetcher)
    const src = async (cover_url: string) => {
      const built = await build(data({ trip: { ...trip, cover: 'gs://b/c', cover_url } }))
      const doc = parse(await textOf(built.file))
      const css = doc.querySelector('style')!.textContent!
      return [/\.cover-1\{background-image:url\((.{23})/.exec(css)?.[1], built.failed]
    }
    expect(await src(cover)).toEqual(['data:image/jpeg;base64,', 0])
    // Never a page passed off as a picture: the drawn scene instead.
    expect(await src('/trips/t1/cover/gone')).toEqual([undefined, 1])
  })

  it('shares the size out over the days of every trip', async () => {
    const signal = new AbortController().signal
    const a = withPhotos(['a', 'b', 'c', 'd'])
    const b = { ...withPhotos(['e']), trip: { ...trip, id: 't2' } }
    b.days[0].day = day(1)
    const make = (limit: number) =>
      buildTripPage([a, b], { quality: 'original', limit, signal, all: true })
    const everything = await make(Infinity)
    expect(everything.file.name).toBe('My trips.html')
    const built = await make(everything.file.size - 50_000)
    expect(built).toMatchObject({ photosIn: 3, photosTotal: 5 })
    const doc = parse(await textOf(built.file))
    expect(doc.querySelectorAll('#t1 .photos img')).toHaveLength(2)
    expect(doc.querySelectorAll('#t2 .photos img')).toHaveLength(1)
  })

  it('gets a new link when one has run out', async () => {
    vi.spyOn(api, 'listOtherEntries').mockResolvedValue([])
    vi.spyOn(api, 'listPhotos').mockResolvedValue([photo('a')])
    const d = withPhotos(['a'])
    d.days[0].photos[0].storage_url = 'https://photos.test/trips/t1/expired'
    expect(await build(d)).toMatchObject({ photosIn: 1, failed: 0 })
  })

  it('counts photos that can’t be downloaded', async () => {
    vi.spyOn(api, 'listOtherEntries').mockResolvedValue([])
    vi.spyOn(api, 'listPhotos').mockResolvedValue([])
    const d = withPhotos(['a', 'b'])
    d.days[0].photos[0].storage_url = 'https://photos.test/trips/t1/expired'
    expect(await build(d)).toMatchObject({ photosIn: 1, failed: 1 })
  })
})

describe('reading the trip', () => {
  it('fails rather than leaving out a day it could not read', async () => {
    vi.spyOn(api, 'fetchJournalSettings').mockResolvedValue(api.DEFAULT_JOURNAL_SETTINGS)
    vi.spyOn(api, 'fetchSharingData').mockResolvedValue({ members: [], invitations: [] })
    vi.spyOn(api, 'fetchDay').mockResolvedValue(day(0))
    vi.spyOn(api, 'listPhotos').mockResolvedValue([])
    const entry = vi.spyOn(api, 'fetchJournalEntry')
    const opts = { photos: true, diary: true, prices: false, people: false }
    const signal = new AbortController().signal

    entry.mockRejectedValue(new api.JournalEntryNotFoundError())
    expect((await loadTripPage(trip, opts, signal)).days).toHaveLength(2)

    entry.mockRejectedValue(new Error('API returned HTTP 500'))
    await expect(loadTripPage(trip, opts, signal)).rejects.toThrow('500')
  })
})
