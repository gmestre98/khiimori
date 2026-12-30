// Offline journal helpers: what is still waiting in the offline queue for one
// day (the diary text and photos), so the journal can show it — after a
// refresh too — instead of the older copy the server or the cache has.
import type { JournalEntry, JournalEntryInput } from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { enqueue, getAll, replaceQueued, type QueuedMutation } from '../lib/mutationQueue'
import { readCache, writeCache } from '../lib/resourceCache'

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

// queuedJournal is the newest diary write waiting to sync for a day, or null.
export async function queuedJournal(tripId: string, dayId: string): Promise<QueuedMutation | null> {
  const all = await queued()
  return all.filter((m) => isFor(m, 'upsertJournalEntry', tripId, dayId)).pop() ?? null
}

// pendingJournal is the newest diary text waiting to sync for a day, or null.
export async function pendingJournal(
  tripId: string,
  dayId: string,
): Promise<JournalWritePayload | null> {
  const last = await queuedJournal(tripId, dayId)
  return last ? (last.payload as JournalWritePayload) : null
}

// queueJournal keeps the day's diary text for syncing later. The body is the
// whole text, so only the newest write matters: it takes the place of older
// waiting writes for the same day (a merge flag carries over, so the server's
// text is still kept once). Taking their place, not the end of the queue,
// matters for a new day: its photos can only upload once the text has created
// the entry. One call at a time, so two can't both miss each other.
let lastQueueing: Promise<void> = Promise.resolve()
export function queueJournal(payload: JournalWritePayload): Promise<void> {
  const run = lastQueueing.then(async () => {
    const all = await queued()
    const old = all.filter((m) => isFor(m, 'upsertJournalEntry', payload.tripId, payload.dayId))
    const merge = !!payload.merge || old.some((m) => (m.payload as JournalWritePayload).merge)
    const next = { ...payload, merge: merge || undefined }
    if (old.length > 0) await replaceQueued(old, next)
    else await enqueue('upsertJournalEntry', next)
  })
  lastQueueing = run.catch(() => {})
  return run
}

// keepNewest takes a server answer for a day's entry and returns the version to
// show, keeping the phone's copy up to date. An answer can be out of date: it
// was asked for before the last save, or the connection dropped and the app's
// offline copy answered instead. So text still waiting to sync wins, and so
// does a copy on the phone that the server stamped later.
export async function keepNewest(
  tripId: string,
  dayId: string,
  server: JournalEntry,
): Promise<JournalEntry> {
  const pending = await pendingJournal(tripId, dayId)
  if (pending) {
    const body = pending.input.body ?? ''
    return { ...server, body: pending.merge ? mergeBodies(server.body, body) : body }
  }
  const key = cacheKeys.journal(tripId, dayId)
  const kept = (await readCache<JournalEntry>(key))?.data
  if (kept?.id === server.id && Date.parse(kept.updated_at) > Date.parse(server.updated_at)) {
    return kept
  }
  void writeCache(key, server)
  return server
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

// rebase puts the current text on top of a server text that already holds an
// earlier version of it (sent) at its end; without one it is simply added.
export function rebase(server: string, sent: string, current: string): string {
  return sent !== '' && server.endsWith(sent)
    ? server.slice(0, server.length - sent.length) + current
    : mergeBodies(server, current)
}

// mergeBodies keeps the server's text and adds what was written offline after
// it, unless the offline text already starts with it.
export function mergeBodies(server: string, typed: string): string {
  const s = server.trim()
  if (!s || typed.startsWith(server) || typed.trim() === s) return typed
  if (!typed.trim()) return server
  return `${server}\n\n${typed}`
}
