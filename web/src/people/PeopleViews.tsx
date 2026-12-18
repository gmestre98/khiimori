import { useContext, useState } from 'react'
import { AuthContext } from '../auth/AuthContext'
import { Sheet } from '../components/ui/Sheet'
import type { Day } from '../lib/api'
import { buildDayMetas, type DayMeta } from '../trips/tripDays'
import { GuestMode } from './GuestMode'
import { removePeopleNote, usePeople, type ShownNote } from './peopleStore'
import { useJournalPeople, type JournalPerson } from '../journal/journalPeople'
import { JournalMark } from '../journal/JournalMark'
import '../journal/journalPeople.css'
import { NoteText } from '../translate/NoteTranslate'
import './people.css'

// The People views: notes left by people the traveller met. On a day they sit
// under the journal with "Ask someone to write"; the trip's Journal ends with
// a People chapter holding them all, by day.

// A gentle, stable tilt per note so the cards look hand-placed.
function tilt(id: string): number {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0
  return ((Math.abs(h) % 7) - 3) * 0.4
}

function byline(n: ShownNote): string {
  return [n.author_name, n.author_from].filter(Boolean).join(' · ')
}

function shortDate(date: string): string {
  return new Date(date + 'T00:00:00').toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
  })
}

export function PeopleNoteCard({
  note,
  onOpen,
  collector,
}: {
  note: ShownNote
  onOpen: () => void
  // With a journal each: whose journal the note is in (marked on the card).
  collector?: JournalPerson
}) {
  const who = byline(note)
  return (
    <button
      type="button"
      className={`people-card${note.waiting ? ' people-card--waiting' : ''}`}
      style={{ transform: `rotate(${tilt(note.id)}deg)` }}
      onClick={onOpen}
      aria-label={`Note${note.author_name ? ` from ${note.author_name}` : ''}`}
    >
      {note.body && <span className="people-card-body">“{note.body}”</span>}
      {note.drawing_url && (
        <img src={note.drawing_url} alt="" className="people-card-drawing" loading="lazy" />
      )}
      {who && <span className="people-card-who">{who.toUpperCase()}</span>}
      {note.waiting && <span className="people-card-chip">Waiting to sync</span>}
      {collector && <JournalMark person={collector} className="people-card-mark" />}
    </button>
  )
}

