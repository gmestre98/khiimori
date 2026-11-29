import { useCallback, useEffect, useRef, useState } from 'react'
import {
  JournalEntryNotFoundError,
  UnauthorizedError,
  fetchJournalEntry,
  upsertJournalEntry,
  type JournalEntry,
  type JournalEntryInput,
} from '../lib/api'
import { getAll } from '../lib/mutationQueue'
import { QUEUED_EVENT, isNetworkFailure, withTimeout, WRITE_TIMEOUT_MS } from '../lib/offlineWrite'
import { SYNCED_EVENT } from '../lib/replayQueue'
import { readCache, writeCache, deleteCache } from '../lib/resourceCache'
import { cacheKeys } from '../lib/cacheKeys'
import { mergeBodies, pendingJournal, queueJournal } from './journalQueue'
import { PhotoGrid } from './PhotoGrid'
import { UsageBar } from './UsageBar'

const DEBOUNCE_MS = 800

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'

interface JournalEditorProps {
  tripId: string
  dayId: string
  readOnly?: boolean
  // photosFirst puts the photo grid above the diary (the day screen's Journal
  // view); the default keeps diary → usage → photos.
  photosFirst?: boolean
  // onEntryChange fires after a change is persisted to the server (a successful
  // save, or a photo add/remove) so a host like the trip Journal subtab can
  // refresh its day-rail status and travelogue. It is not called for offline
  // queued saves, since the server copy hasn't changed yet.
  onEntryChange?: () => void
}

