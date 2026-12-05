import { useEffect, useState } from 'react'
import {
  createPeopleNote,
  deletePeopleNote,
  listPeople,
  UnauthorizedError,
  type NewPeopleNote,
  type PeopleNote,
} from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { enqueue, getAll, remove } from '../lib/mutationQueue'
import {
  isNetworkFailure,
  QUEUED_EVENT,
  UPLOAD_TIMEOUT_MS,
  withTimeout,
  WRITE_TIMEOUT_MS,
} from '../lib/offlineWrite'
import { isPhotoCached, rememberPhoto } from '../lib/photoCache'
import { readCache, writeCache } from '../lib/resourceCache'
import { SYNCED_EVENT } from '../lib/replayQueue'
import { linkExpiresAt } from '../journal/photoList'

// People notes for a trip: what's on the phone first, then the server's list;
// notes written offline (still in the queue) are shown too, from the queued
// data, and deletes waiting to sync are hidden. Everything works offline.

// PEOPLE_CHANGED_EVENT tells every People view on screen to reload (a note was
// saved or deleted here).
export const PEOPLE_CHANGED_EVENT = 'khiimori:people-changed'

// ShownNote is a note as the screens show it. waiting marks one still on the
// phone only; its drawing is then an object URL of the queued PNG.
export interface ShownNote extends PeopleNote {
  waiting?: boolean
}

interface QueuedCreate {
  tripId: string
  dayId: string
  note: NewPeopleNote
}

// pendingPeople reads the queue for this trip: notes waiting to upload and ids
// of notes whose delete is waiting.
async function pendingPeople(
  tripId: string,
): Promise<{ creates: QueuedCreate[]; deletes: Set<string> }> {
  const creates: QueuedCreate[] = []
  const deletes = new Set<string>()
  for (const m of await getAll()) {
    const p = (m.payload ?? {}) as { tripId?: string; noteId?: string }
    if (p.tripId !== tripId) continue
    if (m.kind === 'createPeopleNote') creates.push(m.payload as QueuedCreate)
    if (m.kind === 'deletePeopleNote' && p.noteId) deletes.add(p.noteId)
  }
  return { creates, deletes }
}

// Signed drawing links change on every listing; keep the phone's link for an
// unchanged note so the drawing doesn't load again (same idea as photos).
async function stableNotes(onPhone: PeopleNote[] | undefined, fresh: PeopleNote[]) {
  if (!onPhone?.length) return fresh
  const byId = new Map(onPhone.map((n) => [n.id, n]))
  const now = Date.now()
  const out = await Promise.all(
    fresh.map(async (n) => {
      const old = byId.get(n.id)
      if (!old || !!old.drawing_url !== !!n.drawing_url) return n
      if (
        old.body !== n.body ||
        old.author_name !== n.author_name ||
        old.author_from !== n.author_from
      )
        return n
      if (!old.drawing_url) return old
      const exp = linkExpiresAt(old.drawing_url)
      const usable = exp === null || exp - now > 60_000 || (await isPhotoCached(old.drawing_url))
      return usable ? old : n
    }),
  )
  const same = out.length === onPhone.length && out.every((n, i) => n === onPhone[i])
  return same ? onPhone : out
}

