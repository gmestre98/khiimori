// Launch-time offline pre-warm: make ALL trips available offline.
//
// The app's offline reads are served by the service worker's data cache, which
// only holds what has actually been fetched. Left alone, that means a trip is
// only usable offline after you've opened it online first. This module closes
// that gap: right after sign-in it walks every trip the user has and fetches
// each read once, so the service worker caches them and an offline start finds
// the whole itinerary — days, plans, budget, journal — already there. It also
// pre-geocodes each day's stops (dayRouteCache) so the maps have their pins.
//
// It is deliberately best-effort and low-priority:
//   • runs once per app session, in the background, never blocking render;
//   • skips entirely when offline or on a metered/Save-Data connection, so it
//     never spends the user's mobile data unasked;
//   • fetches with bounded concurrency so it doesn't stampede the API (which
//     scales to zero) or the device;
//   • swallows every error — a failed pre-warm just means that read isn't cached
//     yet, which is exactly the state we started from.
//
// Data volume is small: trip JSON is tens of KB per trip, so pre-warming the
// whole history costs a few MB of cache at most. Photos are kept for the
// current trip only (thumbnails, then full images — see photoCache). After the
// data it also warms the map tiles around every stop (tilePrefetch) — bounded
// and throttled — so the maps have their background offline too.

import {
  datesInRange,
  fetchBacklog,
  fetchBudgetRollup,
  fetchDay,
  fetchJournalEntry,
  fetchJournalSettings,
  listOtherEntries,
  fetchPackages,
  fetchPackingItems,
  fetchTodos,
  fetchTrips,
  listCostEntries,
  listPhotos,
  listPeople,
  type LatLng,
  type Photo,
  type Trip,
} from './api'
import { cacheKeys } from './cacheKeys'
import { getAll } from './mutationQueue'
import { writeCache } from './resourceCache'
import { prunePhotos, setKeptTrips, warmPhotos } from './photoCache'
import { keepNewest } from '../journal/journalQueue'
import { collectLocations } from '../trips/locatedItems'
import { warmDayRoute } from './dayRouteCache'
import { warmRegionPlaces } from './regionPlaces'
import { prefetchTiles } from './tilePrefetch'

// CONCURRENCY caps how many pre-warm fetches are in flight at once — enough to
// finish promptly, low enough not to stampede a cold-starting backend.
const CONCURRENCY = 4

// hasRun guards against a second pass in the same session (e.g. a re-render or a
// second sign-in event). Pre-warming once per launch is plenty.
let hasRun = false

// shouldSkip reports when pre-warming would be wasteful or unwelcome: offline
// (nothing to fetch), or a connection the user would rather we didn't spend
// (Save-Data on, or a 2G-class link). Reads the optional Network Information API
// defensively — it isn't available everywhere.
function shouldSkip(): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  const conn = (
    navigator as unknown as {
      connection?: { saveData?: boolean; effectiveType?: string }
    }
  ).connection
  if (conn?.saveData) return true
  if (conn?.effectiveType && /(^|-)2g$/.test(conn.effectiveType)) return true
  return false
}

// runPool runs `task` over `items` with at most CONCURRENCY in flight, resolving
// once all have settled. Errors are contained per-item by the callers (each task
// swallows its own), so the pool never rejects.
async function runPool<T>(items: T[], task: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++
      await task(items[i])
    }
  }
  const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker)
  await Promise.all(workers)
}

// busyTrips holds the trips with changes still waiting to sync when this run
// started. Their screens keep local copies that already show those changes, so
// a fresh server copy must not overwrite them (the screens refresh themselves
// once the changes sync).
let busyTrips = new Set<string>()

// keep saves a server answer as the screen's offline copy — unless the trip
// has changes waiting to sync (see busyTrips).
function keep(tripId: string, key: string, data: unknown): void {
  if (!busyTrips.has(tripId)) void writeCache(key, data)
}

// keepFetch runs a fetch and keeps its answer (best-effort, never throws).
async function keepFetch<T>(tripId: string, key: string, fetch: Promise<T>): Promise<void> {
  try {
    keep(tripId, key, await fetch)
  } catch {
    // unreachable — the screen keeps whatever it had
  }
}

