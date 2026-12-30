/*
 * Khiimori service worker — app-shell caching (M09.4 S2) + offline current-trip
 * data (M09.4 S3).
 *
 * Hand-rolled (no Workbox / vite-plugin-pwa) per the project's no-deps rule
 * (PRD §7.0): the logic is small enough to own directly and stay auditable.
 *
 * Caching strategy
 * ----------------
 *   • App shell (navigations): NETWORK-FIRST FOR SHELL_WAIT_MS, then the saved
 *     `index.html`. On a good connection you get the freshest version; offline
 *     or on a weak connection the saved one opens instead of a blank screen,
 *     while the new version finishes downloading for the next open. A version
 *     is only saved together with every script and stylesheet it needs, so a
 *     saved shell always opens without the network.
 *   • Hashed build assets (`/assets/*`): CACHE-FIRST. Vite fingerprints these
 *     filenames, so a cached entry is immutable — serving it offline is safe
 *     and instant. New deploys ship new filenames, which get cached on first
 *     online load; stale ones are dropped when the cache version bumps.
 *   • Other same-origin static files (icons, manifest, favicon): cache-first
 *     so the installed shell renders offline.
 *   • Trip API reads: NETWORK-FIRST across ALL of the user's trips. GET requests
 *     for `/trips`, `/trips/<id>/…`, `/me` and `/invitations` are served from the
 *     network when online (and cached), and from the cache when offline. Unlike
 *     the earlier active-trip-only scheme, the data cache is NOT bounded to one
 *     trip and is NOT wiped on trip switch: every trip the app has loaded (the
 *     app pre-warms them all on launch — see offlinePrefetch.ts) stays available
 *     offline. Trip JSON is small (tens of KB per trip), so holding the whole
 *     history costs a few MB at most.
 *
 *   • OSM map tiles (cross-origin `*.tile.openstreetmap.org`): CACHE-FIRST in a
 *     dedicated, size-bounded tile cache so a trip's maps render offline once its
 *     tiles have been pre-fetched (offlinePrefetch → tilePrefetch) or viewed
 *     online. Subdomains are normalised to one key; the cache survives app
 *     updates (tiles are immutable) and is pruned to a max entry count.
 *
 * Other cross-origin requests (fonts, etc.) are left to the network.
 * Update/version handling is refined in S5.
 *
 * Update / version handling (M09.4 S5)
 * ─────────────────────────────────────
 * Policy: simple and correct — avoids the stale-forever trap without forcing
 * mid-session disruption.
 *
 *   1. A new SW installs silently in the background (no skipWaiting on install).
 *   2. When the app (via registerSW) detects a waiting worker it posts
 *      SKIP_WAITING here; the new worker takes control immediately.
 *   3. On activate the worker broadcasts SW_ACTIVATED so clients can reload and
 *      pick up the fresh shell.
 *   4. registerSW listens for controllerchange and reloads the page.
 *
 * Net effect: users get the update on the next full page load after deploy. An
 * in-flight session is never swapped mid-use; there is no stale-forever risk
 * because the app always reloads when a new controller takes over.
 *
 * Versioning: bump CACHE_VERSION to invalidate the caches on the next activate.
 *
 * Background refresh (Periodic Background Sync)
 * ────────────────────────────────────────────
 * The foreground pre-warm (offlinePrefetch.ts) only runs while the app is open,
 * so a trip's offline copy is only as fresh as the last time you opened Khiimori.
 * The `periodicsync` handler below closes that gap on browsers that support it
 * (Chromium / Android Chrome, PWA installed): the browser wakes the worker on
 * its own schedule — roughly daily, only when online and typically on charge —
 * and we re-walk every trip's reads into the data cache. So when you next open
 * the app (even offline) the itinerary is already up to date without you having
 * opened it first. iOS does NOT support Periodic Background Sync — there the app
 * still relies on the open-time pre-warm, which is the best the platform allows.
 * Registration lives in registerSW.ts and is a silent no-op where unsupported.
 */

const CACHE_VERSION = 'v3'
const CACHE_NAME = `khiimori-shell-${CACHE_VERSION}`
const DATA_CACHE = `khiimori-data-${CACHE_VERSION}`

