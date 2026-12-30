import { useEffect, useState } from 'react'
import {
  JournalEntryNotFoundError,
  UnauthorizedError,
  datesInRange,
  fetchDay,
  fetchJournalEntry,
  listOtherEntries,
  listPhotos,
  type Day,
  type JournalVoice,
  type Photo,
  type Trip,
} from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { readCache, writeCache } from '../lib/resourceCache'
import { keepNewest } from '../journal/journalQueue'
import { reconcilePhotos } from '../journal/photoList'

// DaySummary is everything the travelogue needs for one day: the resolved day
// (for "what happened") plus the entry body and its photos.
export interface DaySummary {
  date: string
  index: number
  dayId: string
  day: Day
  hasEntry: boolean
  // Your entry: the one you edit (the shared one, or your own with a journal each).
  body: string
  photos: Photo[]
  // The day's other entries you can read, when the journal has more than one
  // voice (a journal each, now or before): the shared one and each person's.
  others: JournalVoice[]
}

// loadDaySummary resolves one day and, if it has a journal entry, its fields and
// photos. A missing entry (404) is normal — it yields an empty summary. Photo
// listing failures fold into an empty photo list rather than failing the day.
async function loadDaySummary(
  tripId: string,
  date: string,
  index: number,
  signal: AbortSignal,
  withOthers: boolean,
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
    others: withOthers ? await loadOthers(tripId, day.id, signal) : [],
  }
  try {
    const entry = await orOnPhone(
      fetchJournalEntry(tripId, day.id, signal).then((e) => keepNewest(tripId, day.id, e)),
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

// loadOthers fetches the day's other entries, kept on the phone for offline
// reading; with neither, none.
async function loadOthers(
  tripId: string,
  dayId: string,
  signal: AbortSignal,
): Promise<JournalVoice[]> {
  const key = cacheKeys.journalOthers(tripId, dayId)
  try {
    const fresh = await orOnPhone(listOtherEntries(tripId, dayId, signal), key)
    void writeCache(key, fresh)
    return fresh
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    if (err instanceof UnauthorizedError) throw err
    return []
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
  return (
    s.body.trim() !== '' ||
    s.photos.length > 0 ||
    s.others.some((v) => v.body.trim() !== '' || v.photos.length > 0)
  )
}

// savedSummary builds a day's summary from the copies kept on the phone only
// (no network), or null when the day itself isn't kept.
async function savedSummary(
  tripId: string,
  date: string,
  index: number,
  withOthers: boolean,
): Promise<DaySummary | null> {
  const day = await readCache<Day>(cacheKeys.day(tripId, date)).catch(() => undefined)
  if (!day) return null
  const [entry, photos, others] = await Promise.all([
    readCache<{ body?: string }>(cacheKeys.journal(tripId, day.data.id)).catch(() => undefined),
    readCache<Photo[]>(cacheKeys.photos(tripId, day.data.id)).catch(() => undefined),
    withOthers
      ? readCache<JournalVoice[]>(cacheKeys.journalOthers(tripId, day.data.id)).catch(
          () => undefined,
        )
      : undefined,
  ])
  return {
    date,
    index,
    dayId: day.data.id,
    day: day.data,
    hasEntry: !!entry,
    body: entry?.data.body ?? '',
    photos: entry ? (photos?.data ?? []) : [],
    others: others?.data ?? [],
  }
}

// REFRESH_CONCURRENCY is how many days are fetched from the server at a time.
const REFRESH_CONCURRENCY = 3

// useTravelogue gives every day's journal summary. What the phone has kept
// shows at once; the days are then refreshed from the server a few at a time,
// in order, each replacing its saved copy as it arrives — instead of every
// day's requests going out together and nothing showing until all are back.
// Days the phone doesn't have yet are waited for before the list first shows.
export function useTravelogue(trip: Trip, withOthers = false) {
  const [summaries, setSummaries] = useState<DaySummary[] | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const dates = datesInRange(trip.start_date, trip.end_date)
    const slots: (DaySummary | null)[] = dates.map(() => null)
    let shown = false
    let timer: number | undefined
    // Updates are grouped (at most every 150 ms) so a trip's days arriving one
    // by one don't re-render the whole journal each time.
    const flush = () => {
      timer = undefined
      if (signal.aborted) return
      if (!shown && slots.some((s) => s === null)) return
      shown = true
      setSummaries([...slots] as DaySummary[])
    }
    const publish = (now = false) => {
      if (now) {
        window.clearTimeout(timer)
        flush()
      } else if (timer === undefined) {
        timer = window.setTimeout(flush, 150)
      }
    }

    void (async () => {
      const saved = await Promise.all(dates.map((d, i) => savedSummary(trip.id, d, i, withOthers)))
      saved.forEach((s, i) => {
        if (!slots[i]) slots[i] = s
      })
      publish(true)

      let next = 0
      let failed = false
      const worker = async () => {
        while (next < dates.length && !signal.aborted) {
          const i = next++
          try {
            slots[i] = await loadDaySummary(trip.id, dates[i], i, signal, withOthers)
            publish()
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') return
            if (err instanceof UnauthorizedError) return
            // Keep the saved copy if there is one; a day with neither fails.
            if (!slots[i]) failed = true
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(REFRESH_CONCURRENCY, dates.length) }, worker))
      if (signal.aborted) return
      if (failed && slots.some((s) => s === null)) setError(true)
      else publish(true)
    })()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [trip.id, trip.start_date, trip.end_date, withOthers])
  return { summaries, error }
}
