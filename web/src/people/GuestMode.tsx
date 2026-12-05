import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DrawingPad } from './DrawingPad'
import { drawingToPng, type Stroke } from './drawing'
import { savePeopleNote } from './peopleStore'

// GuestMode is the locked screen the phone shows while someone the traveller
// met writes a note: write → (optional) draw → thank you. It covers the whole
// app, and Back doesn't leave it; only the owner holding the lock button (on
// the thank-you screen, or "hold to cancel" while writing) closes it.

const HOLD_MS = 900

// HoldButton runs onDone after a press is held for HOLD_MS (the ring fills);
// letting go early cancels. Works with touch, mouse and keyboard.
function HoldButton({
  label,
  onDone,
  small = false,
}: {
  label: string
  onDone: () => void
  small?: boolean
}) {
  const [holding, setHolding] = useState(false)
  const timer = useRef<number | null>(null)
  const start = () => {
    if (timer.current !== null) return
    setHolding(true)
    timer.current = window.setTimeout(() => {
      timer.current = null
      setHolding(false)
      onDone()
    }, HOLD_MS)
  }
  const stop = () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
    setHolding(false)
  }
  useEffect(() => stop, [])
  return (
    <button
      type="button"
      className={`guest-hold${small ? ' guest-hold--small' : ''}${holding ? ' is-holding' : ''}`}
      aria-label={label}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) start()
      }}
      onKeyUp={stop}
      onContextMenu={(e) => e.preventDefault()}
    >
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <circle className="guest-hold-track" cx="24" cy="24" r="21" />
        <circle className="guest-hold-ring" cx="24" cy="24" r="21" />
        <rect x="17" y="22" width="14" height="11" rx="2" className="guest-hold-lock" />
        <path d="M19.5 22v-3a4.5 4.5 0 0 1 9 0v3" className="guest-hold-shackle" />
      </svg>
    </button>
  )
}

type Step = 'write' | 'draw' | 'thanks'