// TILE_CACHE holds OpenStreetMap raster tiles for offline maps. Kept separate
// from the data cache (different lifecycle, and it's the one cache we bound by
// size). Deliberately NOT suffixed with CACHE_VERSION: tiles are effectively
// immutable and expensive to re-fetch, so they survive app updates instead of
// being thrown away on every deploy. It is pruned by MAX_TILE_ENTRIES below.
const TILE_CACHE = 'khiimori-tiles'

// COVER_CACHE holds trip cover images. A cover's URL carries its version
// (…/trips/<id>/cover/<version>) and only changes when the cover does, so a
// cached cover is always right: served cache-first, instantly and offline.
// Not versioned with the app, and capped like the tiles.
const COVER_CACHE = 'khiimori-covers'
const MAX_COVER_ENTRIES = 200
const COVER_PATH_RE = /\/trips\/[^/]+\/cover\/[0-9a-f]{12}$/

// PHOTO_CACHE holds the current trip's journal photos (filled by the app — see
// src/lib/photoCache.ts, whose PHOTO_CACHE must match). Photo links are signed
// Cloud Storage URLs whose query changes every listing, so entries are keyed by
// origin + path only. Objects never change (random keys), so cache-first is
// always right, and a photo shows offline long after its link has expired.
// Not versioned with the app; the app prunes it to the current trip.
const PHOTO_CACHE = 'khiimori-photos'
const PHOTO_HOST = 'storage.googleapis.com'
// KEPT_TRIPS_KEY (in PHOTO_CACHE) lists the trips whose photos are kept; the
// app writes it (photoCache.ts setKeptTrips, which must match).
const KEPT_TRIPS_KEY = 'https://khiimori.app/kept-photo-trips'

// MAX_TILE_ENTRIES caps how many tiles we keep so opportunistic caching (tiles
// fetched as the user pans while online) plus pre-fetch can't grow without
// bound. At ~20 KB/tile this holds the tile cache near ~50 MB. When exceeded we
// evict the oldest entries (Cache API preserves insertion order in keys()).
const MAX_TILE_ENTRIES = 2500

// TILE_HOST_RE matches OSM tile requests (any a/b/c subdomain or the bare host).
const TILE_HOST_RE = /(^|\.)tile\.openstreetmap\.org$/

// SHELL_WAIT_MS is how long opening the app waits for the network before it
// opens the saved version instead.
const SHELL_WAIT_MS = 2000

// The SPA document, saved with all its scripts and styles (see saveShell).
const SHELL_DOC = '/index.html'

// SHELL_FILES (in the shell cache) records which hashed files the saved version
// uses, and the one before it (a tab may still be running that one).
const SHELL_FILES = '/__shell-files'

// Static files precached on install, next to the document and its hashed files.
const SHELL_URLS = [
  '/manifest.webmanifest',
  '/favicon.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
]

// isCacheableRead reports whether a request is a GET we cache for offline
// viewing. Matches on path suffix so it works whether the API is same-origin
// (the web app's /api/** rewrite) or a separate origin. We cache the user's
// account- and trip-scoped reads across ALL trips (not just an active one) so
// every trip the app has loaded stays available offline:
//   • the trips listing (`…/trips`) — small, and TripShell needs it to resolve
//     a trip's name/dates when reloaded offline;
//   • any `…/trips/<id>/…` path — days, plan items, budget, journal, for any id;
//   • `…/me` (the profile) and `…/invitations` (the in-app invite inbox).
// The app pre-warms these for every trip on launch (offlinePrefetch.ts), so an
// offline start finds them all cached. Trip JSON is small, so caching the whole
// history is only a few MB.
//
// Only API requests qualify — never the app's own SPA navigations, which share
// the `/trips/<id>/…` path space. Same-origin API lives under `/api/**` (the
// Hosting → Cloud Run rewrite); the dev API is a separate origin. A same-origin
// document request to `/trips/<id>/days/<date>` (a hard reload or deep link) is
// therefore NOT cacheable here and falls through to the app-shell handler.
function isCacheableRead(request, url) {
  if (request.method !== 'GET') return false
  // Journal photo files live under …/trips/<id>/… on Cloud Storage too; they are
  // not API reads (they have their own cache — see PHOTO_CACHE).
  if (url.hostname === PHOTO_HOST) return false
  const isApi = url.origin !== self.location.origin || url.pathname.startsWith('/api/')
  if (!isApi) return false
  const p = url.pathname
  if (p.endsWith('/trips')) return true
  if (p.endsWith('/me') || p.endsWith('/invitations')) return true
  // The status of a running Google Docs export: only ever true right now. Served
  // from the cache it would read "still running" forever and hide that the
  // connection dropped.
  if (p.endsWith('/export/google-doc')) return false
  return p.includes('/trips/')
}

