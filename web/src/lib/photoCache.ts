// Journal photos kept on the phone for offline viewing — for the current trip.
//
// Photo URLs are short-lived signed Cloud Storage links whose query string
// changes on every listing, so photos are cached under the object's path alone
// (photoCacheKey). The service worker (public/sw.js, PHOTO_CACHE) serves any
// <img> for a cached path from here, cache-first, even after its link expired.
// offlinePrefetch fills it for the current trip on launch; a photo uploaded from
// this phone is stored at once from the file itself, so it never has to come
// back down. Object paths are `/<bucket>/trips/<tripId>/<id>[_thumb]`, which is
// how pruning keeps only the current trip's photos.

// PHOTO_CACHE must match the name in public/sw.js.
export const PHOTO_CACHE = 'khiimori-photos'

// KEPT_TRIPS_KEY is an entry in the photo cache listing the trips whose photos
// are kept (the current trip). The service worker reads it to store any photo
// of those trips as it's viewed — so photos end up on the phone even if the
// background download never ran (slow connection, app closed early).
// Must match public/sw.js.
export const KEPT_TRIPS_KEY = 'https://khiimori.app/kept-photo-trips'

// setKeptTrips records which trips' photos the phone keeps. Best-effort.
export async function setKeptTrips(tripIds: string[]): Promise<void> {
  const api = cacheApi()
  if (!api) return
  try {
    const cache = await api.open(PHOTO_CACHE)
    await cache.put(
      KEPT_TRIPS_KEY,
      new Response(JSON.stringify(tripIds), { headers: { 'Content-Type': 'application/json' } }),
    )
  } catch {
    // best-effort
  }
}

function cacheApi(): CacheStorage | null {
  return typeof caches === 'undefined' ? null : caches
}

// photoCacheKey drops the signature query so every signed link to one object
// maps to the same entry. Returns null for anything that isn't an http(s) URL
// (e.g. a blob: preview).
export function photoCacheKey(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    return `${u.origin}${u.pathname}`
  } catch {
    return null
  }
}

// tripIdOfKey reads the trip id out of a cached photo's object path.
export function tripIdOfKey(key: string): string | null {
  if (key === KEPT_TRIPS_KEY) return null
  const m = /\/trips\/([^/]+)\/[^/]+$/.exec(new URL(key).pathname)
  return m ? m[1] : null
}

// isPhotoCached reports whether the phone has this photo stored.
export async function isPhotoCached(url: string): Promise<boolean> {
  const api = cacheApi()
  const key = photoCacheKey(url)
  if (!api || !key) return false
  try {
    const cache = await api.open(PHOTO_CACHE)
    return !!(await cache.match(key, { ignoreVary: true }))
  } catch {
    return false
  }
}

// rememberPhoto stores a photo's bytes (e.g. the file just uploaded) under its
// URL's key. Best-effort: never throws.
export async function rememberPhoto(url: string, blob: Blob): Promise<void> {
  const api = cacheApi()
  const key = photoCacheKey(url)
  if (!api || !key) return
  try {
    const cache = await api.open(PHOTO_CACHE)
    await cache.put(
      key,
      new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } }),
    )
  } catch {
    // quota or unsupported — the photo just isn't kept offline
  }
}

// warmPhotos downloads each URL not already cached, two at a time, and keeps
// it. Stops early when aborted or when the phone runs out of room. Returns how
// many were newly stored.
export async function warmPhotos(urls: string[], signal?: AbortSignal): Promise<number> {
  const api = cacheApi()
  if (!api) return 0
  let cache: Cache
  try {
    cache = await api.open(PHOTO_CACHE)
  } catch {
    return 0
  }
  const seen = new Set<string>()
  const todo: { url: string; key: string }[] = []
  for (const url of urls) {
    const key = photoCacheKey(url)
    if (!key || seen.has(key)) continue
    seen.add(key)
    todo.push({ url, key })
  }
  let stored = 0
  let full = false
  let next = 0
  async function worker() {
    while (next < todo.length && !full && !signal?.aborted) {
      const { url, key } = todo[next++]
      try {
        if (await cache.match(key, { ignoreVary: true })) continue
        const res = await fetch(url, { mode: 'cors', credentials: 'omit', signal })
        if (!res.ok) continue
        await cache.put(key, res)
        stored++
      } catch (err) {
        if (err instanceof DOMException && err.name === 'QuotaExceededError') full = true
        // otherwise: that photo stays uncached
      }
    }
  }
  await Promise.all([worker(), worker()])
  return stored
}

// prunePhotos removes cached photos that belong to no trip in keepTripIds, so
// the cache only holds the current trip.
export async function prunePhotos(keepTripIds: string[]): Promise<void> {
  const api = cacheApi()
  if (!api) return
  try {
    const cache = await api.open(PHOTO_CACHE)
    const keep = new Set(keepTripIds)
    for (const req of await cache.keys()) {
      if (req.url === KEPT_TRIPS_KEY) continue
      const trip = tripIdOfKey(req.url)
      if (!trip || !keep.has(trip)) await cache.delete(req)
    }
  } catch {
    // best-effort
  }
}
