// Saving a day's diary text. Saves of one day go out strictly one after the
// other, and keep going after the editor is closed, so an older text can never
// land on top of a newer one (a slow save overtaken by the next, or one that
// timed out and was kept for later).
import { upsertJournalEntry, type JournalEntry } from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { getAll } from '../lib/mutationQueue'
import { QUEUED_EVENT, WRITE_TIMEOUT_MS, isNetworkFailure, withTimeout } from '../lib/offlineWrite'
import { replayQueue } from '../lib/replayQueue'
import { readCache, writeCache } from '../lib/resourceCache'
import { queueJournal, type JournalWritePayload } from './journalQueue'

// newest is each day's latest text that is neither on the server nor in the
// offline queue yet; running is the end of each day's line of saves.
const newest = new Map<string, JournalWritePayload>()
const running = new Map<string, Promise<unknown>>()

const dayKey = (p: { tripId: string; dayId: string }) => cacheKeys.journal(p.tripId, p.dayId)

// savingText is the text being saved right now for a day, if any.
export function savingText(tripId: string, dayId: string): JournalWritePayload | undefined {
  return newest.get(dayKey({ tripId, dayId }))
}

// blankEntry stands in for a day's entry that exists only on the phone so far.
export function blankEntry(dayId: string): JournalEntry {
  return { id: '', day_id: dayId, author_id: '', body: '', created_at: '', updated_at: '' }
}

// SaveResult: the entry as it now stands, and whether it waits on the phone.
export interface SaveResult {
  entry: JournalEntry
  queued: boolean
}

// keepOnPhone queues the text (replayed when the connection works) and writes
// it into the phone's copy, so a refresh still shows it.
async function keepOnPhone(p: JournalWritePayload): Promise<SaveResult> {
  await queueJournal(p)
  window.dispatchEvent(new CustomEvent(QUEUED_EVENT))
  const key = dayKey(p)
  const kept = (await readCache<JournalEntry>(key))?.data
  const entry = { ...(kept ?? blankEntry(p.dayId)), body: p.input.body ?? '' }
  // With the server's text unknown this is only part of the day, so it must not
  // replace a fuller copy.
  if (!p.merge || !kept) await writeCache(key, entry)
  return { entry, queued: true }
}

async function send(p: JournalWritePayload): Promise<SaveResult> {
  // Queue when offline, when older writes are still waiting (so they reach the
  // server in order), or when the server's text isn't known yet.
  const waiting = await getAll().then(
    (all) => all.length > 0,
    () => false,
  )
  if (!navigator.onLine || waiting || p.merge) return keepOnPhone(p)
  try {
    const entry = await withTimeout(
      upsertJournalEntry(p.tripId, p.dayId, p.input),
      WRITE_TIMEOUT_MS,
    )
    await writeCache(dayKey(p), entry)
    return { entry, queued: false }
  } catch (err) {
    // Plane or hotel wifi: the phone says online but nothing gets through.
    // Something newer may have been written meanwhile: keep that.
    if (isNetworkFailure(err)) return keepOnPhone(newest.get(dayKey(p)) ?? p)
    throw err
  }
}

function track(p: JournalWritePayload, work: Promise<SaveResult>): Promise<SaveResult> {
  const key = dayKey(p)
  const done = work.finally(() => {
    if (newest.get(key) === p) newest.delete(key)
    if (running.get(key) === settled) running.delete(key)
  })
  const settled: Promise<unknown> = done.catch(() => {})
  running.set(key, settled)
  return done
}

// saveJournal saves a day's text after any earlier save of that day finished.
export function saveJournal(p: JournalWritePayload): Promise<SaveResult> {
  const before = running.get(dayKey(p)) ?? Promise.resolve()
  newest.set(dayKey(p), p)
  return track(
    p,
    before.then(() => send(p)),
  )
}

// keepAndSave is for when the app is being put away and may be closed at any
// moment: the text is stored on the phone first, then sent.
export function keepAndSave(p: JournalWritePayload): Promise<SaveResult> {
  const before = running.get(dayKey(p)) ?? Promise.resolve()
  newest.set(dayKey(p), p)
  const kept = keepOnPhone(p)
  void Promise.all([before, kept]).then(
    () => replayQueue().catch(() => {}), // retried like any waiting write
    () => {},
  )
  return track(
    p,
    before.then(() => kept),
  )
}