// install: precache the shell. waitUntil keeps the worker alive until done.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => fetch(SHELL_DOC))
      .then((response) => {
        if (!response.ok) throw new Error(`shell: HTTP ${response.status}`)
        return saveShell(response)
      }),
    // Note: we do NOT skipWaiting() here — S5 owns the update-activation policy
    // so an in-flight session isn't swapped out from under the user.
  )
})

// activate: drop stale caches and claim all clients so they get the new shell
// immediately (without waiting for a full page reload per-client).
// Broadcasts SW_ACTIVATED so the app can reload and pick up the new shell.
self.addEventListener('activate', (event) => {
  const keep = new Set([CACHE_NAME, DATA_CACHE, TILE_CACHE, COVER_CACHE, PHOTO_CACHE])
  event.waitUntil(
    purgePhotosFromDataCache()
      .then(() => caches.keys())
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('khiimori-') && !keep.has(key))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim())
      .then(() =>
        self.clients
          .matchAll({ type: 'window' })
          .then((clients) =>
            clients.forEach((c) => c.postMessage({ type: 'SW_ACTIVATED', version: CACHE_VERSION })),
          ),
      ),
  )
})

// purgePhotosFromDataCache drops photo files an earlier worker wrongly kept in
// the data cache (keyed by expiring signed links, so they were dead weight).
async function purgePhotosFromDataCache() {
  try {
    const cache = await caches.open(DATA_CACHE)
    for (const req of await cache.keys()) {
      if (new URL(req.url).hostname === PHOTO_HOST) await cache.delete(req)
    }
  } catch {
    // best-effort
  }
}

// SKIP_WAITING: the app (registerSW) posts this when it detects a new worker
// waiting. Calling skipWaiting() here makes the new SW take control of all
// clients; they then receive SW_ACTIVATED via the activate handler above and
// reload to pick up the fresh shell.
self.addEventListener('message', (event) => {
  const data = event.data
  if (!data) return
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

// cacheFirst: serve from cache if present, otherwise fetch + store, otherwise
// fail through to the caller. Used for fingerprinted assets and static files.
async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME)
  const cached = await cache.match(request)
  if (cached && !isMissingAsset(request.url, cached)) return cached
  const response = await fetch(request)
  // Only cache successful, basic (same-origin) responses.
  if (response.ok && response.type === 'basic' && !isMissingAsset(request.url, response)) {
    cache.put(request, response.clone())
  }
  return response
}

// tileCacheKey normalises an OSM tile request to a single subdomain-less key so
// the a/b/c subdomains Leaflet rotates through (and the bare host the pre-fetcher
// uses) all resolve to one cache entry — otherwise the same tile could be stored
// up to four times and a pre-fetched tile would miss when Leaflet asked for it
// via a different subdomain. Keyed by URL string (GET), which cache.match accepts.
function tileCacheKey(url) {
  return `https://tile.openstreetmap.org${url.pathname}`
}

// cacheFirstTile serves an OSM tile from the tile cache, falling back to the
// network and caching the result. Tiles are cross-origin and load as opaque
// responses (status 0, type 'opaque') — we cache those too (can't inspect them,
// but they render fine), which is why this is separate from cacheFirst. After a
// network store we prune the cache back under MAX_TILE_ENTRIES (oldest first).
// On a network failure with nothing cached we just propagate the failure so
// Leaflet shows its usual blank tile — no synthetic response needed.
async function cacheFirstTile(request, url) {
  const cache = await caches.open(TILE_CACHE)
  const key = tileCacheKey(url)
  const cached = await cache.match(key)
  if (cached) return cached
  const response = await fetch(request)
  // Cache successful basic/opaque responses; skip error statuses (a 404/timeout
  // opaque response still has status 0, so also require the fetch not to reject).
  if (response.status === 200 || response.type === 'opaque') {
    await cache.put(key, response.clone())
    void pruneTileCache(cache)
  }
  return response
}

