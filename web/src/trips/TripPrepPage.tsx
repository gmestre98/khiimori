import { useState } from 'react'
import { useParams } from 'react-router-dom'
import { TripPackingPage } from './TripPackingPage'
import { TripTodos } from './TripTodos'
import { usePrepPeople } from '../prep/prepPeople'
import { JournalMark } from '../journal/JournalMark'
import '../journal/journalPeople.css'

type PrepTab = 'todos' | 'packing'

// TripPrepPage is the trip's Prep tab (/trips/:id/packing): a To-dos | Packing
// switch. To-dos are the things to sort out for the trip, with optional
// deadlines; Packing is the packing list with its templates. With a list each,
// chips pick whose lists to show: everyone's, one person's, or Shared.
export function TripPrepPage() {
  const { tripId } = useParams<{ tripId: string }>()
  const [tab, setTab] = useState<PrepTab>('todos')
  const pp = usePrepPeople(tripId ?? '')
  // null = everyone; a user id; '' = Shared.
  const [who, setWho] = useState<string | null>(null)
  const each = pp.each && !!tripId
  return (
    <section className="fg-screen prep-page" aria-labelledby="prep-title">
      <h1 id="prep-title" className="fg-page-title">
        Prep
      </h1>
      <div className="seg seg--block" role="group" aria-label="Prep lists">
        <button
          type="button"
          className="seg-btn"
          aria-pressed={tab === 'todos'}
          onClick={() => setTab('todos')}
        >
          To-dos
        </button>
        <button
          type="button"
          className="seg-btn"
          aria-pressed={tab === 'packing'}
          onClick={() => setTab('packing')}
        >
          Packing
        </button>
      </div>
      {each && (
        <div className="jp-chips prep-chips" role="group" aria-label="Whose list">
          <button
            type="button"
            className="jp-chip"
            aria-pressed={who === null}
            onClick={() => setWho(null)}
          >
            Everyone
          </button>
          {pp.lists.map((p) => (
            <button
              key={p.id || 'shared'}
              type="button"
              className="jp-chip jp-chip--person"
              aria-pressed={who === p.id}
              onClick={() => setWho(p.id)}
            >
              <JournalMark person={p} />
              {p.name}
            </button>
          ))}
        </div>
      )}
      {tab === 'todos' ? (
        tripId ? (
          <TripTodos tripId={tripId} pp={each ? pp : undefined} who={who} />
        ) : null
      ) : (
        <TripPackingPage embedded pp={each ? pp : undefined} who={who} onPickWho={setWho} />
      )}
    </section>
  )
}
