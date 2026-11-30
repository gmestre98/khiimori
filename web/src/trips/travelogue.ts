import { useEffect, useState } from 'react'
import {
  JournalEntryNotFoundError,
  UnauthorizedError,
  datesInRange,
  fetchDay,
  fetchJournalEntry,
  listPhotos,
  type Day,
  type Photo,
  type Trip,
} from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { readCache, writeCache } from '../lib/resourceCache'
import { reconcilePhotos } from '../journal/photoList'

// DaySummary is everything the travelogue needs for one day: the resolved day
// (for "what happened") plus the entry body and its photos.
export interface DaySummary {
  date: string
  index: number
  dayId: string
  day: Day
  hasEntry: boolean
  body: string
  photos: Photo[]
}

// loadDaySummary resolves one day and, if it has a journal entry, its fields and
// photos. A missing entry (404) is normal — it yields an empty summary. Photo
// listing failures fold into an empty photo list rather than failing the day.
async function loadDaySummary(
  tripId: string,
  date: string,
  index: number,
  signal: AbortSignal,
): Promise<DaySummary> {
  const day = await orOnPhone(fetchDay(tripId, date, signal), cacheKeys.day(tripId, date))
  const base: DaySummary = {
    date,
    index,
    dayId: day.id,
    day,
    hasEntry: false,
    body: '',
    photos: [],
  }
  try {
    const entry = await orOnPhone(
      fetchJournalEntry(tripId, day.id, signal),
      cacheKeys.journal(tripId, day.id),
    )
    // Reuse the phone's photo objects where nothing changed, so the links (and
    // the <img> srcs) stay the same and photos don't load again. Without a
    // connection, the phone's list is shown as it is.
    const key = cacheKeys.photos(tripId, day.id)
    const onPhone = await readCache<Photo[]>(key).catch(() => undefined)
    let photos: Photo[] = onPhone?.data ?? []
    try {
      const fresh = await listPhotos(tripId, day.id, signal)
      photos = await reconcilePhotos(onPhone?.data, fresh)
      if (photos !== onPhone?.data) void writeCache(key, photos)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err
      if (err instanceof UnauthorizedError) throw err
      // offline or unreachable: keep the phone's list
    }
    return { ...base, hasEntry: true, body: entry.body, photos }
  } catch (err) {
    if (err instanceof JournalEntryNotFoundError) return base
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    if (err instanceof UnauthorizedError) throw err
    // The entry couldn't be reached and the phone has none kept (e.g. offline):
    // show the day as unwritten rather than failing the whole travelogue.
    return base
  }
}

// orOnPhone returns the server's answer, or — when it can't be reached (no
// connection) — the copy kept on the phone under key. Aborts, sign-outs and
// "no entry" (404) pass through unchanged, as does a failure with nothing kept.
async function orOnPhone<T>(request: Promise<T>, key: string): Promise<T> {
  try {
    return await request
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    if (err instanceof UnauthorizedError || err instanceof JournalEntryNotFoundError) throw err
    const kept = await readCache<T>(key).catch(() => undefined)
    if (kept) return kept.data
    throw err
  }
}

// hasContent is true when a day has anything worth showing in the travelogue —
// text or photos.
export function hasContent(s: DaySummary): boolean {
  return s.body.trim() !== '' || s.photos.length > 0
}

// useTravelogue loads every day's journal summary once.
export function useTravelogue(trip: Trip) {
  const [summaries, setSummaries] = useState<DaySummary[] | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const dates = datesInRange(trip.start_date, trip.end_date)
    Promise.all(dates.map((d, i) => loadDaySummary(trip.id, d, i, controller.signal)))
      .then((loaded) => {
        if (controller.signal.aborted) return
        setSummaries(loaded)
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return
        if (err instanceof UnauthorizedError) return
        setError(true)
      })
    return () => controller.abort()
  }, [trip.id, trip.start_date, trip.end_date])
  return { summaries, error }
}