// pruneTileCache evicts the oldest entries when the tile cache grows past
// MAX_TILE_ENTRIES. keys() yields entries in insertion order, so the front of
// the list is the oldest. Best-effort; runs after a put and never blocks it.
async function pruneTileCache(cache) {
  const keys = await cache.keys()
  const overflow = keys.length - MAX_TILE_ENTRIES
  if (overflow <= 0) return
  for (let i = 0; i < overflow; i++) {
    await cache.delete(keys[i])
  }
}

// cacheFirstCover serves a trip cover from the cover cache, else fetches and
// keeps it (only successful responses), trimming the oldest past the cap.
async function cacheFirstCover(request) {
  const cache = await caches.open(COVER_CACHE)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok) {
    await cache.put(request, response.clone())
    void cache.keys().then(async (keys) => {
      for (let i = 0; i < keys.length - MAX_COVER_ENTRIES; i++) await cache.delete(keys[i])
    })
  }
  return response
}

// photoFromCache serves a journal photo from the photo cache when the phone has
// it (whatever the link's signature). On a miss it fetches the photo; if the
// phone is already keeping photos of that trip (the current trip — the app
// prunes the rest), the copy is stored too, so a photo viewed before the
// background download reached it is kept from then on.
async function photoFromCache(request, url) {
  const key = url.origin + url.pathname
  let cache
  try {
    cache = await caches.open(PHOTO_CACHE)
    const cached = await cache.match(key, { ignoreVary: true })
    if (cached) return cached
  } catch {
    return fetch(request)
  }
  const trip = /\/trips\/([^/]+)\/[^/]+$/.exec(url.pathname)
  let keepTrip = false
  if (trip) {
    try {
      const listed = await cache.match(KEPT_TRIPS_KEY)
      if (listed) keepTrip = (await listed.json()).includes(trip[1])
    } catch {
      // unreadable list — fall back to whether this trip already has photos kept
    }
    if (!keepTrip) {
      const marker = `/trips/${trip[1]}/`
      keepTrip = (await cache.keys()).some((r) => r.url.includes(marker))
    }
  }
  if (keepTrip) {
    try {
      const res = await fetch(url.href, { mode: 'cors', credentials: 'omit' })
      if (res.ok) {
        await cache.put(key, res.clone()).catch(() => {})
        return res
      }
    } catch {
      // CORS or network trouble — fall back to the page's own request
    }
  }
  return fetch(request)
}

// isHtml reports whether a response is a web page.
function isHtml(response) {
  return (response.headers.get('Content-Type') || '').includes('text/html')
}

// isMissingAsset spots a hashed file that no longer exists on the server:
// Hosting answers any unknown path with the app's page, status 200. Saving that
// under a script's name would break the script for good.
function isMissingAsset(url, response) {
  return new URL(url, self.location.origin).pathname.startsWith('/assets/') && isHtml(response)
}

// assetsIn lists the hashed scripts and styles a page or script refers to.
// Built scripts name the others as "assets/X-hash.js" or "./X-hash.js".
function assetsIn(text) {
  const found = text.matchAll(/(?:assets\/|\.\/)([\w.-]+-[\w-]{8}\.(?:js|css))/g)
  return [...new Set([...found].map((m) => `/assets/${m[1]}`))]
}

