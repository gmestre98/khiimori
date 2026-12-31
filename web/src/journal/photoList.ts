import type { Photo } from '../lib/api'
import { isPhotoCached } from '../lib/photoCache'

// Photo links are signed and re-signed on every listing, so a fresh list always
// carries new URLs even when nothing changed — and a new src makes the browser
// load the image again. reconcilePhotos compares the fresh list with the one on
// the phone by metadata and keeps the phone's version (same links, same <img>
// src, no reload) for every photo that hasn't changed. A kept link is swapped for
// the fresh one only once it has expired and the image isn't stored on the
// phone, since then it would no longer load.

// linkExpiresAt reads a V4 signed URL's expiry (X-Goog-Date + X-Goog-Expires).
// null means the URL isn't signed (dev, data/blob URLs) and never expires.
export function linkExpiresAt(url: string): number | null {
  try {
    const q = new URL(url).searchParams
    const date = q.get('X-Goog-Date')
    const expires = q.get('X-Goog-Expires')
    if (!date || !expires) return null
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date)
    if (!m) return null
    const start = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
    return start + Number(expires) * 1000
  } catch {
    return null
  }
}

// MARGIN is how long a link must still have to count as usable.
const MARGIN_MS = 60_000

async function usable(url: string, now: number): Promise<boolean> {
  if (!url) return true
  const exp = linkExpiresAt(url)
  if (exp === null || exp - now > MARGIN_MS) return true
  return isPhotoCached(url)
}

function sameMeta(a: Photo, b: Photo): boolean {
  return (
    a.id === b.id &&
    a.caption === b.caption &&
    a.size_bytes === b.size_bytes &&
    a.journal_entry_id === b.journal_entry_id &&
    a.created_at === b.created_at &&
    !!a.thumbnail_url === !!b.thumbnail_url &&
    (a.preview ?? '') === (b.preview ?? '')
  )
}

// reconcilePhotos returns the list to show: the fresh list's order and
// membership, reusing the phone's photo objects (and links) where unchanged.
// When nothing changed at all it returns `onPhone` itself, so the caller can
// skip the update entirely.
export async function reconcilePhotos(
  onPhone: Photo[] | undefined,
  fresh: Photo[],
  now = Date.now(),
): Promise<Photo[]> {
  if (!onPhone || onPhone.length === 0) return fresh
  const byId = new Map(onPhone.map((p) => [p.id, p]))
  const merged = await Promise.all(
    fresh.map(async (p) => {
      const old = byId.get(p.id)
      if (!old || !sameMeta(old, p)) return p
      const [keepFull, keepThumb] = await Promise.all([
        usable(old.storage_url, now),
        usable(old.thumbnail_url ?? '', now),
      ])
      if (keepFull && keepThumb) return old
      return {
        ...old,
        storage_url: keepFull ? old.storage_url : p.storage_url,
        thumbnail_url: keepThumb ? old.thumbnail_url : p.thumbnail_url,
      }
    }),
  )
  const unchanged = merged.length === onPhone.length && merged.every((p, i) => p === onPhone[i])
  return unchanged ? onPhone : merged
}

// shownLists keeps each day's photo list (keyed `tripId/dayId`) for this app
// session, so reopening a day draws its photos at once — same objects, same
// links, nothing reloads.
export const shownLists = new Map<string, Photo[]>()
