import { useEffect, useRef, useState, type FormEvent } from 'react'
import { UnauthorizedError, fetchTrips, type Trip } from '../lib/api'
import { Button, Sheet } from '../components/ui'
import { ExportDialog } from './ExportDialog'
import type { BuildProgress, BuiltPage } from './tripPage/buildTripPage'
import {
  ASK_ABOVE_BYTES,
  estimateSize,
  formatSize,
  type PhotoQuality,
  type SizeEstimate,
} from './tripPage/photoPlan'
import type { TripPageData, TripPageOptions } from './tripPage/tripPageData'
import './tripExport.css'

type Step =
  | { kind: 'choose'; error?: string }
  | { kind: 'reading'; trip?: { n: number; total: number } }
  | { kind: 'size'; data: TripPageData[]; estimate: SizeEstimate }
  | { kind: 'making'; progress: BuildProgress | null }
  | { kind: 'ready'; page: BuiltPage; url: string }

const SHARES = [10, 20, 50, 100]

// Files above this are likely to be hard work for a phone's browser.
const BIG_FILE_BYTES = 300_000_000

const INCLUDE: { key: keyof TripPageOptions; label: string }[] = [
  { key: 'photos', label: 'Photos' },
  { key: 'diary', label: 'Diary' },
  { key: 'people', label: 'People notes' },
  { key: 'prices', label: 'Budget and prices' },
]

function canShare(file: File): boolean {
  try {
    return typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [file] })
  } catch {
    return false
  }
}

// keepAwake stops the phone locking (and pausing the export) while it's made.
async function keepAwake(): Promise<() => void> {
  try {
    const lock = await navigator.wakeLock.request('screen')
    return () => void lock.release().catch(() => {})
  } catch {
    return () => {}
  }
}