// saveShell saves a version of the app for later opens: first every script and
// stylesheet it can load (following the references from file to file), and only
// then the page itself. Throws when a file can't be downloaded, leaving the
// previously saved version in place, whole.
async function saveShell(response) {
  const cache = await caches.open(CACHE_NAME)
  const html = await response.clone().text()
  const files = assetsIn(html)
  const seen = new Set(files)
  // `files` grows while each batch is read.
  for (let done = 0; done < files.length; ) {
    const batch = files.slice(done)
    done = files.length
    await Promise.all(
      batch.map(async (file) => {
        let asset = await cache.match(file)
        if (!asset || isMissingAsset(file, asset)) {
          asset = await fetch(file)
          // A name that isn't really a file on the server: nothing to save.
          if (asset.status === 404 || isMissingAsset(file, asset)) return
          if (!asset.ok) throw new Error(`shell: HTTP ${asset.status} for ${file}`)
          await cache.put(file, asset.clone())
        }
        if (!file.endsWith('.js')) return
        for (const ref of assetsIn(await asset.text())) {
          if (seen.has(ref)) continue
          seen.add(ref)
          files.push(ref)
        }
      }),
    )
  }
  files.sort()
  const saved = await cache.match(SHELL_FILES)
  const before = saved ? await saved.json() : null
  const sameVersion = before && before.current.join() === files.join()
  await cache.put(SHELL_DOC, response.clone())
  if (sameVersion) return
  await cache.put(
    SHELL_FILES,
    new Response(JSON.stringify({ current: files, previous: before ? before.current : [] })),
  )
  // Drop scripts and styles of older versions. Without a record of what came
  // before (first save), keep everything.
  if (!before) return
  const keep = new Set([...files, ...before.current])
  for (const req of await cache.keys()) {
    const path = new URL(req.url, self.location.origin).pathname
    if (/^\/assets\/.*\.(js|css)$/.test(path) && !keep.has(path)) await cache.delete(req)
  }
}

// freshShell downloads the page completely (headers alone don't mean a weak
// connection will deliver the rest) and, when it is a new version, everything
// it needs. Rejects when any of that can't be downloaded.
async function freshShell(request, cached) {
  const response = await fetch(request)
  const text = await response.clone().text()
  if (!response.ok || !isHtml(response)) return response
  if (cached && (await cached.text()) === text) return response
  try {
    await saveShell(response)
  } catch (err) {
    // A full phone can't save it, but must still get the new version.
    if (err.name !== 'QuotaExceededError') throw err
  }
  return response
}

// openShell answers a navigation: the fresh app if it is ready within
// SHELL_WAIT_MS, else the saved one. The download carries on in the background
// either way, so the next open has the new version. With nothing saved yet
// there is no choice but to wait for the network.
async function openShell(event) {
  const { request } = event
  const cache = await caches.open(CACHE_NAME)
  const cached = await cache.match(SHELL_DOC)
  if (!cached) return fetch(request)
  const fresh = freshShell(request, cached.clone()).catch(() => null)
  event.waitUntil(fresh)
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), SHELL_WAIT_MS))
  return (await Promise.race([fresh, timeout])) || cached
}

