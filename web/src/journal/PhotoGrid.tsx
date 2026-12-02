import { useEffect, useRef, useState } from 'react'
import {
  PhotoCapExceededError,
  UnauthorizedError,
  listPhotos,
  uploadPhoto,
  type Photo,
} from '../lib/api'
import { enqueue, getAll, remove } from '../lib/mutationQueue'
import { QUEUED_EVENT, UPLOAD_TIMEOUT_MS, isNetworkFailure, withTimeout } from '../lib/offlineWrite'
import { SYNCED_EVENT } from '../lib/replayQueue'
import { useFocusTrap } from '../components/ui/useFocusTrap'
import { readCache, writeCache } from '../lib/resourceCache'
import { pendingPhotoDeletes, pendingPhotos } from './journalQueue'
import { cacheKeys } from '../lib/cacheKeys'
import { PreviewImage } from './PreviewImage'
import { deletePhotoOrQueue } from './photoDelete'
import { rememberPhoto } from '../lib/photoCache'
import { reconcilePhotos, shownLists } from './photoList'

// PhotoLightbox renders a single photo full-screen with caption. Exported so the
// trip Journal subtab's travelogue can reuse the same viewer for its thumbnails.
// With onDelete it also offers "Delete photo", asked first (confirming opens
// straight away when the thumbnail's ✕ opened the viewer).
export function PhotoLightbox({
  photo,
  onClose,
  onDelete,
  confirmFirst = false,
  photos,
  onNavigate,
  waitingIds,
}: {
  photo: Photo
  onClose: () => void
  onDelete?: () => void
  confirmFirst?: boolean
  // photos + onNavigate let the viewer move to the previous/next photo: swipe
  // left/right, the arrow keys, or the ‹ › buttons (shown where there's a mouse).
  photos?: Photo[]
  onNavigate?: (photo: Photo) => void
  // waitingIds marks photos still on the phone only (not uploaded yet).
  waitingIds?: Set<string>
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)
  const [confirming, setConfirming] = useState(confirmFirst)
  const [dragX, setDragX] = useState(0)
  // The thumbnail (or the inline blurred preview) shows at once, full size,
  // while the full photo decodes on top of it — so a swipe never shows a blank.
  const [fullLoaded, setFullLoaded] = useState(false)
  const placeholder = photo.thumbnail_url || photo.preview
  const drag = useRef<{ x: number; y: number; t: number; horizontal: boolean | null } | null>(null)

  const index = photos && onNavigate ? photos.findIndex((p) => p.id === photo.id) : -1
  const prev = index > 0 ? photos![index - 1] : null
  const next = index >= 0 && index < photos!.length - 1 ? photos![index + 1] : null

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft' && prev) onNavigate?.(prev)
      else if (e.key === 'ArrowRight' && next) onNavigate?.(next)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose, onNavigate, prev, next])

  // Warm the neighbours so a swipe shows the next photo at once.
  useEffect(() => {
    for (const p of [prev, next]) {
      if (!p) continue
      if (p.thumbnail_url) new Image().src = p.thumbnail_url
      new Image().src = p.storage_url
    }
  }, [prev, next])

  function onPointerDown(e: React.PointerEvent) {
    if (index < 0 || (e.pointerType === 'mouse' && e.button !== 0)) return
    drag.current = { x: e.clientX, y: e.clientY, t: Date.now(), horizontal: null }
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (d.horizontal === null && Math.hypot(dx, dy) > 8) d.horizontal = Math.abs(dx) > Math.abs(dy)
    if (!d.horizontal) return
    // Resist at the ends, where there's nothing to move to.
    setDragX((dx > 0 && !prev) || (dx < 0 && !next) ? dx / 4 : dx)
  }
  function onPointerUp(e: React.PointerEvent) {
    const d = drag.current
    drag.current = null
    if (!d || !d.horizontal) {
      setDragX(0)
      return
    }
    const dx = e.clientX - d.x
    const fast = Math.abs(dx) > 30 && Date.now() - d.t < 250
    if ((dx < -60 || (fast && dx < 0)) && next) onNavigate?.(next)
    else if ((dx > 60 || (fast && dx > 0)) && prev) onNavigate?.(prev)
    else setDragX(0)
  }

  return (
    <div
      className="photo-lightbox-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="photo-lightbox"
        role="dialog"
        aria-modal="true"
        aria-label={photo.caption ? `Photo: ${photo.caption}` : 'Photo'}
      >
        <div className="photo-lightbox-top">
          {index >= 0 && photos!.length > 1 && (
            <span className="photo-lightbox-count">
              {index + 1} / {photos!.length}
            </span>
          )}
          <button
            type="button"
            className="photo-lightbox-close"
            aria-label="Close photo"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <div
          className="photo-lightbox-stage"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            drag.current = null
            setDragX(0)
          }}
        >
          {prev && (
            <button
              type="button"
              className="photo-lightbox-nav photo-lightbox-nav--prev"
              aria-label="Previous photo"
              onClick={() => onNavigate?.(prev)}
            >
              ‹
            </button>
          )}
          <div
            className="photo-lightbox-frame"
            style={dragX ? { transform: `translateX(${dragX}px)`, transition: 'none' } : undefined}
          >
            {placeholder && !fullLoaded && (
              <img
                src={placeholder}
                alt=""
                aria-hidden="true"
                className="photo-lightbox-img photo-lightbox-img--placeholder"
                draggable={false}
              />
            )}
            <img
              src={photo.storage_url}
              alt={photo.caption || 'Photo'}
              className={
                placeholder && !fullLoaded
                  ? 'photo-lightbox-img photo-lightbox-img--loading'
                  : 'photo-lightbox-img'
              }
              draggable={false}
              onLoad={() => setFullLoaded(true)}
            />
          </div>
          {next && (
            <button
              type="button"
              className="photo-lightbox-nav photo-lightbox-nav--next"
              aria-label="Next photo"
              onClick={() => onNavigate?.(next)}
            >
              ›
            </button>
          )}
        </div>
        {photo.caption && <p className="photo-lightbox-caption">{photo.caption}</p>}
        {waitingIds?.has(photo.id) && (
          <p className="photo-lightbox-waiting">Waiting to upload — kept on this phone</p>
        )}
        {onDelete &&
          (confirming ? (
            <div className="photo-lightbox-confirm" role="group" aria-label="Delete this photo?">
              <span>Delete this photo? This can’t be undone.</span>
              <div className="photo-lightbox-confirm-btns">
                <button
                  type="button"
                  className="photo-lightbox-btn photo-lightbox-btn--danger"
                  onClick={onDelete}
                >
                  Delete
                </button>
                <button
                  type="button"
                  className="photo-lightbox-btn"
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="photo-lightbox-btn"
              onClick={() => setConfirming(true)}
            >
              Delete photo
            </button>
          ))}
      </div>
    </div>
  )
}