// TripExportDialog exports a trip, or every trip when none is given: as a web page
// made on this phone — a single file to keep or send — or as a Google Doc
// (ExportDialog).
export function TripExportDialog({ trip, onClose }: { trip?: Trip; onClose: () => void }) {
  const name = trip ? trip.name : 'all trips'
  const [format, setFormat] = useState<'page' | 'doc'>('page')
  const [inDocs, setInDocs] = useState(false)
  const [include, setInclude] = useState<TripPageOptions>({
    photos: true,
    diary: true,
    people: true,
    prices: true,
  })
  const [quality, setQuality] = useState<PhotoQuality>('phone')
  const [step, setStep] = useState<Step>({ kind: 'choose' })
  const [shareFailed, setShareFailed] = useState(false)
  const running = useRef<AbortController | null>(null)
  const pageUrl = useRef<string | null>(null)

  // Leaving stops whatever is running and lets go of the file.
  useEffect(
    () => () => {
      running.current?.abort()
      if (pageUrl.current) URL.revokeObjectURL(pageUrl.current)
    },
    [],
  )

  function start(): AbortSignal {
    running.current?.abort()
    running.current = new AbortController()
    return running.current.signal
  }

  function fail(err: unknown, signal: AbortSignal) {
    if (signal.aborted || err instanceof UnauthorizedError) return
    // The reason goes along: without it a fault of ours passes for bad wifi.
    const reason = err instanceof Error ? err.message : String(err)
    setStep({
      kind: 'choose',
      error: `Couldn’t make the page. Try again, and check your connection if it keeps happening. (${reason})`,
    })
  }

  function backToChoices() {
    running.current?.abort()
    setStep({ kind: 'choose' })
  }

  async function read() {
    const signal = start()
    setStep({ kind: 'reading' })
    try {
      const [{ loadAllTrips, loadTripPage }, { pageBaseBytes }] = await Promise.all([
        import('./tripPage/tripPageData'),
        import('./tripPage/buildTripPage'),
      ])
      const data = trip
        ? [await loadTripPage(trip, include, signal)]
        : await loadAllTrips(await fetchTrips(signal), include, signal, (n, total) => {
            if (!signal.aborted) setStep({ kind: 'reading', trip: { n, total } })
          })
      if (signal.aborted) return
      if (data.length === 0) {
        setStep({ kind: 'choose', error: 'You have no trips to export yet.' })
        return
      }
      const estimate = estimateSize(
        data.flatMap((t) => t.days.map((d) => d.photos)),
        quality,
        pageBaseBytes(data),
      )
      if (estimate.full > ASK_ABOVE_BYTES) setStep({ kind: 'size', data, estimate })
      else await make(data, Infinity)
    } catch (err) {
      fail(err, signal)
    }
  }

  async function make(data: TripPageData[], limit: number) {
    const signal = start()
    setStep({ kind: 'making', progress: null })
    const release = await keepAwake()
    try {
      const { buildTripPage } = await import('./tripPage/buildTripPage')
      const page = await buildTripPage(data, {
        quality,
        limit,
        signal,
        all: !trip,
        onProgress: (progress) => {
          if (!signal.aborted) setStep({ kind: 'making', progress })
        },
      })
      if (signal.aborted) return
      if (pageUrl.current) URL.revokeObjectURL(pageUrl.current)
      pageUrl.current = URL.createObjectURL(page.file)
      setShareFailed(false)
      setStep({ kind: 'ready', page, url: pageUrl.current })
    } catch (err) {
      fail(err, signal)
    } finally {
      release()
    }
  }

  async function share(file: File) {
    setShareFailed(false)
    try {
      await navigator.share({ files: [file], title: trip ? trip.name : 'My trips' })
    } catch (err) {
      // Closing the phone's share menu is not a failure.
      if (!(err instanceof DOMException && err.name === 'AbortError')) setShareFailed(true)
    }
  }

  if (inDocs) {
    return trip ? (
      <ExportDialog tripId={trip.id} tripName={trip.name} open onClose={onClose} />
    ) : (
      <ExportDialog allTrips open onClose={onClose} />
    )
  }

  return (
    <Sheet open onClose={onClose} title={`Export ${name}`}>
      <div className="trip-export">
        {step.kind === 'choose' && (
          <form
            className="trip-export"
            onSubmit={(e) => {
              e.preventDefault()
              if (format === 'doc') setInDocs(true)
              else void read()
            }}
          >
            <h2 className="trip-export-title">Export {name}</h2>
            <fieldset className="trip-export-group">
              <legend className="visually-hidden">Export as</legend>
              <label className="trip-export-choice">
                <input
                  type="radio"
                  name="export-format"
                  checked={format === 'page'}
                  onChange={() => setFormat('page')}
                />
                <span>
                  <b>Web page</b>
                  <span>
                    {trip
                      ? 'One file to keep on your phone or send to someone. Opens without internet.'
                      : 'One file with every trip, to keep or send. Opens without internet.'}
                  </span>
                </span>
              </label>
              <label className="trip-export-choice">
                <input
                  type="radio"
                  name="export-format"
                  checked={format === 'doc'}
                  onChange={() => setFormat('doc')}
                />
                <span>
                  <b>Google Docs</b>
                  <span>A document in your Drive that you can edit.</span>
                </span>
              </label>
            </fieldset>
            {format === 'page' && (
              <>
                <fieldset className="trip-export-group trip-export-include">
                  <legend>Include</legend>
                  {INCLUDE.map(({ key, label }) => (
                    <label key={key}>
                      {label}
                      <input
                        type="checkbox"
                        checked={include[key]}
                        onChange={(e) => setInclude({ ...include, [key]: e.target.checked })}
                      />
                    </label>
                  ))}
                </fieldset>
                {include.photos && (
                  <div className="trip-export-quality">
                    <div className="seg seg--block" role="group" aria-label="Photo quality">
                      <button
                        type="button"
                        className="seg-btn"
                        aria-pressed={quality === 'phone'}
                        onClick={() => setQuality('phone')}
                      >
                        Phone quality
                      </button>
                      <button
                        type="button"
                        className="seg-btn"
                        aria-pressed={quality === 'original'}
                        onClick={() => setQuality('original')}
                      >
                        Original quality
                      </button>
                    </div>
                    <p className="trip-export-note">
                      {quality === 'phone'
                        ? 'Sharp on a phone, and a much smaller file.'
                        : 'Photos exactly as you added them. Files can get very big.'}
                    </p>
                  </div>
                )}
              </>
            )}
            {step.error && (
              <p role="alert" className="auth-error">
                {step.error}
              </p>
            )}
            <Button type="submit">{format === 'page' ? 'Make the page' : 'Continue'}</Button>
          </form>
        )}

        {step.kind === 'reading' && (
          <Working
            title={trip ? 'Reading your trip…' : 'Reading your trips…'}
            detail={step.trip && `Trip ${step.trip.n} of ${step.trip.total}`}
            progress={step.trip ? (step.trip.n - 1) / step.trip.total : null}
            onCancel={backToChoices}
          />
        )}

        {step.kind === 'size' && (
          <SizeStep
            all={!trip}
            estimate={step.estimate}
            onBack={backToChoices}
            onPick={(limit) => void make(step.data, limit)}
          />
        )}

        {step.kind === 'making' && (
          <Working
            title="Making your page…"
            detail={
              step.progress
                ? `${step.progress.photos} ${step.progress.photos === 1 ? 'photo' : 'photos'} added. Keep Khiimori open until it’s done.`
                : 'Keep Khiimori open until it’s done.'
            }
            progress={step.progress?.done ?? 0}
            onCancel={backToChoices}
          />
        )}

        {step.kind === 'ready' && (
          <>
            <h2 className="trip-export-title" role="status">
              {trip ? 'Your trip page is ready' : 'Your trips are ready'}
            </h2>
            <div className="trip-export-file">
              <b>{step.page.file.name}</b>
              <span>
                {formatSize(step.page.file.size)}
                {step.page.photosTotal > 0 &&
                  (step.page.photosIn < step.page.photosTotal
                    ? ` · ${step.page.photosIn} of ${step.page.photosTotal} photos`
                    : ` · ${step.page.photosTotal} ${step.page.photosTotal === 1 ? 'photo' : 'photos'}`)}
              </span>
            </div>
            {step.page.failed > 0 && (
              <p role="alert" className="auth-error">
                {step.page.failed === 1
                  ? '1 picture couldn’t be downloaded and isn’t in the page.'
                  : `${step.page.failed} pictures couldn’t be downloaded and aren’t in the page.`}
              </p>
            )}
            <p className="trip-export-note">
              This is a copy of {trip ? 'the trip as it is' : 'your trips as they are'} now. Anyone
              you send it to can read everything in it.
            </p>
            {shareFailed && (
              <p role="alert" className="auth-error">
                Your phone couldn’t share this file. Save it first, then send it from your files.
              </p>
            )}
            <div className="trip-export-actions">
              {canShare(step.page.file) && (
                <Button onClick={() => void share(step.page.file)}>Save or send</Button>
              )}
              <a
                className={canShare(step.page.file) ? 'btn-secondary' : 'btn-primary'}
                href={step.url}
                download={step.page.file.name}
              >
                Download to this device
              </a>
              <a className="btn-secondary" href={step.url} target="_blank" rel="noreferrer">
                Open it now
              </a>
              <Button variant="ghost" onClick={backToChoices}>
                Change what’s included
              </Button>
            </div>
          </>
        )}
      </div>
    </Sheet>
  )
}

