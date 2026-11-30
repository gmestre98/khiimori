// Offline journal helpers: what is still waiting in the offline queue for one
// day (the diary text and photos), so the journal can show it — after a
// refresh too — instead of the older copy the server or the cache has.
import type { JournalEntryInput } from '../lib/api'
import { enqueue, getAll, remove, type QueuedMutation } from '../lib/mutationQueue'

export interface JournalWritePayload {
  tripId: string
  dayId: string
  input: JournalEntryInput
  // merge: the phone never had this day's saved text, so on sync whatever the
  // server already has is kept and this text is added after it.
  merge?: boolean
}

export interface PhotoUploadPayload {
  tripId: string
  dayId: string
  file: File
  caption?: string
}

function isFor(m: QueuedMutation, kind: string, tripId: string, dayId: string): boolean {
  const p = m.payload as { tripId?: unknown; dayId?: unknown } | null
  return m.kind === kind && p?.tripId === tripId && p?.dayId === dayId
}

async function queued(): Promise<QueuedMutation[]> {
  try {
    return await getAll()
  } catch {
    return [] // no IndexedDB: nothing can be waiting
  }
}

// pendingJournal is the newest diary text waiting to sync for a day, or null.
export async function pendingJournal(
  tripId: string,
  dayId: string,
): Promise<JournalWritePayload | null> {
  const all = await queued()
  const mine = all.filter((m) => isFor(m, 'upsertJournalEntry', tripId, dayId))
  const last = mine[mine.length - 1]
  return last ? (last.payload as JournalWritePayload) : null
}

// queueJournal keeps the day's diary text for syncing later. The body is the
// whole text, so only the newest write matters: older waiting writes for the
// same day are dropped (a merge flag carries over, so the server's text is
// still kept once).
export async function queueJournal(payload: JournalWritePayload): Promise<void> {
  const all = await queued()
  let merge = !!payload.merge
  for (const m of all) {
    if (!isFor(m, 'upsertJournalEntry', payload.tripId, payload.dayId)) continue
    if ((m.payload as JournalWritePayload).merge) merge = true
    await remove(m.id)
  }
  await enqueue('upsertJournalEntry', { ...payload, merge: merge || undefined })
}

// pendingPhotos lists the photos waiting to upload for a day, oldest first.
export async function pendingPhotos(
  tripId: string,
  dayId: string,
): Promise<{ id: string; file: File }[]> {
  const all = await queued()
  return all
    .filter((m) => isFor(m, 'uploadPhoto', tripId, dayId))
    .map((m) => ({ id: m.id, file: (m.payload as PhotoUploadPayload).file }))
}

// pendingPhotoDeletes is the set of photo ids deleted on the phone and not yet
// on the server, so the grid keeps them hidden (after a refresh too).
export async function pendingPhotoDeletes(tripId: string, dayId: string): Promise<Set<string>> {
  const all = await queued()
  return new Set(
    all
      .filter((m) => isFor(m, 'deletePhoto', tripId, dayId))
      .map((m) => String((m.payload as { photoId?: unknown }).photoId)),
  )
}

// mergeBodies keeps the server's text and adds what was written offline after
// it, unless the offline text already starts with it.
export function mergeBodies(server: string, typed: string): string {
  const s = server.trim()
  if (!s || typed.startsWith(server) || typed.trim() === s) return typed
  if (!typed.trim()) return server
  return `${server}\n\n${typed}`
}