// PhotoThumb renders a single thumbnail tile in the grid.
function PhotoThumb({
  photo,
  onOpen,
  onDelete,
  readOnly,
}: {
  photo: Photo
  onOpen: () => void
  onDelete: () => void
  readOnly: boolean
}) {
  const src = photo.thumbnail_url || photo.storage_url

  return (
    <div className="photo-thumb">
      <button
        type="button"
        className="photo-thumb-btn"
        aria-label={photo.caption ? `View photo: ${photo.caption}` : 'View photo'}
        onClick={onOpen}
      >
        <PreviewImage
          src={src}
          preview={photo.preview}
          alt={photo.caption || ''}
          previewClassName="photo-thumb-preview"
          imgClassName="photo-thumb-img"
          loadedClassName="photo-thumb-img--loaded"
        />
        {photo.caption && <span className="photo-thumb-caption">{photo.caption}</span>}
      </button>
      {!readOnly && (
        <button
          type="button"
          className="photo-thumb-delete"
          aria-label="Delete photo"
          onClick={onDelete}
        >
          ✕
        </button>
      )}
    </div>
  )
}

interface UploadItem {
  id: string // client-generated temporary id
  file: File
  caption: string
  progress: 'uploading' | 'error'
  errorMsg?: string
}

interface PhotoGridProps {
  tripId: string
  dayId: string
  /** Called before each upload so JournalEditor can ensure the entry row exists first. */
  onBeforeUpload?: () => Promise<void>
  /** Called after a successful upload or delete so the usage bar can refresh. */
  onPhotoChange?: () => void
  readOnly?: boolean
}