// networkFirstData: serve fresh current-trip data when online (and cache it for
// later), fall back to the cached copy when offline. When neither is available
// (offline + never fetched), return a synthetic 503 so the app shows its normal
// "couldn't load" state instead of throwing an opaque network error.
async function networkFirstData(request) {
  const cache = await caches.open(DATA_CACHE)
  try {
    const response = await fetch(request)
    if (response.ok) cache.put(request, response.clone())
    return response
  } catch (err) {
    const cached = await cache.match(request)
    if (cached) return cached
    return new Response(JSON.stringify({ error: { message: 'offline' } }), {
      status: 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event

  // Only handle GET; let everything else (POST writes, etc.) hit the network.
  if (request.method !== 'GET') return

  const url = new URL(request.url)

  // Trip covers (versioned URLs) → cache-first cover cache.
  if (COVER_PATH_RE.test(url.pathname)) {
    event.respondWith(cacheFirstCover(request))
    return
  }

  // Journal photos (signed Cloud Storage links) → the phone's copy when it has one.
  if (url.hostname === PHOTO_HOST) {
    event.respondWith(photoFromCache(request, url))
    return
  }

  // Cacheable API reads (same-origin under /api, or cross-origin) → network-first
  // data cache, across all trips (see isCacheableRead).
  if (isCacheableRead(request, url)) {
    event.respondWith(networkFirstData(request))
    return
  }

  // Any other API call is same-origin now (Firebase Hosting rewrites /api/** to
  // Cloud Run) but must NOT be treated as the app shell or a static asset: it is
  // dynamic, auth-bearing data. Pass it straight to the network. Without this the
  // OAuth GET navigations (/api/auth/login, /api/auth/callback) would fall into
  // the app-shell fallback and break sign-in. (Data reads worth keeping offline
  // are handled by isCacheableRead above; the rest stay network-only.)
  if (url.pathname.startsWith('/api/')) return

  // OSM map tiles (cross-origin) → cache-first tile cache, so a trip's maps work
  // offline once its tiles have been pre-fetched (tilePrefetch) or viewed online.
  if (TILE_HOST_RE.test(url.hostname)) {
    event.respondWith(cacheFirstTile(request, url))
    return
  }

  // Other cross-origin (fonts, etc.) → network.
  if (url.origin !== self.location.origin) return

  // Navigations → app shell (network, or the saved one when that is slow).
  if (request.mode === 'navigate') {
    event.respondWith(openShell(event))
    return
  }

  // Same-origin static assets → cache-first.
  event.respondWith(cacheFirst(request))
})

// ── Background refresh (Periodic Background Sync) ────────────────────────────
//
// REFRESH_TAG must match the tag registerSW.ts registers with. minInterval is
// requested there; the browser picks the actual cadence (typically ~once a day).
const REFRESH_TAG = 'khiimori-refresh'

// In production the API is same-origin under /api (Firebase Hosting rewrites to
// Cloud Run), and the service worker only registers in production (see
// registerSW.ts), so /api is always the right base here. Same-origin fetches
// carry the httpOnly __session cookie automatically, so these reads are
// authenticated without any token handling in the worker.
const API_BASE = '/api'

// refreshCache fetches one API read and, when it succeeds, stores it in the data
// cache so the next offline open serves the fresh copy. Returns the parsed JSON
// (for reads we need to walk further, e.g. the trip list) or null on any failure
// — background refresh is best-effort, exactly like the foreground pre-warm.
async function refreshCache(path) {
  try {
    const res = await fetch(`${API_BASE}${path}`)
    if (!res.ok) return null
    const cache = await caches.open(DATA_CACHE)
    await cache.put(`${API_BASE}${path}`, res.clone())
    return await res.json()
  } catch {
    return null
  }
}

// datesInRange lists every YYYY-MM-DD from start to end inclusive. Mirrors the
// app's datesInRange (api.ts) so the worker can walk a trip's days without the
// app bundle. Uses UTC to stay off DST boundaries (dates are calendar days).
function datesInRange(startDate, endDate) {
  const dates = []
  const cur = new Date(`${startDate}T00:00:00Z`)
  const end = new Date(`${endDate}T00:00:00Z`)
  while (cur <= end) {
    dates.push(cur.toISOString().slice(0, 10))
    cur.setUTCDate(cur.getUTCDate() + 1)
  }
  return dates
}

// refreshTrip re-fetches one trip's cross-cutting reads and every one of its
// days (plus each day's journal). Sequential and unhurried: this runs in the
// background against a scale-to-zero backend, so we favour gentleness over
// speed. Map tiles and geocodes are intentionally left alone — they're
// effectively immutable and already cached from foreground use; only the trip
// JSON goes stale, and that's what we refresh here.
async function refreshTrip(trip) {
  await refreshCache(`/trips/${trip.id}/plan-items/backlog`)
  await refreshCache(`/trips/${trip.id}/budget/rollup`)
  await refreshCache(`/trips/${trip.id}/cost-entries`)
  for (const date of datesInRange(trip.start_date, trip.end_date)) {
    const day = await refreshCache(`/trips/${trip.id}/days/${date}`)
    if (day && day.id) await refreshCache(`/trips/${trip.id}/days/${day.id}/journal`)
  }
}

// refreshAllTrips re-warms the whole offline data set: the profile, invitations,
// the trip list, and every trip within it. Best-effort throughout — a failed
// read just leaves that entry as stale as it already was. Never throws.
async function refreshAllTrips() {
  await refreshCache('/me')
  await refreshCache('/invitations')
  const trips = await refreshCache('/trips')
  if (!trips) return
  const all = [...(trips.current || []), ...(trips.upcoming || []), ...(trips.past || [])]
  for (const trip of all) {
    await refreshTrip(trip)
  }
}

// periodicsync fires on the browser's schedule (when supported and granted) with
// the app closed. waitUntil keeps the worker alive until the refresh finishes.
self.addEventListener('periodicsync', (event) => {
  if (event.tag === REFRESH_TAG) {
    event.waitUntil(refreshAllTrips())
  }
})