function Working({
  title,
  detail,
  progress,
  onCancel,
}: {
  title: string
  detail?: string
  progress: number | null
  onCancel: () => void
}) {
  return (
    <>
      <h2 className="trip-export-title" role="status">
        {title}
      </h2>
      {progress !== null && <progress className="trip-export-progress" value={progress} max={1} />}
      {detail && <p className="trip-export-note">{detail}</p>}
      <Button variant="secondary" onClick={onCancel}>
        Cancel
      </Button>
    </>
  )
}

// SizeStep asks how big the file may be when there are a lot of photos.
function SizeStep({
  all,
  estimate,
  onPick,
  onBack,
}: {
  all: boolean
  estimate: SizeEstimate
  onPick: (limit: number) => void
  onBack: () => void
}) {
  // Starts on the most that a phone still opens well.
  const [choice, setChoice] = useState<number | 'custom'>(
    () => SHARES.findLast((s) => (estimate.full * s) / 100 <= BIG_FILE_BYTES) ?? SHARES[0],
  )
  const [custom, setCustom] = useState('')
  const [asked, setAsked] = useState(false)

  const customBytes = Number(custom.replace(',', '.')) * 1e6
  // A file can't be smaller than one photo per day.
  const sizeOf = (share: number) => Math.max(estimate.smallest, (estimate.full * share) / 100)
  const limit = choice === 'custom' ? customBytes : sizeOf(choice)
  const tooSmall = !(customBytes >= estimate.smallest)
  const photosAt = (bytes: number) => {
    const n = estimate.keptWithin(bytes)
    return n >= estimate.photos ? `all ${n} photos` : `about ${n} of ${estimate.photos} photos`
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    setAsked(true)
    if (choice === 'custom' && tooSmall) return
    // Everything really means everything, however the estimate turns out.
    onPick(choice === 100 ? Infinity : limit)
  }

  return (
    <form className="trip-export" onSubmit={submit} noValidate>
      <h2 className="trip-export-title">
        {all ? 'Your trips have' : 'This trip has'} a lot of photos
      </h2>
      <p className="trip-export-note">
        With all {estimate.photos} photos the file is about {formatSize(estimate.full)}. How big can
        it be? Days with the most photos lose some first, and every day keeps at least one.
      </p>
      <fieldset className="trip-export-group">
        <legend className="visually-hidden">File size</legend>
        {SHARES.map((share) => (
          <label key={share} className="trip-export-choice">
            <input
              type="radio"
              name="export-size"
              checked={choice === share}
              onChange={() => setChoice(share)}
            />
            <span>
              <b>
                {share}% · {formatSize(sizeOf(share))}
              </b>
              <span>{photosAt(share === 100 ? Infinity : sizeOf(share))}</span>
            </span>
          </label>
        ))}
        <label className="trip-export-choice">
          <input
            type="radio"
            name="export-size"
            checked={choice === 'custom'}
            onChange={() => setChoice('custom')}
          />
          <span>
            <b>Custom</b>
            <span>
              {choice === 'custom' && !tooSmall ? photosAt(customBytes) : 'Choose your own size'}
            </span>
          </span>
        </label>
      </fieldset>
      {choice === 'custom' && (
        <label className="trip-export-custom">
          Biggest size, in MB
          <input
            type="text"
            inputMode="decimal"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            aria-invalid={asked && tooSmall}
          />
        </label>
      )}
      {choice === 'custom' && asked && tooSmall && (
        <p role="alert" className="auth-error">
          The smallest this file can be is {Math.ceil(estimate.smallest / 1e6)} MB, with one photo
          per day.
        </p>
      )}
      {limit > BIG_FILE_BYTES && (
        <p className="trip-export-warning">
          Phones can struggle to open a file this big. A smaller size is safer for sending.
        </p>
      )}
      <div className="trip-export-actions">
        <Button type="submit">Make the page</Button>
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
      </div>
    </form>
  )
}
