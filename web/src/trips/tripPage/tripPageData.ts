import {
  JournalEntryNotFoundError,
  datesInRange,
  fetchBudgetRollup,
  fetchDay,
  fetchJournalEntry,
  fetchJournalSettings,
  fetchSharingData,
  listOtherEntries,
  listPeople,
  listPhotos,
  type BudgetRollup,
  type Day,
  type PeopleNote,
  type Photo,
  UnauthorizedError,
  type Trip,
  type TripsResponse,
} from '../../lib/api'

// What to put in the page.
export interface TripPageOptions {
  photos: boolean
  diary: boolean
  prices: boolean
  people: boolean
}

// PageVoice is one person's text on a day; name is '' when the trip keeps one
// shared journal, so there is nobody to tell apart.
export interface PageVoice {
  name: string
  text: string
}

export interface PageDay {
  day: Day
  voices: PageVoice[]
  photos: Photo[]
}

export interface TripPageData {
  trip: Trip
  days: PageDay[]
  people: PeopleNote[]
  rollup: BudgetRollup | null
  // The heading the trip goes under on the page with all trips.
  group?: string
}

// How many days are read at a time.
const DAYS_AT_ONCE = 4

// RETRY_AFTER_MS are the waits before trying a read again. Every trip together
// is hundreds of reads: one dropped request shouldn't lose the whole export.
const RETRY_AFTER_MS = [500, 2000]

async function retrying<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (const wait of RETRY_AFTER_MS) {
    try {
      return await read()
    } catch (err) {
      signal.throwIfAborted()
      if (err instanceof UnauthorizedError) throw err
      await new Promise((resolve) => setTimeout(resolve, wait))
      signal.throwIfAborted()
    }
  }
  return read()
}

// loadDayPhotos lists the photos of a day you can see: yours, then the others'.
// Also used to get fresh links when the first ones run out during a long export.
export async function loadDayPhotos(
  tripId: string,
  dayId: string,
  withOthers: boolean,
  signal: AbortSignal,
): Promise<Photo[]> {
  const [own, others] = await Promise.all([
    listPhotos(tripId, dayId, signal),
    withOthers ? listOtherEntries(tripId, dayId, signal) : [],
  ])
  return [...own, ...others.flatMap((v) => v.photos)]
}

// loadTripPage reads the whole trip from the server. Unlike the journal screens
// it doesn't fall back to what the phone has kept: if a part can't be read the
// export fails, rather than quietly producing a page with days missing.
export async function loadTripPage(
  trip: Trip,
  opts: TripPageOptions,
  signal: AbortSignal,
): Promise<TripPageData> {
  const [settings, sharing, rollup, people] = await retrying(
    () =>
      Promise.all([
        fetchJournalSettings(trip.id, signal),
        fetchSharingData(trip.id, signal),
        opts.prices ? fetchBudgetRollup(trip.id, signal) : null,
        opts.people ? listPeople(trip.id, signal) : [],
      ]),
    signal,
  )
  const split = settings.mode === 'each' || settings.has_own_entries
  const nameOf = (ownerId: string): string => {
    if (!split) return ''
    if (ownerId === '') return 'Together'
    const name = sharing.members.find((m) => m.user_id === ownerId)?.name?.trim()
    return name ? name.split(/\s+/)[0] : 'Someone'
  }

  async function loadDay(date: string): Promise<PageDay> {
    const day = await fetchDay(trip.id, date, signal)
    const [own, others, ownPhotos] = await Promise.all([
      fetchJournalEntry(trip.id, day.id, signal).catch((err: unknown) => {
        if (err instanceof JournalEntryNotFoundError) return null
        throw err
      }),
      split ? listOtherEntries(trip.id, day.id, signal) : [],
      opts.photos ? listPhotos(trip.id, day.id, signal) : [],
    ])
    const entries = [...(own ? [{ owner: own.owner_id ?? '', text: own.body }] : [])]
    for (const v of others) entries.push({ owner: v.owner_id, text: v.body })
    return {
      day,
      voices: opts.diary
        ? entries
            .filter((e) => e.text.trim() !== '')
            .map((e) => ({ name: nameOf(e.owner), text: e.text }))
        : [],
      photos: opts.photos ? [...ownPhotos, ...others.flatMap((v) => v.photos)] : [],
    }
  }

  const dates = datesInRange(trip.start_date, trip.end_date)
  const days: PageDay[] = new Array(dates.length)
  let next = 0
  const worker = async () => {
    while (next < dates.length) {
      const i = next++
      days[i] = await retrying(() => loadDay(dates[i]), signal)
    }
  }
  await Promise.all(Array.from({ length: Math.min(DAYS_AT_ONCE, dates.length) }, worker))
  return { trip, days, people, rollup }
}

// loadAllTrips reads every trip, one after the other, in the order the app lists
// them. As with one trip, it fails rather than leave a trip out.
export async function loadAllTrips(
  trips: TripsResponse,
  opts: TripPageOptions,
  signal: AbortSignal,
  onTrip: (n: number, total: number) => void,
): Promise<TripPageData[]> {
  const list = [
    ...(trips.current ?? []).map((trip) => ({ trip, group: 'Current' })),
    ...(trips.upcoming ?? []).map((trip) => ({ trip, group: 'Upcoming' })),
    ...(trips.past ?? []).map((trip) => ({ trip, group: 'Past' })),
  ]
  const books: TripPageData[] = []
  for (const { trip, group } of list) {
    onTrip(books.length + 1, list.length)
    try {
      books.push({ ...(await loadTripPage(trip, opts, signal)), group })
    } catch (err) {
      if (signal.aborted || err instanceof UnauthorizedError) throw err
      throw new Error(`${trip.name}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      })
    }
  }
  return books
}