// prewarmDay fetches one day and pre-geocodes its stops so the day screen and
// the maps work offline. Returns the day's geocoded waypoints (for the tile
// pre-fetch), or [] when it has none / couldn't load. Failures are swallowed.
async function prewarmDay(
  trip: Trip,
  date: string,
  signal?: AbortSignal,
  photos?: PhotoDay[],
  withOthers = false,
): Promise<LatLng[]> {
  try {
    const day = await fetchDay(trip.id, date, signal)
    // The day itself, for the day screen, the map and the money day list.
    keep(trip.id, cacheKeys.day(trip.id, date), day)
    // Journal text (when the day has an entry) — 404s for empty days are fine.
    let hasEntry = false
    try {
      const entry = await fetchJournalEntry(trip.id, day.id, signal)
      hasEntry = true
      await keepNewest(trip.id, day.id, entry)
    } catch {
      // no entry for this day (or unreachable) — nothing to keep
    }
    // For the current trip, the day's photo list too (photos given): kept in the
    // app cache for the day screen, and collected so their images get stored.
    if (photos && hasEntry) {
      try {
        const list = await listPhotos(trip.id, day.id, signal)
        void writeCache(cacheKeys.photos(trip.id, day.id), list)
        if (list.length) photos.push({ tripId: trip.id, dayId: day.id, photos: list })
      } catch {
        // photo list unavailable — those images stay uncached
      }
    }
    // Other people's days (a journal each), for reading offline — with their
    // photos, for the current trip.
    if (withOthers) {
      try {
        const others = await listOtherEntries(trip.id, day.id, signal)
        keep(trip.id, cacheKeys.journalOthers(trip.id, day.id), others)
        const theirs = others.flatMap((v) => v.photos)
        if (photos && theirs.length)
          photos.push({ tripId: trip.id, dayId: day.id, photos: theirs, others: true })
      } catch {
        // unreachable — read online only
      }
    }
    // Pre-geocode the day's stops so the maps have their pins offline.
    // warmDayRoute is itself best-effort (swallows its own failures).
    return await warmDayRoute(trip.id, date, collectLocations(day), signal)
  } catch {
    // couldn't load the day — nothing to pre-warm for it
    return []
  }
}

// prewarmTrip fetches a trip's cross-cutting reads (backlog, budget, expenses)
// and every one of its days, accumulating the geocoded waypoints so the caller
// can warm their map tiles.
async function prewarmTrip(
  trip: Trip,
  signal?: AbortSignal,
  photos?: PhotoDay[],
): Promise<LatLng[]> {
  // Everything the Plan, Money and Prep screens read, saved as their offline
  // copies (not just in the service worker), so they open without a connection
  // even if they were never opened online.
  const id = trip.id
  await Promise.all([
    keepFetch(id, cacheKeys.backlog(id), fetchBacklog(id, signal)),
    keepFetch(id, cacheKeys.budgetRollup(id), fetchBudgetRollup(id, signal)),
    keepFetch(id, cacheKeys.costEntries(id), listCostEntries(id, signal)),
    keepFetch(id, cacheKeys.packing(id), fetchPackingItems(id, signal)),
    keepFetch(id, cacheKeys.todos(id), fetchTodos(id, signal)),
    keepFetch(id, cacheKeys.packages(id), fetchPackages(id, signal)),
  ])
  // How the trip keeps its journal: with more than one voice, the others' days
  // are kept too.
  let withOthers = false
  try {
    const settings = await fetchJournalSettings(id, signal)
    keep(id, cacheKeys.journalSettings(id), settings)
    withOthers = settings.mode === 'each' || settings.has_own_entries
  } catch {
    // unknown — your own entries only
  }
  const dates = datesInRange(trip.start_date, trip.end_date)
  const points: LatLng[] = []
  await runPool(dates, async (date) => {
    points.push(...(await prewarmDay(trip, date, signal, photos, withOthers)))
  })
  return points
}