export function JournalEditor({
  tripId,
  dayId,
  readOnly = false,
  onEntryChange,
  photosFirst = false,
}: JournalEditorProps) {
  const [entry, setEntry] = useState<JournalEntry | null>(null)
  const [body, setBody] = useState('')
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  // savedAsQueued records whether the most recent save was written to the
  // offline queue rather than the server. Derived from the save path, not
  // from live `online`, so the label stays correct if connectivity changes
  // between the save and the next render.
  const [savedAsQueued, setSavedAsQueued] = useState(false)
  // loadError is scoped to a dayId so stale errors from a previous day are not
  // shown when the user navigates to a new day (avoids synchronous setState reset).
  const [loadError, setLoadError] = useState<{ dayId: string; msg: string } | null>(null)
  // usageRefreshKey is incremented whenever a photo is uploaded or deleted so
  // UsageBar re-fetches the server's authoritative usage figure.
  const [usageRefreshKey, setUsageRefreshKey] = useState(0)
  // notOnPhone: the day's saved text couldn't be loaded (offline, never cached).
  // Writing still works; on sync the text is added after whatever the server has.
  const [notOnPhone, setNotOnPhone] = useState<string | null>(null)
  const baseUnknownRef = useRef(false)
  // lastSavedRef is the text most recently handed to a save (sent or queued).
  const lastSavedRef = useRef<string | null>(null)

  // onEntryChange is held in a ref so it can be called from `save` without being
  // a dependency of it. The subtab passes a fresh closure each render; if that
  // identity fed `save` (and thus the auto-save effect), each save would re-arm
  // the debounce and trigger another save — an infinite loop.
  const onEntryChangeRef = useRef(onEntryChange)
  useEffect(() => {
    onEntryChangeRef.current = onEntryChange
  }, [onEntryChange])

  const entryRef = useRef<JournalEntry | null>(null)
  useEffect(() => {
    entryRef.current = entry
  }, [entry])

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // loadedDayId tracks which dayId's data is currently in state. The auto-save
  // effect only fires when loadedDayId === dayId, preventing stale-state saves
  // during a day-change (avoids synchronous setState in the fetch effect).
  const [loadedDayId, setLoadedDayId] = useState<string | null>(null)
  const loaded = loadedDayId === dayId
  // Mirror of loadedDayId for the load effect, which must not re-run on it.
  const loadedDayRef = useRef<string | null>(null)
  useEffect(() => {
    loadedDayRef.current = loadedDayId
  }, [loadedDayId])
  // The day the user last typed on, so text typed before a day's first load is
  // told apart from the previous day's text still in the box.
  const typedDayRef = useRef<string | null>(null)

  // The field values last written by a *load* (cache seed or fetch), so the
  // auto-save effect can tell a programmatic hydrate from a real user edit and
  // skip saving the former (see the auto-save effect below).
  type Fields = { body: string }
  const lastLoadedRef = useRef<Fields | null>(null)
  // The current field values, mirrored into a ref so the load effect can check
  // whether the user has edited since the last load without clobbering their
  // in-progress writing when a background refresh lands.
  const fieldsRef = useRef<Fields>({ body })
  useEffect(() => {
    fieldsRef.current = { body }
  })

  // Load the entry on mount / dayId change with the instant-render cache
  // (M11.1): paint the last-known entry from IndexedDB immediately, then
  // revalidate. Applying loaded values also records them in lastLoadedRef so the
  // hydrate never triggers an auto-save.
  useEffect(() => {
    const controller = new AbortController()
    let done = false
    const key = cacheKeys.journal(tripId, dayId)

    // apply writes a loaded entry (or null = "no entry yet") into the form and
    // marks it as the load baseline. Guarded by `done` at every call site.
    const apply = (e: JournalEntry | null) => {
      setEntry(e)
      setBody(e?.body ?? '')
      lastLoadedRef.current = { body: e?.body ?? '' }
      setLoadedDayId(dayId)
    }

    // hasEdited reports whether the user has diverged from the last load, so a
    // late fetch doesn't overwrite in-progress edits.
    const hasEdited = () => {
      const ll = lastLoadedRef.current
      const cur = fieldsRef.current
      return ll !== null && cur.body !== ll.body
    }

    // typedBeforeLoad: the user started writing before this day's first load
    // landed (a slow connection, or typing straight after opening the page).
    // Their text must survive the load and still be saved.
    const typedBeforeLoad = () =>
      loadedDayRef.current !== dayId &&
      typedDayRef.current === dayId &&
      fieldsRef.current.body.trim() !== ''

    // settle finishes the first load of a day. Normally it applies the loaded
    // entry; if the user already typed, it keeps their text (after any text the
    // server already had, so nothing is lost) and records the server's version
    // as the baseline, so the auto-save then writes the combined text.
    const settle = (e: JournalEntry | null) => {
      if (!typedBeforeLoad()) {
        apply(e)
        return
      }
      const typed = fieldsRef.current.body
      const saved = e?.body ?? ''
      setEntry(e)
      if (saved.trim() !== '' && !typed.startsWith(saved)) setBody(`${saved}\n\n${typed}`)
      lastLoadedRef.current = { body: saved }
      setLoadedDayId(dayId)
    }

    baseUnknownRef.current = false
    void Promise.all([readCache<JournalEntry>(key), pendingJournal(tripId, dayId)]).then(
      ([cached, pending]) => {
        if (done) return
        // Text written offline and not synced yet is newer than any copy the
        // cache or the server has: show it (after a refresh too).
        const local: JournalEntry | null = pending
          ? { ...(cached?.data ?? blankEntry(dayId)), body: pending.input.body ?? '' }
          : (cached?.data ?? null)
        if (pending) {
          baseUnknownRef.current = !!pending.merge
          lastSavedRef.current = pending.input.body ?? ''
          setSavedAsQueued(true)
          setSaveStatus('saved')
        }
        if (local) settle(local) // instant paint from the phone
        return fetchJournalEntry(tripId, dayId, controller.signal).then(
          (e) => {
            if (done) return
            setNotOnPhone(null)
            void writeCache(key, e)
            if (pending) {
              if (loadedDayRef.current !== dayId) settle(local)
              return
            }
            if (loadedDayRef.current !== dayId) settle(e)
            else if (!hasEdited()) apply(e) // don't clobber the user's in-progress edits
          },
          (err: unknown) => {
            if (done) return
            if (err instanceof DOMException && err.name === 'AbortError') return
            if (err instanceof UnauthorizedError) return
            if (err instanceof JournalEntryNotFoundError) {
              setNotOnPhone(null)
              // No entry on the server — drop any stale cached copy and, unless the
              // user is already writing, show the fresh/empty form.
              if (pending) {
                if (loadedDayRef.current !== dayId) settle(local)
                return
              }
              void deleteCache(key)
              if (loadedDayRef.current !== dayId) settle(null)
              else if (!hasEdited()) apply(null)
              return
            }
            // Other failure is non-destructive: keep what the phone has on screen.
            if (local) return
            // Nothing on the phone and no connection: still let them write. On
            // sync the text is added after anything the server already has.
            if (!navigator.onLine || isNetworkFailure(err)) {
              baseUnknownRef.current = true
              setNotOnPhone(dayId)
              if (loadedDayRef.current !== dayId) settle(null)
              return
            }
            setLoadError({ dayId, msg: 'Could not load journal.' })
          },
        )
      },
    )

    return () => {
      done = true
      controller.abort()
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [tripId, dayId])

  const save = useCallback(
    async (input: JournalEntryInput) => {
      setSaveStatus('saving')
      lastSavedRef.current = input.body ?? ''
      const key = cacheKeys.journal(tripId, dayId)
      // keepOnPhone queues the text (replayed when the connection works) and
      // writes it into the phone's copy, so a refresh still shows it.
      const keepOnPhone = async () => {
        await queueJournal({ tripId, dayId, input, merge: baseUnknownRef.current || undefined })
        window.dispatchEvent(new CustomEvent(QUEUED_EVENT))
        const local = { ...(entryRef.current ?? blankEntry(dayId)), body: input.body ?? '' }
        setEntry(local)
        void writeCache(key, local)
        setSavedAsQueued(true)
        setSaveStatus('saved')
      }
      try {
        // Queue when offline, when older writes are still waiting (so they reach
        // the server in order), or when the server's text isn't known yet.
        const waiting = await getAll().then(
          (all) => all.length > 0,
          () => false,
        )
        if (!navigator.onLine || waiting || baseUnknownRef.current) {
          await keepOnPhone()
          return
        }
        let saved: JournalEntry
        try {
          saved = await withTimeout(upsertJournalEntry(tripId, dayId, input), WRITE_TIMEOUT_MS)
        } catch (err) {
          // Plane or hotel wifi: the phone says online but nothing gets through.
          if (isNetworkFailure(err)) {
            await keepOnPhone()
            return
          }
          throw err
        }
        setSavedAsQueued(false)
        setEntry(saved)
        // Keep the on-device cache current so the next open renders the latest
        // saved entry instantly (and offline).
        void writeCache(cacheKeys.journal(tripId, dayId), saved)
        setSaveStatus('saved')
        onEntryChangeRef.current?.()
      } catch {
        setSaveStatus('error')
      }
    },
    [tripId, dayId],
  )

  // After queued writes sync, pick up the server's copy — it may now hold text
  // that was merged in — without losing anything typed since the last save.
  useEffect(() => {
    const onSynced = () => {
      void pendingJournal(tripId, dayId).then(async (pending) => {
        if (pending) return
        try {
          const server = await fetchJournalEntry(tripId, dayId)
          void writeCache(cacheKeys.journal(tripId, dayId), server)
          setSavedAsQueued(false)
          setEntry(server)
          if (!baseUnknownRef.current) return
          baseUnknownRef.current = false
          setNotOnPhone(null)
          const current = fieldsRef.current.body
          const saved = lastSavedRef.current ?? ''
          const extra = current.startsWith(saved) ? current.slice(saved.length) : ''
          const next = mergeBodies(server.body ?? '', saved) + extra
          lastLoadedRef.current = { body: server.body ?? '' }
          setBody(next)
        } catch {
          // still offline or the day has no entry — nothing to refresh
        }
      })
    }
    window.addEventListener(SYNCED_EVENT, onSynced)
    return () => window.removeEventListener(SYNCED_EVENT, onSynced)
  }, [tripId, dayId])

  // Auto-save whenever the body changes. `loaded` (derived from
  // loadedDayId === dayId) ensures this never fires with a stale value from the
  // previous day — the auto-save is gated on the current fetch having resolved.
  useEffect(() => {
    if (!loaded) return
    if (readOnly) return
    // Skip when the current value is exactly what a load (cache seed or fetch)
    // just wrote — hydrating the form is not a user edit and must not trigger a
    // save (which, offline, would needlessly queue a write).
    const ll = lastLoadedRef.current
    if (ll && ll.body === body) {
      return
    }
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      void save({ body })
    }, DEBOUNCE_MS)
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [body, save, readOnly, loaded])

  const error = loadError?.dayId === dayId ? loadError.msg : null

  if (error) {
    return <p className="journal-editor-error">{error}</p>
  }

  const textarea = (
    <textarea
      className="journal-body"
      placeholder={
        readOnly
          ? 'No journal entry for this day.'
          : 'How was the day? Who did you meet, what did you eat?'
      }
      value={body}
      onChange={(e) => {
        typedDayRef.current = dayId
        setBody(e.target.value)
      }}
      disabled={readOnly}
      rows={photosFirst ? 5 : 6}
      aria-label="Journal entry"
    />
  )

  const offlineNote = !readOnly && notOnPhone === dayId && (
    <p className="journal-offline-note">
      This day’s diary isn’t on this phone yet. Write away: it’s added after anything already saved
      once you’re back online.
    </p>
  )

  const status = !readOnly && saveStatus !== 'idle' && (
    <p className={`journal-save-status journal-save-status--${saveStatus}`} aria-live="polite">
      {saveStatus === 'saving' && 'Saving…'}
      {saveStatus === 'saved' &&
        (savedAsQueued ? 'Saved on this phone — syncs when you’re online' : 'Saved')}
      {saveStatus === 'error' && (
        <>
          Could not save.{' '}
          <button type="button" className="journal-save-retry" onClick={() => void save({ body })}>
            Retry
          </button>
        </>
      )}
    </p>
  )

  const photos = (
    <PhotoGrid
      tripId={tripId}
      dayId={dayId}
      readOnly={readOnly}
      onBeforeUpload={
        readOnly
          ? undefined
          : async () => {
              // Ensure an entry row exists before the server accepts a photo.
              if (!entry) {
                await save({ body })
              }
            }
      }
      onPhotoChange={() => {
        setUsageRefreshKey((k) => k + 1)
        onEntryChangeRef.current?.()
      }}
    />
  )

  if (photosFirst) {
    return (
      <div className="journal-editor journal-editor--photos-first">
        <div className="journal-editor-photos">
          <span className="fg-label">Photos</span>
          {photos}
        </div>
        <div className="journal-editor-diary">
          <span className="fg-label" aria-hidden="true">
            Diary
          </span>
          {textarea}
          {offlineNote}
          {status}
        </div>
        {readOnly && !entry && <p className="journal-empty">No journal entry for this day.</p>}
        <UsageBar tripId={tripId} refreshKey={usageRefreshKey} />
      </div>
    )
  }

  return (
    <div className="journal-editor">
      {textarea}
      {offlineNote}
      {status}
      {readOnly && !entry && <p className="journal-empty">No journal entry for this day.</p>}
      <UsageBar tripId={tripId} refreshKey={usageRefreshKey} />
      {photos}
    </div>
  )
}

// blankEntry stands in for a day's entry that exists only on the phone so far.
function blankEntry(dayId: string): JournalEntry {
  return { id: '', day_id: dayId, author_id: '', body: '', created_at: '', updated_at: '' }
}
