// Which of a trip's photos go into an exported page when there is a size limit.
//
// Days with the most photos give theirs up first: every day keeps its first
// choice, then every day its second, and so on until the limit is reached. That
// is the same as trimming the fullest day down to the next fullest, then both
// together, until the file fits.

// ExportPhoto is what the plan needs to know about a photo.
export interface PlannedPhoto {
  caption?: string
  size_bytes: number
}

export type PhotoQuality = 'phone' | 'original'

// A photo made phone-sized comes out around this many bytes at most. Only used
// to announce sizes; the file itself is built from the real ones.
export const PHONE_PHOTO_BYTES = 400_000

// ASK_ABOVE_BYTES is the file size from which we ask how big it may be.
export const ASK_ABOVE_BYTES = 50_000_000

// encodedBytes is a file's size once written inside the page (base64).
export function encodedBytes(bytes: number): number {
  return Math.ceil(bytes / 3) * 4
}

export function estimatePhotoBytes(photo: PlannedPhoto, quality: PhotoQuality): number {
  const bytes = photo.size_bytes > 0 ? photo.size_bytes : PHONE_PHOTO_BYTES
  return encodedBytes(quality === 'phone' ? Math.min(bytes, PHONE_PHOTO_BYTES) : bytes)
}

// keepOrder ranks one day's photos (as positions), most worth keeping first:
// photos with a caption, then the rest, each time the one furthest from those
// already chosen, so however many are kept they cover the whole day.
export function keepOrder(photos: PlannedPhoto[]): number[] {
  const order: number[] = []
  const distance = photos.map(() => Infinity)
  const pick = (from: number[]) => {
    const left = new Set(from)
    while (left.size > 0) {
      let best = -1
      for (const i of left) if (best < 0 || distance[i] > distance[best]) best = i
      left.delete(best)
      order.push(best)
      for (let i = 0; i < photos.length; i++) {
        distance[i] = Math.min(distance[i], Math.abs(i - best))
      }
    }
  }
  const all = photos.map((_, i) => i)
  const captioned = (i: number) => !!photos[i].caption?.trim()
  pick(all.filter((i) => captioned(i)))
  pick(all.filter((i) => !captioned(i)))
  return order
}

export interface Pick {
  day: number
  photo: number
}

// fillOrder lists every photo of the trip in the order it goes into the file:
// each day's first choice, then each day's second, … The first `minimum` picks
// (one per day with photos) always go in.
export function fillOrder(days: PlannedPhoto[][]): { picks: Pick[]; minimum: number } {
  const ranked = days.map(keepOrder)
  const most = Math.max(0, ...ranked.map((r) => r.length))
  const picks: Pick[] = []
  for (let level = 0; level < most; level++) {
    ranked.forEach((r, day) => {
      if (level < r.length) picks.push({ day, photo: r[level] })
    })
  }
  return { picks, minimum: ranked.filter((r) => r.length > 0).length }
}

export interface SizeEstimate {
  // Everything in, and the smallest possible (one photo per day), in bytes.
  full: number
  smallest: number
  photos: number
  // keptWithin is about how many photos fit in a file of that size.
  keptWithin: (limit: number) => number
}

// estimateSize works out the file's size before any photo is downloaded.
// baseBytes is everything but the photos.
export function estimateSize(
  days: PlannedPhoto[][],
  quality: PhotoQuality,
  baseBytes: number,
): SizeEstimate {
  const { picks, minimum } = fillOrder(days)
  // running[n] is the file's size with the first n photos in.
  const running = [baseBytes]
  for (const p of picks) {
    running.push(running[running.length - 1] + estimatePhotoBytes(days[p.day][p.photo], quality))
  }
  return {
    full: running[picks.length],
    smallest: running[minimum],
    photos: picks.length,
    keptWithin: (limit) => {
      let n = minimum
      while (n < picks.length && running[n + 1] <= limit) n++
      return n
    },
  }
}

// formatSize renders bytes the way phones show file sizes ("6.2 MB", "1.3 GB").
export function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  const mb = bytes / 1e6
  return mb >= 10 ? `${Math.round(mb)} MB` : `${Math.max(0.1, mb).toFixed(1)} MB`
}
