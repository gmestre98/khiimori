import { useCallback, useEffect, useRef, useState } from 'react'
import {
  JournalEntryNotFoundError,
  UnauthorizedError,
  fetchJournalEntry,
  type JournalEntry,
} from '../lib/api'
import { isNetworkFailure, WRITE_TIMEOUT_MS } from '../lib/offlineWrite'
import { SYNCED_EVENT } from '../lib/replayQueue'
import { readCache, deleteCache } from '../lib/resourceCache'
import { cacheKeys } from '../lib/cacheKeys'
import { keepNewest, pendingJournal, rebase } from './journalQueue'
import { blankEntry, keepAndSave, saveJournal, savingText } from './journalSave'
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

// JournalEditor starts afresh for every day, so nothing of one day (its text, a
// running save, a late answer) can end up in another.
export function JournalEditor(props: JournalEditorProps) {
  return <DayJournalEditor key={`${props.tripId}/${props.dayId}`} {...props} />
}

function DayJournalEditor({
  tripId,
  dayId,
  readOnly = false,
  onEntryChange,
  photosFirst = false,
}: JournalEditorProps) {
  const [entry, setEntry] = useState<JournalEntry | null>(null)
  const [body, setBody] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  // savedAsQueued records whether the most recent save was written to the
  // offline queue rather than the server. Derived from the save path, not
  // from live `online`, so the label stays correct if connectivity changes
  // between the save and the next render.
  const [savedAsQueued, setSavedAsQueued] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // usageRefreshKey is incremented whenever a photo is uploaded or deleted so
  // UsageBar re-fetches the server's authoritative usage figure.
  const [usageRefreshKey, setUsageRefreshKey] = useState(0)
  // notOnPhone: the day's saved text couldn't be loaded (offline, never cached).
  // Writing still works; on sync the text is added after whatever the server has.
  const [notOnPhone, setNotOnPhone] = useState(false)
  // baseUnknownRef: the server's text for the day isn't known (not loaded yet,
  // or not on the phone), so saving must add to it rather than replace it.
  const baseUnknownRef = useRef(true)

  // The values below are refs because saves and photo uploads outlive the
  // render that started them, and must always use the current ones.
  const onEntryChangeRef = useRef(onEntryChange)
  useEffect(() => {
    onEntryChangeRef.current = onEntryChange
  }, [onEntryChange])
  const entryRef = useRef<JournalEntry | null>(null)
  const bodyRef = useRef('')
  const loadedRef = useRef(false)
  // settledRef is the text that needs no saving: last loaded, or last handed to
  // a save. null = the last save failed, so whatever is there needs saving.
  const settledRef = useRef<string | null>('')
  // savedRef: something was saved from here, so a late load must not replace it.
  const savedRef = useRef(false)
  // saveNoRef numbers the saves, so only the newest one reports its outcome.
  const saveNoRef = useRef(0)
  const waitingForLoadRef = useRef<(() => void)[]>([])

  const show = useCallback((text: string) => {
    bodyRef.current = text
    setBody(text)
  }, [])
  const showEntry = useCallback((e: JournalEntry | null) => {
    entryRef.current = e
    setEntry(e)
  }, [])

  const save = useCallback(
    async (how: typeof saveJournal = saveJournal) => {
      const text = bodyRef.current
      const no = ++saveNoRef.current
      settledRef.current = text
      savedRef.current = true
      setSaveStatus('saving')
      try {
        const { entry: saved, queued } = await how({
          tripId,
          dayId,
          input: { body: text },
          merge: baseUnknownRef.current || undefined,
        })
        showEntry(saved)
        if (!queued) onEntryChangeRef.current?.()
        if (no !== saveNoRef.current) return
        setSavedAsQueued(queued)
        setSaveStatus('saved')
      } catch {
        if (no !== saveNoRef.current) return
        settledRef.current = null
        setSaveStatus('error')
      }
    },
    [tripId, dayId, showEntry],
  )

  const unsaved = useCallback(
    () =>
      !readOnly &&
      bodyRef.current !== settledRef.current &&
      (loadedRef.current || bodyRef.current.trim() !== ''),
    [readOnly],
  )

  // Load the entry on mount with the instant-render cache (M11.1): paint the
  // last-known entry from IndexedDB immediately, then revalidate.
  useEffect(() => {
    const controller = new AbortController()
    let done = false
    const key = cacheKeys.journal(tripId, dayId)

    // settle puts a loaded entry (null = none yet) on screen. Writing that is
    // already there stays: before the first load it goes after the loaded text,
    // so nothing is lost; later, the user's version stands.
    const settle = (e: JournalEntry | null) => {
      const saved = e?.body ?? ''
      const typed = bodyRef.current
      if (!loadedRef.current) {
        showEntry(e)
        // Part of it may have been sent already (the app was put away).
        const sent = savedRef.current ? (settledRef.current ?? '') : ''
        settledRef.current = saved
        show(typed.trim() !== '' ? rebase(saved, sent, typed) : saved)
        loadedRef.current = true
        setLoaded(true)
        for (const go of waitingForLoadRef.current.splice(0)) go()
      } else if (!savedRef.current && typed === settledRef.current) {
        showEntry(e)
        settledRef.current = saved
        show(saved)
      }
    }

    // Text still being saved (you left this day a moment ago) or written offline
    // and not synced is newer than any copy the cache or the server has.
    const saving = savingText(tripId, dayId)
    void Promise.all([readCache<JournalEntry>(key), saving ?? pendingJournal(tripId, dayId)]).then(
      ([cached, pending]) => {
        if (done) return
        const local: JournalEntry | null = pending
          ? { ...(cached?.data ?? blankEntry(dayId)), body: pending.input.body ?? '' }
          : (cached?.data ?? null)
        if (pending && !saving) {
          setSavedAsQueued(true)
          setSaveStatus('saved')
        }
        if (local) {
          baseUnknownRef.current = !!pending?.merge
          settle(local) // instant paint from the phone
        }
        return fetchJournalEntry(tripId, dayId, controller.signal)
          .then((e) => (pending ? e : keepNewest(tripId, dayId, e)))
          .then(
            (e) => {
              if (done || pending) return
              baseUnknownRef.current = false
              settle(e)
            },
            (err: unknown) => {
              if (done || pending) return
              if (err instanceof DOMException && err.name === 'AbortError') return
              if (err instanceof UnauthorizedError) return
              if (err instanceof JournalEntryNotFoundError) {
                // No entry on the server: drop a stale copy, unless this phone
                // has just created the entry.
                if (!savedRef.current) void deleteCache(key)
                baseUnknownRef.current = false
                settle(null)
                return
              }
              // Other failure is non-destructive: keep what the phone has on screen.
              if (local) return
              // Nothing on the phone and no connection: still let them write. On
              // sync the text is added after anything the server already has.
              if (!navigator.onLine || isNetworkFailure(err)) {
                setNotOnPhone(true)
                settle(null)
                return
              }
              setError('Could not load journal.')
            },
          )
      },
    )

    return () => {
      done = true
      controller.abort()
    }
  }, [tripId, dayId, show, showEntry])

  // Leaving the day (or the page) right after typing saves at once instead of
  // dropping the last words with the timer below.
  useEffect(
    () => () => {
      if (unsaved()) void save()
    },
    [save, unsaved],
  )

  // Putting the app away: it may be closed any moment, so store the text on the
  // phone first — also when a save is still on its way.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState !== 'hidden') return
      if (unsaved() || savingText(tripId, dayId)?.input.body === bodyRef.current) {
        void save(keepAndSave)
      }
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [tripId, dayId, save, unsaved])

  // After queued writes sync, pick up the server's copy — it may now hold text
  // that was merged in — without losing anything typed since the last save.
  useEffect(() => {
    const onSynced = () => {
      void pendingJournal(tripId, dayId).then(async (pending) => {
        if (pending || savingText(tripId, dayId)) return
        try {
          const server = await keepNewest(tripId, dayId, await fetchJournalEntry(tripId, dayId))
          setSavedAsQueued(false)
          showEntry(server)
          if (!baseUnknownRef.current || !loadedRef.current) return
          // Something was saved again while this was loading: wait for its sync.
          if (savingText(tripId, dayId) || (await pendingJournal(tripId, dayId))) return
          baseUnknownRef.current = false
          setNotOnPhone(false)
          const sent = settledRef.current ?? ''
          const current = bodyRef.current
          settledRef.current = server.body
          show(rebase(server.body, sent, current))
        } catch {
          // still offline or the day has no entry — nothing to refresh
        }
      })
    }
    window.addEventListener(SYNCED_EVENT, onSynced)
    return () => window.removeEventListener(SYNCED_EVENT, onSynced)
  }, [tripId, dayId, show, showEntry])

  // Auto-save shortly after typing stops, once the day has loaded. Text that a
  // load put there is not an edit and is not saved.
  useEffect(() => {
    if (!loaded || !unsaved()) return
    const timer = setTimeout(() => void save(), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [body, save, unsaved, loaded])

  // ensureEntry makes sure the day has an entry before a photo goes to it. It
  // waits (a while) for the day to load, so a day already written isn't touched.
  const ensureEntry = useCallback(async () => {
    if (!loadedRef.current) {
      await new Promise<void>((resolve) => {
        waitingForLoadRef.current.push(resolve)
        setTimeout(resolve, WRITE_TIMEOUT_MS)
      })
    }
    if (!entryRef.current) await save()
  }, [save])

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
        show(e.target.value)
      }}
      disabled={readOnly}
      rows={photosFirst ? 5 : 6}
      aria-label="Journal entry"
    />
  )

  const offlineNote = !readOnly && notOnPhone && (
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
          <button type="button" className="journal-save-retry" onClick={() => void save()}>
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
      onBeforeUpload={readOnly ? undefined : ensureEntry}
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
