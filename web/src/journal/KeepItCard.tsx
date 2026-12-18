import { useState } from 'react'
import { setJournalMode, setJournalPrivate, type JournalMode } from '../lib/api'
import { Sheet } from '../components/ui/Sheet'
import { saveJournalSettings, useJournalPeople } from './journalPeople'
import './journalPeople.css'

// KeepItCard is the Sharing page's "How you keep it" card: whether the trip
// keeps one journal Together or one Each person (the owner chooses), and —
// with a journal each — whether the others can read yours. Prep and Money get
// the same choice next.
export function KeepItCard({ tripId }: { tripId: string }) {
  const jp = useJournalPeople(tripId)
  const { settings } = jp
  const [confirm, setConfirm] = useState<JournalMode | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function apply(change: () => ReturnType<typeof setJournalMode>) {
    setBusy(true)
    setError(null)
    try {
      await saveJournalSettings(tripId, await change())
      setConfirm(null)
    } catch {
      setError('Couldn’t save that. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  const option = (mode: JournalMode, label: string) => {
    const on = settings.mode === mode
    return (
      <button
        type="button"
        role="radio"
        aria-checked={on}
        className={on ? 'segmented-btn segmented-btn--active' : 'segmented-btn'}
        disabled={!jp.isOwner || busy}
        onClick={() => !on && setConfirm(mode)}
      >
        {label}
      </button>
    )
  }

  const writers = jp.people.filter((p) => p.writes && !p.isMe)
  const others = writers.map((p) => p.name).join(' and ') || 'the others'

  return (
    <section aria-labelledby="keep-it-title" className="keep-it card">
      <h2 id="keep-it-title" className="eyebrow">
        How you keep it
      </h2>
      <div className="keep-it-row">
        <span className="keep-it-name" id="keep-journal">
          Journal
        </span>
        <div className="segmented" role="radiogroup" aria-labelledby="keep-journal">
          {option('together', 'Together')}
          {option('each', 'Each person')}
        </div>
        <p className="keep-it-hint">
          {jp.each
            ? 'Everyone writes their own days, adds their own photos and collects their own People notes.'
            : 'One journal for the trip. Anyone who can edit writes in it — good for couples.'}
        </p>
      </div>
      {jp.each && jp.canWrite && (
        <div className="keep-it-row keep-it-row--switch">
          <span className="keep-it-switch-text">
            <span className="keep-it-name" id="keep-readable">
              Others can read my journal
            </span>
            <span className="keep-it-hint" id="keep-readable-hint">
              Your days, photos and People notes. Off: only you see them.
            </span>
          </span>
          <button
            type="button"
            role="switch"
            className="keep-it-switch"
            aria-checked={!settings.private}
            aria-labelledby="keep-readable"
            aria-describedby="keep-readable-hint"
            disabled={busy}
            onClick={() => void apply(() => setJournalPrivate(tripId, !settings.private))}
          >
            <span className="keep-it-knob" />
          </button>
        </div>
      )}
      {(['Prep', 'Money'] as const).map((name) => (
        <div key={name} className="keep-it-row keep-it-row--soon" aria-disabled="true">
          <span className="keep-it-name">
            {name} <span className="keep-it-next">Next</span>
          </span>
          <p className="keep-it-hint">Kept together for now — the same choice is coming.</p>
        </div>
      ))}
      <p className="keep-it-foot">
        {jp.isOwner
          ? 'Only you, the trip owner, choose Together or Each person. Nothing written is lost when you switch.'
          : 'The trip owner chooses Together or Each person.'}
      </p>
      {error && (
        <p role="alert" className="fg-error">
          {error}
        </p>
      )}
      <Sheet
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm === 'each' ? 'Keep separate journals?' : 'Keep one journal together?'}
      >
        <div className="keep-it-sheet">
          <h2 className="sheet-title">
            {confirm === 'each' ? 'Keep separate journals?' : 'Keep one journal together?'}
          </h2>
          <p>
            {confirm === 'each'
              ? `From now on you and ${others} each write your own days, add your own photos and collect your own People notes. You can read each other’s unless someone keeps theirs private.`
              : 'From now on everyone writes in one shared journal again.'}
          </p>
          <p className="keep-it-note">
            {confirm === 'each'
              ? 'Days already written stay as they are, marked Together.'
              : 'What each person wrote stays, shown under their name — private journals stay private.'}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => confirm && void apply(() => setJournalMode(tripId, confirm))}
          >
            {busy ? 'Saving…' : confirm === 'each' ? 'Switch to each person' : 'Switch to together'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => setConfirm(null)}>
            {confirm === 'each' ? 'Keep writing together' : 'Keep a journal each'}
          </button>
        </div>
      </Sheet>
    </section>
  )
}