export function GuestMode({
  tripId,
  dayId,
  place,
  dateLabel,
  ownerName,
  onClose,
}: {
  tripId: string
  dayId: string
  // Where and when, stamped on the page ("Saint-Louis", "2 Dec").
  place: string
  dateLabel: string
  ownerName: string
  onClose: () => void
}) {
  const [step, setStep] = useState<Step>('write')
  const [body, setBody] = useState('')
  const [name, setName] = useState('')
  const [from, setFrom] = useState('')
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const [aspect, setAspect] = useState(1.4)
  const [preview, setPreview] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ name: string; body: string; drawing: string | null } | null>(
    null,
  )

  // Lock: no page scroll behind, and Back stays on this screen.
  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    window.history.pushState({ khiimoriGuest: true }, '')
    const hold = () => window.history.pushState({ khiimoriGuest: true }, '')
    window.addEventListener('popstate', hold)
    return () => {
      window.removeEventListener('popstate', hold)
      document.body.style.overflow = prevOverflow
      if ((window.history.state as { khiimoriGuest?: boolean } | null)?.khiimoriGuest) {
        window.history.back()
      }
    }
  }, [])

  // The drawing's thumbnail on the note page.
  useEffect(() => {
    if (strokes.length === 0) return
    let url: string | null = null
    let alive = true
    void drawingToPng(strokes, aspect, 400).then((b) => {
      if (!alive || !b) return
      url = URL.createObjectURL(b)
      setPreview(url)
    })
    return () => {
      alive = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [strokes, aspect])
  const drawingThumb = strokes.length > 0 ? preview : null

  // The thank-you card's drawing, released when the screen closes or resets.
  useEffect(() => {
    const url = saved?.drawing
    return () => {
      if (url) URL.revokeObjectURL(url)
    }
  }, [saved])

  const canSave = (body.trim() !== '' || strokes.length > 0) && !saving
  const owner = ownerName.trim() || 'the traveller'

  async function handleDone() {
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      const drawing = (await drawingToPng(strokes, aspect)) ?? undefined
      await savePeopleNote(tripId, dayId, {
        id: crypto.randomUUID(),
        body: body.trim(),
        name: name.trim(),
        from: from.trim(),
        drawing,
      })
      setSaved({
        name: name.trim(),
        body: body.trim(),
        drawing: drawing ? URL.createObjectURL(drawing) : null,
      })
      setStep('thanks')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t save the note. Try again.')
    } finally {
      setSaving(false)
    }
  }

  function another() {
    setBody('')
    setName('')
    setFrom('')
    setStrokes([])
    setSaved(null)
    setError(null)
    setStep('write')
  }

  const screen =
    step === 'thanks' && saved ? (
      <div className="guest guest--thanks" role="dialog" aria-modal="true" aria-label="Thank you">
        <figure className="guest-thanks-card">
          {saved.body && <blockquote>“{saved.body}”</blockquote>}
          {saved.drawing && <img src={saved.drawing} alt="Your drawing" />}
          <figcaption>
            {[saved.name, place, dateLabel].filter(Boolean).join(' · ').toUpperCase()}
          </figcaption>
        </figure>
        <h1 className="guest-thanks-title">
          {saved.name ? `Thank you, ${saved.name}!` : 'Thank you!'}
        </h1>
        <p className="guest-thanks-text">
          Your note is in the journal. Please give the phone back to {owner}.
        </p>
        <button type="button" className="guest-btn-outline" onClick={another}>
          Someone else wants to write
        </button>
        <div className="guest-spacer" />
        <HoldButton label="Hold to unlock and return to your trip" onDone={onClose} />
        <span className="guest-hold-label">{owner.toUpperCase()} · HOLD TO UNLOCK</span>
      </div>
    ) : step === 'draw' ? (
      <div className="guest" role="dialog" aria-modal="true" aria-label="Draw something">
        <div className="guest-top">
          <button type="button" className="guest-back" onClick={() => setStep('write')}>
            ‹ Back to the note
          </button>
          <span className="guest-eyebrow">DRAWING</span>
        </div>
        <h1 className="guest-title guest-title--small">Draw with your finger</h1>
        <DrawingPad strokes={strokes} onChange={setStrokes} onAspect={setAspect} />
        <button type="button" className="guest-btn-primary" onClick={() => setStep('write')}>
          {strokes.length > 0 ? 'Keep the drawing' : 'Back without a drawing'}
        </button>
      </div>
    ) : (
      <div className="guest" role="dialog" aria-modal="true" aria-label="Write a note">
        <div className="guest-top">
          <span className="guest-stamp">
            {[place, dateLabel].filter(Boolean).join(' · ').toUpperCase()}
          </span>
          <div className="guest-cancel">
            <span className="guest-hold-label">HOLD TO CANCEL</span>
            <HoldButton small label="Hold to cancel and return to your trip" onDone={onClose} />
          </div>
        </div>
        <div className="guest-heading">
          <h1 className="guest-title">Write something for {owner}’s trip</h1>
          <p className="guest-sub">A tip, a memory, a hello — anything, in any language.</p>
        </div>
        <div className="guest-paper">
          <label htmlFor="guest-msg" className="guest-eyebrow">
            YOUR NOTE
          </label>
          <textarea
            id="guest-msg"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={2000}
          />
        </div>
        <button type="button" className="guest-draw-btn" onClick={() => setStep('draw')}>
          {drawingThumb ? (
            <img src={drawingThumb} alt="" className="guest-draw-thumb" />
          ) : (
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 17c3-4 6 3 9-1s5-7 9-3" />
              <circle cx="7" cy="7" r="2.5" />
            </svg>
          )}
          <span>{strokes.length > 0 ? 'Edit the drawing' : 'Add a drawing'}</span>
          <span className="guest-optional">optional</span>
        </button>
        <div className="guest-fields">
          <div className="guest-field">
            <label htmlFor="guest-name" className="guest-eyebrow">
              YOUR NAME
            </label>
            <input
              id="guest-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={80}
              autoComplete="off"
            />
          </div>
          <div className="guest-field">
            <label htmlFor="guest-from" className="guest-eyebrow">
              FROM (OPTIONAL)
            </label>
            <input
              id="guest-from"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              maxLength={80}
              autoComplete="off"
            />
          </div>
        </div>
        {error && (
          <p role="alert" className="guest-error">
            {error}
          </p>
        )}
        <button
          type="button"
          className="guest-btn-primary"
          disabled={!canSave}
          onClick={() => void handleDone()}
        >
          {saving ? 'Saving…' : 'Done'}
        </button>
      </div>
    )

  return createPortal(<div className="guest-overlay">{screen}</div>, document.body)
}