// prefetchAllTripsForOffline pre-warms every trip's data for offline use, then
// warms the map tiles around all of their stops. Call it once the user is
// authenticated; it self-limits to a single run per session and returns
// immediately (doing its work in the background) when it should skip. Never throws.
export async function prefetchAllTripsForOffline(signal?: AbortSignal): Promise<void> {
  if (hasRun || (typeof navigator !== 'undefined' && navigator.onLine === false)) return
  hasRun = true
  try {
    const trips = await fetchTrips(signal)
    busyTrips = await getAll().then(
      (all) =>
        new Set(
          all
            .map((m) => (m.payload as { tripId?: string } | undefined)?.tripId)
            .filter((t): t is string => !!t),
        ),
      () => new Set<string>(),
    )
    const currentIds = new Set(trips.current.map((t) => t.id))
    // Always record the current trip, even on a connection too slow or
    // data-saving for the big download below: the service worker then keeps
    // each of its photos as it's viewed.
    await setKeptTrips([...currentIds])
    if (shouldSkip()) return
    const points: LatLng[] = []
    // The current trip goes first — its data, then its journal photos (images,
    // not just their lists; see photoCache) — so what's needed on the road is
    // on the phone before the rest of the history is refreshed. One trip at a
    // time (each trip already fans its days out to CONCURRENCY), so we don't
    // multiply the in-flight count across trips.
    const photoDays: PhotoDay[] = []
    for (const trip of trips.current) {
      if (signal?.aborted) return
      points.push(...(await prewarmTrip(trip, signal, photoDays)))
    }
    if (currentIds.size > 0) {
      if (signal?.aborted) return
      await prunePhotos([...currentIds])
      void requestPersistentStorage()
      const drawings: string[] = []
      for (const trip of trips.current) drawings.push(...(await prewarmPeople(trip, signal)))
      await warmPhotos(drawings, signal)
      await warmTripPhotos(photoDays, signal)
    }
    for (const trip of [...trips.upcoming, ...trips.past]) {
      if (signal?.aborted) return
      points.push(...(await prewarmTrip(trip, signal)))
      void prewarmPeople(trip, signal)
    }
    // Data is cached; now warm the map tiles around every stop (best-effort,
    // bounded/throttled, and a no-op without a controlling service worker).
    if (signal?.aborted) return
    await prefetchTiles(points, signal)
    // Finally, pre-load named POIs around every stop so a new place typed near a
    // trip can validate + autocomplete offline (best-effort, bounded, silent).
    if (signal?.aborted) return
    await warmRegionPlaces(points, signal)
  } catch {
    // Couldn't even list trips (offline / transient) — nothing to pre-warm.
  }
}

// PhotoDay is one day's journal photos, collected while pre-warming the
// current trip.
interface PhotoDay {
  tripId: string
  dayId: string
  photos: Photo[]
  // Other people's photos of the day (a journal each), refreshed from their list.
  others?: boolean
}

// warmTripPhotos stores the current trip's photos: every thumbnail first (small,
// what the grids show), then the full photos day by day. Photo links are signed
// and expire after a few minutes, so each day's list is fetched again right
// before its full photos are downloaded — a long download on slow wifi doesn't
// end up with dead links halfway through.
// prewarmPeople keeps a trip's People notes on the phone; for the current trip
// it also returns their drawings' links so the images get stored with photos.
async function prewarmPeople(trip: Trip, signal?: AbortSignal): Promise<string[]> {
  try {
    const notes = await listPeople(trip.id, signal)
    void writeCache(cacheKeys.people(trip.id), notes)
    return notes.map((n) => n.drawing_url).filter((u) => !!u)
  } catch {
    return []
  }
}

async function warmTripPhotos(days: PhotoDay[], signal?: AbortSignal): Promise<void> {
  await warmPhotos(
    days.flatMap((d) => d.photos.map((p) => p.thumbnail_url).filter((u): u is string => !!u)),
    signal,
  )
  for (const d of days) {
    if (signal?.aborted) return
    let photos = d.photos
    try {
      photos = d.others
        ? (await listOtherEntries(d.tripId, d.dayId, signal)).flatMap((v) => v.photos)
        : await listPhotos(d.tripId, d.dayId, signal)
    } catch {
      // keep the earlier list — its links may still be valid
    }
    await warmPhotos(
      photos.map((p) => p.storage_url),
      signal,
    )
  }
}

// requestPersistentStorage asks the browser not to evict the app's storage
// under pressure, so the trip's photos are still there offline. Best-effort.
async function requestPersistentStorage(): Promise<void> {
  try {
    if (navigator.storage?.persisted && !(await navigator.storage.persisted())) {
      await navigator.storage.persist?.()
    }
  } catch {
    // unsupported
  }
}

// resetPrefetchForTest clears the once-per-session guard so tests can drive the
// prefetch repeatedly. Not used in production code.
export function resetPrefetchForTest(): void {
  hasRun = false
}