// usePeople returns the trip's notes (null while nothing is known yet) and a
// reload function. Queued notes carry object URLs for their drawings, released
// when the list is rebuilt or the screen closes.
export function usePeople(tripId: string): { notes: ShownNote[] | null; reload: () => void } {
  const [server, setServer] = useState<PeopleNote[] | null>(null)
  const [queued, setQueued] = useState<{ creates: ShownNote[]; deletes: Set<string> }>({
    creates: [],
    deletes: new Set(),
  })
  const [key, setKey] = useState(0)

  useEffect(() => {
    const bump = () => setKey((k) => k + 1)
    const events = [QUEUED_EVENT, SYNCED_EVENT, PEOPLE_CHANGED_EVENT]
    events.forEach((e) => window.addEventListener(e, bump))
    return () => events.forEach((e) => window.removeEventListener(e, bump))
  }, [])

  // Server list, cache-first.
  useEffect(() => {
    let done = false
    const controller = new AbortController()
    const cacheKey = cacheKeys.people(tripId)
    const onPhone = readCache<PeopleNote[]>(cacheKey).then(
      (c) => {
        if (!done && c) setServer((prev) => prev ?? c.data)
        return c?.data
      },
      () => undefined,
    )
    listPeople(tripId, controller.signal)
      .then(async (fresh) => {
        const kept = await onPhone
        const shown = await stableNotes(kept, fresh)
        if (done) return
        setServer(shown)
        if (shown !== kept) void writeCache(cacheKey, shown)
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return
        if (err instanceof UnauthorizedError) return
        // offline or unreachable: keep the phone's copy
        void onPhone.then((kept) => {
          if (!done) setServer((prev) => prev ?? kept ?? [])
        })
      })
    return () => {
      done = true
      controller.abort()
    }
  }, [tripId, key])

  // Waiting notes from the queue.
  useEffect(() => {
    let alive = true
    let urls: string[] = []
    void pendingPeople(tripId).then(
      ({ creates, deletes }) => {
        if (!alive) return
        const shown = creates.map((c): ShownNote => {
          let drawing = ''
          if (c.note.drawing) {
            drawing = URL.createObjectURL(c.note.drawing)
            urls.push(drawing)
          }
          return {
            id: c.note.id,
            trip_id: tripId,
            day_id: c.dayId,
            body: c.note.body,
            author_name: c.note.name,
            author_from: c.note.from,
            drawing_url: drawing,
            created_at: '',
            waiting: true,
          }
        })
        setQueued({ creates: shown, deletes })
      },
      () => {},
    )
    return () => {
      alive = false
      urls.forEach((u) => URL.revokeObjectURL(u))
      urls = []
    }
  }, [tripId, key])

  const notes =
    server === null && queued.creates.length === 0
      ? null
      : [
          ...(server ?? []).filter(
            (n) => !queued.deletes.has(n.id) && !queued.creates.some((c) => c.id === n.id),
          ),
          ...queued.creates.filter((n) => !queued.deletes.has(n.id)),
        ]
  return { notes, reload: () => setKey((k) => k + 1) }
}

function queued(): void {
  window.dispatchEvent(new CustomEvent(QUEUED_EVENT))
}

// savePeopleNote saves a guest's note, or — offline, behind other waiting
// changes, or on a network failure — keeps it on the phone to sync later.
// Resolves 'saved' or 'queued'; a rejected note (e.g. validation) throws.
export async function savePeopleNote(
  tripId: string,
  dayId: string,
  note: NewPeopleNote,
): Promise<'saved' | 'queued'> {
  const keep = async () => {
    await enqueue('createPeopleNote', { tripId, dayId, note })
    queued()
    return 'queued' as const
  }
  const busy = await getAll().then(
    (all) => all.length > 0,
    () => false,
  )
  if (!navigator.onLine || busy) return keep()
  try {
    const saved = await withTimeout(createPeopleNote(tripId, dayId, note), UPLOAD_TIMEOUT_MS)
    if (note.drawing && saved.drawing_url) void rememberPhoto(saved.drawing_url, note.drawing)
    window.dispatchEvent(new CustomEvent(PEOPLE_CHANGED_EVENT))
    return 'saved'
  } catch (err) {
    if (isNetworkFailure(err)) return keep()
    throw err
  }
}

// removePeopleNote deletes a note: a waiting one just leaves the queue; a saved
// one is deleted on the server, or the delete waits on the phone when offline.
export async function removePeopleNote(tripId: string, note: ShownNote): Promise<void> {
  if (note.waiting) {
    for (const m of await getAll()) {
      const p = m.payload as { note?: { id?: string } }
      if (m.kind === 'createPeopleNote' && p.note?.id === note.id) await remove(m.id)
    }
    queued()
    return
  }
  const keep = async () => {
    await enqueue('deletePeopleNote', { tripId, noteId: note.id })
    queued()
  }
  const busy = await getAll().then(
    (all) => all.length > 0,
    () => false,
  )
  if (!navigator.onLine || busy) return keep()
  try {
    await withTimeout(deletePeopleNote(tripId, note.id), WRITE_TIMEOUT_MS)
    window.dispatchEvent(new CustomEvent(PEOPLE_CHANGED_EVENT))
  } catch (err) {
    if (isNetworkFailure(err)) return keep()
    throw err
  }
}
