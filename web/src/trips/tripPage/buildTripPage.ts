import newsreaderLatin from '@fontsource-variable/newsreader/files/newsreader-latin-wght-normal.woff2?url'
import newsreaderLatinExt from '@fontsource-variable/newsreader/files/newsreader-latin-ext-wght-normal.woff2?url'
import publicSansLatin from '@fontsource-variable/public-sans/files/public-sans-latin-wght-normal.woff2?url'
import publicSansLatinExt from '@fontsource-variable/public-sans/files/public-sans-latin-ext-wght-normal.woff2?url'
import type { Photo } from '../../lib/api'
import { coverSrc } from '../../lib/coverPreload'
import { fetchImage, imageToDataUri, shrinkForPhone, toDataUri } from './pageImages'
import { fillOrder, type PhotoQuality } from './photoPlan'
import { loadDayPhotos, type TripPageData } from './tripPageData'
import { renderTripPage, splitAtImages, type FontFace } from './tripPageHtml'

// Room for everything but the photos when announcing a size: typefaces, each
// trip's text and cover, and each drawing left in a People note.
const PAGE_BYTES = 450_000
const TRIP_BYTES = 550_000
const DRAWING_BYTES = 60_000

export function pageBaseBytes(trips: TripPageData[]): number {
  const drawings = trips.flatMap((t) => t.people).filter((n) => n.drawing_url)
  return PAGE_BYTES + trips.length * TRIP_BYTES + drawings.length * DRAWING_BYTES
}

// Photos downloaded and shrunk at the same time.
const PHOTOS_AT_ONCE = 3

// LATIN_EXT is the range the app's own stylesheets give the extended files.
const LATIN_EXT =
  'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF'

const FONTS = [
  { family: 'Newsreader', url: newsreaderLatinExt, range: LATIN_EXT },
  { family: 'Newsreader', url: newsreaderLatin, range: '' },
  { family: 'Public Sans', url: publicSansLatinExt, range: LATIN_EXT },
  { family: 'Public Sans', url: publicSansLatin, range: '' },
]

export interface BuildProgress {
  photos: number
  // 0 to 1: how far along the photos are.
  done: number
}

export interface BuiltPage {
  file: File
  photosIn: number
  photosTotal: number
  // Photos, drawings and the cover that should be in but couldn't be downloaded.
  failed: number
}

export interface BuildOptions {
  quality: PhotoQuality
  // The biggest the file may be, in bytes; Infinity for everything.
  limit: number
  signal: AbortSignal
  // Every trip in one file, opening on a list of them.
  all?: boolean
  onProgress?: (p: BuildProgress) => void
}

// fileName turns the trip's name into one every phone and chat app accepts.
export function fileName(tripName: string): string {
  const clean = tripName
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 80)
  return `${clean || 'Trip'}.html`
}

async function loadFonts(signal: AbortSignal): Promise<FontFace[]> {
  const loaded = await Promise.all(
    FONTS.map(async (f) => {
      try {
        const res = await fetch(f.url, { signal })
        if (!res.ok) return null
        const uri = await toDataUri(await res.blob(), 'font/woff2')
        return { family: f.family, range: f.range, src: await uri.text() }
      } catch {
        signal.throwIfAborted()
        return null // the page falls back to the phone's own typeface
      }
    }),
  )
  return loaded.filter((f) => f !== null)
}