export function PhotoGrid({
  tripId,
  dayId,
  onBeforeUpload,
  onPhotoChange,
  readOnly = false,
}: PhotoGridProps) {
  // The day's list from this session's memory (if it was open before) shows in
  // the very first render — no flash of the previous day or of an empty grid.
  const listKey = `${tripId}/${dayId}`
  const [photos, setPhotos] = useState<Photo[]>(() => shownLists.get(listKey) ?? [])
  const [photosKey, setPhotosKey] = useState(listKey)
  if (photosKey !== listKey) {
    setPhotosKey(listKey)
    setPhotos(shownLists.get(listKey) ?? [])
  }
  const [uploads, setUploads] = useState<UploadItem[]>([])
  // waiting: photos kept on the phone until the connection works, shown from
  // the offline queue itself so they're still there after a refresh.
  const [waiting, setWaiting] = useState<{ id: string; url: string }[]>([])
  const [reloadKey, setReloadKey] = useState(0)
  const [lightbox, setLightbox] = useState<{ photo: Photo; confirm: boolean } | null>(null)
  // deletedIds: photos deleted on this phone whose delete hasn't synced yet.
  const [deletedIds, setDeletedIds] = useState<Set<string>>(new Set())
  const [capError, setCapError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // loadedRef gates the cache write-through below so neither the initial empty
  // state nor the previous day's list can clobber a good cached list before this
  // day's fetch resolves. A ref, not state — it only guards an effect.
  const loadedRef = useRef(false)

  // Load photos when dayId changes (and after queued uploads sync): the phone's
  // copy first, so the grid isn't empty offline, then the server's.
  useEffect(() => {
    const controller = new AbortController()
    let done = false
    loadedRef.current = false
    // The phone's list shows at once; the server's list is then compared with it
    // and only what changed is swapped in (see reconcilePhotos) — so unchanged
    // photos keep their links and don't load again. Offline, the phone's list
    // simply stays.
    const remembered = shownLists.get(`${tripId}/${dayId}`)
    const onPhone: Promise<Photo[] | undefined> = remembered
      ? Promise.resolve(remembered)
      : readCache<Photo[]>(cacheKeys.photos(tripId, dayId)).then(
          (cached) => {
            if (!done && cached && !loadedRef.current) setPhotos(cached.data)
            return cached?.data
          },
          () => undefined,
        )
    listPhotos(tripId, dayId, controller.signal)
      .then(async (fresh) => {
        const shown = await reconcilePhotos(await onPhone, fresh)
        if (done) return
        loadedRef.current = true
        setPhotos((prev) => (shown === prev ? prev : shown))
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return
        if (err instanceof UnauthorizedError) return
        // other load errors: keep the phone's copy on screen
      })
    return () => {
      done = true
      controller.abort()
    }
  }, [tripId, dayId, reloadKey])

  // Photos waiting in the offline queue, as thumbnails from the files themselves.
  useEffect(() => {
    let done = false
    let urls: string[] = []
    void pendingPhotos(tripId, dayId).then((list) => {
      if (done) return
      urls = list.map((p) => URL.createObjectURL(p.file))
      setWaiting(list.map((p, i) => ({ id: p.id, url: urls[i] })))
    })
    void pendingPhotoDeletes(tripId, dayId).then((ids) => {
      if (!done) setDeletedIds(ids)
    })
    return () => {
      done = true
      urls.forEach((u) => URL.revokeObjectURL(u))
    }
  }, [tripId, dayId, reloadKey])

  // When queued uploads go through, show them as real photos.
  useEffect(() => {
    const onSynced = () => setReloadKey((k) => k + 1)
    window.addEventListener(SYNCED_EVENT, onSynced)
    return () => window.removeEventListener(SYNCED_EVENT, onSynced)
  }, [])

  // Write the list through to the on-device cache on every change (load, upload,
  // delete) so a collapsed DayDiary row can show a photo count without a request.
  useEffect(() => {
    if (photosKey === `${tripId}/${dayId}` && (loadedRef.current || photos.length > 0)) {
      shownLists.set(photosKey, photos)
    }
  }, [photos, photosKey, tripId, dayId])

  useEffect(() => {
    if (!loadedRef.current) return
    void writeCache(cacheKeys.photos(tripId, dayId), photos)
  }, [photos, tripId, dayId])

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return
    setCapError(null)

    for (const file of Array.from(files)) {
      const uploadId = crypto.randomUUID()
      const item: UploadItem = {
        id: uploadId,
        file,
        caption: '',
        progress: 'uploading',
      }
      setUploads((prev) => [...prev, item])

      try {
        // onBeforeUpload runs before the online check so the journal entry
        // upsert (if any) is enqueued with a lower seq than the photo upload.
        // The replay queue is sequential and sorted by seq, so the entry is
        // guaranteed to exist on the server before the photo upload replays.
        if (onBeforeUpload) await onBeforeUpload()
        // keepOnPhone queues the file (a File persists in IndexedDB) to upload
        // when the connection works, and shows it straight away.
        const keepOnPhone = async () => {
          await enqueue('uploadPhoto', { tripId, dayId, file })
          window.dispatchEvent(new CustomEvent(QUEUED_EVENT))
          setUploads((prev) => prev.filter((u) => u.id !== uploadId))
          setReloadKey((k) => k + 1)
        }
        const queueBusy = await getAll().then(
          (all) => all.length > 0,
          () => false,
        )
        if (!navigator.onLine || queueBusy) {
          await keepOnPhone()
          continue
        }
        let photo: Photo
        try {
          photo = await withTimeout(uploadPhoto(tripId, dayId, file), UPLOAD_TIMEOUT_MS)
        } catch (err) {
          // Plane or hotel wifi: online on paper, nothing gets through.
          if (isNetworkFailure(err)) {
            await keepOnPhone()
            continue
          }
          throw err
        }
        // Keep the file itself as this photo's offline copy — no need to
        // download what this phone just sent.
        void rememberPhoto(photo.storage_url, file)
        setPhotos((prev) => [...prev, photo])
        setUploads((prev) => prev.filter((u) => u.id !== uploadId))
        onPhotoChange?.()
      } catch (err) {
        if (err instanceof PhotoCapExceededError) {
          setCapError(err.serverMessage)
          setUploads((prev) => prev.filter((u) => u.id !== uploadId))
          break
        }
        setUploads((prev) =>
          prev.map((u) =>
            u.id === uploadId ? { ...u, progress: 'error', errorMsg: 'Upload failed' } : u,
          ),
        )
      }
    }
  }

  // handleDelete removes the photo at once; without a connection the delete is
  // kept on the phone (the photo stays hidden) and synced later.
  async function handleDelete(photo: Photo) {
    setLightbox(null)
    setCapError(null)
    setPhotos((prev) => prev.filter((p) => p.id !== photo.id))
    try {
      const result = await deletePhotoOrQueue(tripId, dayId, photo.id)
      if (result === 'queued') setReloadKey((k) => k + 1)
      else onPhotoChange?.()
    } catch {
      setPhotos((prev) => [...prev, photo])
      setCapError('Couldn’t delete the photo. Try again.')
    }
  }

  const shown = photos.filter((p) => !deletedIds.has(p.id))
  // Photos waiting to upload open in the viewer too (from the file on the
  // phone), after the uploaded ones — swipe moves across both.
  const waitingPhotos: Photo[] = waiting.map((w) => ({
    id: w.id,
    journal_entry_id: '',
    storage_url: w.url,
    thumbnail_url: '',
    caption: '',
    size_bytes: 0,
    created_at: '',
  }))
  const waitingIds = new Set(waiting.map((w) => w.id))
  const viewable = [...shown, ...waitingPhotos]

  async function removeWaiting(id: string) {
    await remove(id)
    setReloadKey((k) => k + 1)
  }

  const hasContent = shown.length > 0 || uploads.length > 0 || waiting.length > 0

  return (
    <div className="photo-grid-section">
      {capError && (
        <p role="alert" className="photo-cap-error">
          {capError}
        </p>
      )}

      {hasContent && (
        <div className="photo-grid">
          {shown.map((p) => (
            <PhotoThumb
              key={p.id}
              photo={p}
              onOpen={() => setLightbox({ photo: p, confirm: false })}
              onDelete={() => setLightbox({ photo: p, confirm: true })}
              readOnly={readOnly}
            />
          ))}
          {waiting.map((w) => (
            <div key={w.id} className="photo-thumb photo-thumb--waiting">
              <button
                type="button"
                className="photo-thumb-btn"
                aria-label="View photo waiting to upload"
                onClick={() =>
                  setLightbox({ photo: waitingPhotos.find((p) => p.id === w.id)!, confirm: false })
                }
              >
                <img src={w.url} alt="" className="photo-thumb-img photo-thumb-img--loaded" />
              </button>
              <span className="photo-waiting-badge">Waiting to upload</span>
              {!readOnly && (
                <button
                  type="button"
                  className="photo-thumb-delete"
                  aria-label="Remove photo waiting to upload"
                  onClick={() => void removeWaiting(w.id)}
                >
                  ✕
                </button>
              )}
            </div>
          ))}
          {uploads.map((u) => (
            <div key={u.id} className="photo-thumb photo-thumb--uploading">
              <div className="photo-thumb-progress">
                {u.progress === 'uploading' && (
                  <span className="photo-upload-spinner" aria-label="Uploading…" />
                )}
                {u.progress === 'error' && (
                  <span className="photo-upload-error" aria-live="polite">
                    {u.errorMsg ?? 'Failed'}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {!readOnly && (
        <>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="photo-file-input"
            aria-label="Attach photos"
            onChange={(e) => void handleFiles(e.target.files)}
          />
          <button
            type="button"
            className="photo-attach-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            + Attach photos
          </button>
        </>
      )}

      {lightbox && (
        <PhotoLightbox
          key={`${lightbox.photo.id}-${lightbox.confirm}`}
          photo={lightbox.photo}
          confirmFirst={lightbox.confirm}
          photos={viewable}
          waitingIds={waitingIds}
          onNavigate={(p) => setLightbox({ photo: p, confirm: false })}
          onClose={() => setLightbox(null)}
          onDelete={
            readOnly
              ? undefined
              : () => {
                  const p = lightbox.photo
                  if (waitingIds.has(p.id)) {
                    setLightbox(null)
                    void removeWaiting(p.id)
                  } else void handleDelete(p)
                }
          }
        />
      )}
    </div>
  )
}
