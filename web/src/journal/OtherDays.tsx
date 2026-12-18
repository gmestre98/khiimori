import { useState } from 'react'
import { listOtherEntries, type JournalVoice } from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { useCachedResource } from '../lib/useCachedResource'
import { PreviewImage } from './PreviewImage'
import { JournalMark } from './JournalMark'
import { useJournalPeople, type JournalPerson } from './journalPeople'
import './journalPeople.css'

// OtherDays sits under your own day when the journal has more than one voice:
// the others' days (and the shared one) to read, a couple of lines each,
// opened in full on demand. Kept on the phone for reading offline.
export function OtherDays({ tripId, dayId }: { tripId: string; dayId: string }) {
  const jp = useJournalPeople(tripId)
  const { data } = useCachedResource(
    jp.split ? cacheKeys.journalOthers(tripId, dayId) : null,
    (signal) => listOtherEntries(tripId, dayId, signal),
  )
  const voices = (data ?? []).filter((v) => v.body.trim() !== '' || v.photos.length > 0)
  if (!jp.split || voices.length === 0) return null
  return (
    <section className="jp-others" aria-label="Other days">
      {voices.map((v) => (
        <OtherDay key={v.id} voice={v} person={jp.person(v.owner_id)} />
      ))}
    </section>
  )
}

function OtherDay({ voice, person }: { voice: JournalVoice; person: JournalPerson }) {
  const [open, setOpen] = useState(false)
  const n = voice.photos.length
  const whose = person.id === '' ? 'Written together' : `${person.name}’s day`
  const long = voice.body.length > 140 || voice.body.includes('\n')
  return (
    <article
      className="jp-other"
      style={{ '--jp-color': person.color } as React.CSSProperties}
      aria-label={whose}
    >
      <span className="jp-voice-label">
        <JournalMark person={person} /> {whose}
        {n > 0 && ` · ${n} ${n === 1 ? 'photo' : 'photos'}`}
      </span>
      {voice.body.trim() !== '' && (
        <p className={open ? 'jp-other-text' : 'jp-other-text jp-other-text--clamped'}>
          {voice.body}
        </p>
      )}
      {open && n > 0 && (
        <div className="journal-photo-grid">
          {voice.photos.map((p) => (
            <span key={p.id} className="journal-photo-tile">
              <PreviewImage
                src={p.thumbnail_url || p.storage_url}
                preview={p.preview}
                alt={p.caption || 'Photo'}
                previewClassName="trip-journal-thumb-preview"
                imgClassName="trip-journal-thumb-img"
                loadedClassName="trip-journal-thumb-img--loaded"
              />
            </span>
          ))}
        </div>
      )}
      {(long || n > 0) && (
        <button
          type="button"
          className="jp-other-more"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? 'Show less' : person.id === '' ? 'Read it all' : `Read ${person.name}’s day`}
        </button>
      )}
    </article>
  )
}

// OwnDayLabel says the editor above is yours, when there are other voices.
export function OwnDayLabel({ tripId }: { tripId: string }) {
  const jp = useJournalPeople(tripId)
  if (!jp.split || !jp.canWrite) return null
  const me = jp.person(jp.myOwner)
  return (
    <p
      className="jp-voice-label jp-own-label"
      style={{ '--jp-color': me.color } as React.CSSProperties}
    >
      <JournalMark person={me} /> {jp.each ? 'Your day' : 'Written together'}
    </p>
  )
}