// buildTripPage downloads the photos and writes the page: one HTML file with
// everything inside, for one trip or for all of them. Photos go in in the plan's order (see photoPlan.ts) until
// the next one wouldn't fit, so the limit holds for the real sizes.
export async function buildTripPage(trips: TripPageData[], opts: BuildOptions): Promise<BuiltPage> {
  const { signal, limit } = opts
  const days = trips.flatMap(({ trip, days }) => days.map((d) => ({ ...d, tripId: trip.id })))
  const images = new Map<string, Blob>()
  let failed = 0

  const fonts = await loadFonts(signal)

  for (const { trip } of trips) {
    const coverUrl = coverSrc(trip)
    if (!coverUrl) continue
    try {
      const cover = await shrinkForPhone(await fetchImage(coverUrl, signal))
      images.set(`cover-${trip.id}`, await imageToDataUri(cover))
    } catch {
      signal.throwIfAborted()
      failed++ // the page draws its own scene instead
    }
  }
  for (const note of trips.flatMap((t) => t.people)) {
    if (!note.drawing_url) continue
    try {
      images.set(
        `note-${note.id}`,
        await imageToDataUri(await fetchImage(note.drawing_url, signal)),
      )
    } catch {
      signal.throwIfAborted()
      failed++
    }
  }

  // The size of the page with no photos yet, measured rather than estimated.
  const render = (kept: Map<string, Photo[]>) =>
    renderTripPage(trips, {
      fonts,
      photos: kept,
      images: new Set(images.keys()),
      now: new Date(),
      all: opts.all,
    })
  const assemble = (html: string) =>
    new Blob(
      splitAtImages(html).map((p) =>
        p.image === undefined ? p.text : (images.get(p.image) ?? ''),
      ),
      { type: 'text/html' },
    )
  let used = assemble(render(new Map())).size

  const { picks, minimum } = fillOrder(days.map((d) => d.photos))
  // Links only last a few minutes; a long export asks for new ones when they
  // run out, once per day at a time.
  const links = new Map<string, string>()
  const refreshing = new Map<number, Promise<void>>()
  const refreshLinks = (day: number) => {
    let running = refreshing.get(day)
    if (!running) {
      running = loadDayPhotos(days[day].tripId, days[day].day.id, true, signal)
        .then((fresh) => fresh.forEach((p) => links.set(p.id, p.storage_url)))
        .finally(() => refreshing.delete(day))
      refreshing.set(day, running)
    }
    return running
  }
  const encodePhoto = async (day: number, photo: Photo): Promise<Blob | null> => {
    const read = () => fetchImage(links.get(photo.id) ?? photo.storage_url, signal)
    try {
      const bytes = await read().catch(async () => {
        signal.throwIfAborted()
        await refreshLinks(day)
        return read()
      })
      return await imageToDataUri(opts.quality === 'phone' ? await shrinkForPhone(bytes) : bytes)
    } catch {
      signal.throwIfAborted()
      return null
    }
  }

  let photosIn = 0
  let full = false
  const kept = days.map(() => new Set<number>())
  for (let i = 0; i < picks.length && !full; i += PHOTOS_AT_ONCE) {
    const batch = picks.slice(i, i + PHOTOS_AT_ONCE)
    const encoded = await Promise.all(
      batch.map((p) => encodePhoto(p.day, days[p.day].photos[p.photo])),
    )
    for (let j = 0; j < batch.length && !full; j++) {
      const { day, photo } = batch[j]
      const uri = encoded[j]
      if (!uri) {
        failed++
        continue
      }
      // PHOTO_MARKUP covers the tags written around each photo.
      const size = uri.size + PHOTO_MARKUP
      if (i + j >= minimum && used + size > limit) {
        full = true
        break
      }
      used += size
      photosIn++
      kept[day].add(photo)
      images.set(days[day].photos[photo].id, uri)
    }
    opts.onProgress?.({
      photos: photosIn,
      done: Math.min(1, Math.max((i + batch.length) / picks.length, used / limit)),
    })
  }
  signal.throwIfAborted()

  const keptPhotos = new Map(
    days.map((d, i) => [d.day.id, d.photos.filter((_, n) => kept[i].has(n))]),
  )
  const page = assemble(render(keptPhotos))
  return {
    file: new File([page], fileName(opts.all ? 'My trips' : trips[0].trip.name), {
      type: 'text/html',
    }),
    photosIn,
    photosTotal: picks.length,
    failed,
  }
}

const PHOTO_MARKUP = 500