// PeopleNoteSheet shows one note in full, with delete for those who can edit.
function PeopleNoteSheet({
  tripId,
  note,
  canEdit,
  canDelete = true,
  onClose,
}: {
  tripId: string
  note: ShownNote
  canEdit: boolean
  // With a journal each, only who collected a note may delete it.
  canDelete?: boolean
  onClose: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const who = byline(note)
  async function handleDelete() {
    try {
      await removePeopleNote(tripId, note)
      onClose()
    } catch {
      setError('Couldn’t delete the note. Try again.')
    }
  }
  return (
    <Sheet
      open
      onClose={onClose}
      title={note.author_name ? `Note from ${note.author_name}` : 'Note'}
    >
      <div className="people-sheet">
        {/* Words first, then the drawing below them. */}
        {note.body && <NoteText body={note.body} />}
        {note.drawing_url && (
          <img src={note.drawing_url} alt="Drawing" className="people-sheet-drawing" />
        )}
        <p className="people-sheet-who">
          {who || 'Someone you met'}
          {note.waiting ? ' · waiting to sync' : ''}
        </p>
        {error && (
          <p role="alert" className="fg-error">
            {error}
          </p>
        )}
        {canEdit &&
          canDelete &&
          (confirming ? (
            <div className="people-sheet-confirm" role="group" aria-label="Delete this note?">
              <span>Delete this note? This can’t be undone.</span>
              <button type="button" className="people-danger" onClick={() => void handleDelete()}>
                Delete
              </button>
              <button type="button" className="people-quiet" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="people-quiet" onClick={() => setConfirming(true)}>
              Delete note
            </button>
          ))}
      </div>
    </Sheet>
  )
}

function useOwnerFirstName(): string {
  const auth = useContext(AuthContext)
  return (auth?.user?.name ?? '').trim().split(/\s+/)[0] ?? ''
}

// AskSomeone is the "Ask someone to write" button: it hands the phone over to
// write on `day` (the guest screen). hint says which day the page is for.
export function AskSomeone({
  tripId,
  day,
  hint = 'Hands them a clean page for this day. The rest of your trip stays locked.',
}: {
  tripId: string
  day: Day
  hint?: string
}) {
  const [guest, setGuest] = useState(false)
  const owner = useOwnerFirstName()
  const meta = buildDayMetas([day.date], [day])[0]
  return (
    <>
      <button type="button" className="people-ask" onClick={() => setGuest(true)}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
        Ask someone to write
      </button>
      <p className="people-ask-hint">{hint}</p>
      {guest && (
        <GuestMode
          tripId={tripId}
          dayId={day.id}
          place={meta.place}
          dateLabel={shortDate(day.date)}
          ownerName={owner}
          onClose={() => setGuest(false)}
        />
      )}
    </>
  )
}

// DayPeople sits under a day's journal: that day's notes and the button that
// hands the phone over.
export function DayPeople({
  tripId,
  day,
  canEdit,
}: {
  tripId: string
  day: Day
  canEdit: boolean
}) {
  const { notes } = usePeople(tripId)
  const jp = useJournalPeople(tripId)
  const [open, setOpen] = useState<ShownNote | null>(null)
  const mine = (notes ?? []).filter((n) => n.day_id === day.id)

  return (
    <section className="day-people" aria-label="People you met">
      {mine.length > 0 && (
        <>
          <h3 className="fg-label">People you met · {mine.length}</h3>
          <div className="day-people-strip">
            {mine.map((n) => (
              <PeopleNoteCard
                key={n.id}
                note={n}
                onOpen={() => setOpen(n)}
                collector={jp.each ? jp.person(n.collected_by ?? jp.me) : undefined}
              />
            ))}
          </div>
        </>
      )}
      {canEdit && <AskSomeone tripId={tripId} day={day} />}
      {open && (
        <PeopleNoteSheet
          tripId={tripId}
          note={open}
          canEdit={canEdit}
          canDelete={!jp.each || (open.collected_by ?? jp.me) === jp.me}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  )
}

export const PEOPLE_ANCHOR = 'people-you-met'

// PeopleJump is the small "People · N ↓" button at the top of the Journal.
// onReveal runs first so a feed showing only some days renders the rest (and
// the chapter after them) before scrolling there.
export function PeopleJump({ count, onReveal }: { count: number; onReveal?: () => void }) {
  if (count === 0) return null
  return (
    <button
      type="button"
      className="people-jump"
      onClick={() => {
        onReveal?.()
        window.setTimeout(
          () =>
            document
              .getElementById(PEOPLE_ANCHOR)
              ?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
          50,
        )
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
      People · {count} ↓
    </button>
  )
}

// PeopleChapter closes the Journal: every note, grouped by day.
export function PeopleChapter({
  tripId,
  notes,
  metas,
  canEdit,
  collector,
  canDelete,
}: {
  tripId: string
  notes: ShownNote[]
  metas: DayMeta[]
  canEdit: boolean
  // With a journal each: whose journal each note is in, and which you may delete.
  collector?: (note: ShownNote) => JournalPerson
  canDelete?: (note: ShownNote) => boolean
}) {
  const [open, setOpen] = useState<ShownNote | null>(null)
  if (notes.length === 0) return null
  const groups = metas
    .filter((m) => m.day)
    .map((m) => ({ meta: m, notes: notes.filter((n) => n.day_id === m.day!.id) }))
    .filter((g) => g.notes.length > 0)
  return (
    <section id={PEOPLE_ANCHOR} className="people-chapter" aria-labelledby="people-chapter-title">
      <header className="people-chapter-head">
        <span className="fg-label">The last pages</span>
        <h2 id="people-chapter-title">People</h2>
        <p>
          {notes.length === 1
            ? '1 note from someone you met along the way'
            : `${notes.length} notes from people you met along the way`}
        </p>
      </header>
      {groups.map(({ meta, notes: dayNotes }) => (
        <div key={meta.date} className="people-chapter-day">
          <span className="people-chapter-day-label" style={{ color: meta.color || undefined }}>
            {shortDate(meta.date).toUpperCase()}
            {meta.title ? ` · ${meta.title.toUpperCase()}` : ''}
          </span>
          <div className="people-grid">
            {dayNotes.map((n) => (
              <PeopleNoteCard
                key={n.id}
                note={n}
                onOpen={() => setOpen(n)}
                collector={collector?.(n)}
              />
            ))}
          </div>
        </div>
      ))}
      {open && (
        <PeopleNoteSheet
          tripId={tripId}
          note={open}
          canEdit={canEdit}
          canDelete={canDelete ? canDelete(open) : true}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  )
}
