import { useState, type ReactNode } from 'react'
import {
  setJournalMode,
  setJournalPrivate,
  setPrepMode,
  setPrepPrivate,
  setMoneyMode,
  setMoneyPrivate,
  type JournalMode,
} from '../lib/api'
import { Sheet } from '../components/ui/Sheet'
import { saveJournalSettings, useJournalPeople } from './journalPeople'
import { savePrepSettings, usePrepPeople } from '../prep/prepPeople'
import { saveMoneySettings, useMoneyPeople } from '../money/moneyPeople'
import { Choices } from '../money/MoneyEach'
import { wholeChoices } from '../money/moneyChoices'
import './journalPeople.css'

type Kind = 'journal' | 'prep' | 'money'

// What each kept-together-or-each thing says, in the card and when switching.
const COPY: Record<
  Kind,
  {
    name: string
    together: string
    each: string
    readable: string
    readableHint: string
    toEach: (others: string) => string
    toEachNote: string
    toTogether: string
    toTogetherNote: string
    eachTitle: string
    togetherTitle: string
    keepTogether: string
    keepEach: string
  }
> = {
  journal: {
    name: 'Journal',
    together: 'One journal for the trip. Anyone who can edit writes in it — good for couples.',
    each: 'Everyone writes their own days, adds their own photos and collects their own People notes.',
    readable: 'Others can read my journal',
    readableHint: 'Your days, photos and People notes. Off: only you see them.',
    toEach: (others) =>
      `From now on you and ${others} each write your own days, add your own photos and collect your own People notes. You can read each other’s unless someone keeps theirs private.`,
    toEachNote: 'Days already written stay as they are, marked Together.',
    toTogether: 'From now on everyone writes in one shared journal again.',
    toTogetherNote:
      'What each person wrote stays, shown under their name — private journals stay private.',
    eachTitle: 'Keep separate journals?',
    togetherTitle: 'Keep one journal together?',
    keepTogether: 'Keep writing together',
    keepEach: 'Keep a journal each',
  },
  prep: {
    name: 'Prep',
    together: 'One list of to-dos and one packing list for everyone.',
    each: 'Everyone has their own to-dos and packs their own bag. Things for everyone stay Shared.',
    readable: 'Others can see my to-dos and bag',
    readableHint: 'Off: only you see your own; Shared stays for everyone.',
    toEach: (others) =>
      `You and ${others} each get your own to-dos and your own bag to pack. Anything for everyone goes on the Shared list.`,
    toEachNote:
      'The to-dos and things to pack you have now stay on the Shared list. Move any to your own with a tap.',
    toTogether: 'From now on everyone works from one list of to-dos and one packing list again.',
    toTogetherNote: 'Everyone’s own to-dos and things to pack join the one list.',
    eachTitle: 'Separate prep lists?',
    togetherTitle: 'One prep list together?',
    keepTogether: 'Keep one list together',
    keepEach: 'Keep a list each',
  },
  money: {
    name: 'Money',
    together: 'One budget and one pot for the trip — good for couples.',
    each: 'Everyone has their own budget. Shared costs are split, and the app keeps track of who owes whom.',
    readable: 'Others can see my spending',
    readableHint:
      'Your own budget and what only you paid for. Shared costs stay visible to everyone in them.',
    toEach: (others) =>
      `You and ${others} each get your own budget. When one of you pays for everyone, the app splits it and keeps track of who owes whom.`,
    toEachNote:
      'Anything you’ve already said who paid for stays as it is. Say who paid the rest on the Money tab to see who owes whom.',
    toTogether: 'From now on the trip has one budget and one pot again.',
    toTogetherNote: 'Who paid what is kept, in case you switch back.',
    eachTitle: 'Keep money separately?',
    togetherTitle: 'One budget together?',
    keepTogether: 'Keep one budget together',
    keepEach: 'Keep money separately',
  },
}

// KeepItCard is the Sharing page's "How you keep it" card: whether the trip
// keeps its journal, prep and money Together or Each person (the owner chooses),
// and — for each kept each — whether the others can see yours.
export function KeepItCard({ tripId }: { tripId: string }) {
  const jp = useJournalPeople(tripId)
  const pp = usePrepPeople(tripId)
  const mp = useMoneyPeople(tripId)
  const [error, setError] = useState<string | null>(null)
  // Switching money to each: whose what's so far is, and whose the budget is.
  const [existingFor, setExistingFor] = useState('')
  const [budgetFor, setBudgetFor] = useState('')
  const [budgetBusy, setBudgetBusy] = useState(false)

  async function changeBudgetFor(id: string) {
    setBudgetBusy(true)
    setError(null)
    try {
      saveMoneySettings(tripId, await setMoneyMode(tripId, 'each', { budget_for: id }))
    } catch {
      setError('Couldn’t save that. Check your connection and try again.')
    } finally {
      setBudgetBusy(false)
    }
  }
  const budgetOwner = mp.budgetFor ? mp.person(mp.budgetFor) : null

  const others =
    jp.people
      .filter((p) => p.writes && !p.isMe)
      .map((p) => p.name)
      .join(' and ') || 'the others'

  return (
    <section aria-labelledby="keep-it-title" className="keep-it card">
      <h2 id="keep-it-title" className="eyebrow">
        How you keep it
      </h2>
      <KeepRow
        kind="journal"
        each={jp.each}
        isPrivate={jp.settings.private}
        isOwner={jp.isOwner}
        canWrite={jp.canWrite}
        others={others}
        onError={setError}
        setMode={async (mode) => saveJournalSettings(tripId, await setJournalMode(tripId, mode))}
        setPrivate={async (p) => saveJournalSettings(tripId, await setJournalPrivate(tripId, p))}
      />
      <KeepRow
        kind="prep"
        each={pp.each}
        isPrivate={pp.settings.private}
        isOwner={pp.isOwner}
        canWrite={pp.canWrite}
        others={others}
        onError={setError}
        setMode={async (mode) => savePrepSettings(tripId, await setPrepMode(tripId, mode))}
        setPrivate={async (p) => savePrepSettings(tripId, await setPrepPrivate(tripId, p))}
      />
      <KeepRow
        kind="money"
        each={mp.each}
        isPrivate={mp.settings.private}
        isOwner={mp.isOwner}
        canWrite={mp.canWrite}
        others={others}
        onError={setError}
        setMode={async (mode) =>
          saveMoneySettings(
            tripId,
            await setMoneyMode(
              tripId,
              mode,
              mode === 'each' ? { existing_for: existingFor, budget_for: budgetFor } : {},
            ),
          )
        }
        setPrivate={async (p) => saveMoneySettings(tripId, await setMoneyPrivate(tripId, p))}
        onConfirm={() => {
          setExistingFor('')
          setBudgetFor(mp.budgetFor)
        }}
        eachChoices={
          mp.writers.length > 1 && (
            <>
              <Choices
                label="What’s booked and spent so far"
                options={wholeChoices(mp, 'Split equally')}
                value={existingFor}
                onChange={setExistingFor}
              />
              <Choices
                label="The budget"
                options={wholeChoices(mp, 'Split evenly')}
                value={budgetFor}
                onChange={setBudgetFor}
              />
            </>
          )
        }
        eachRow={
          mp.writers.length > 1 &&
          (mp.isOwner ? (
            <div className="keep-it-row" aria-busy={budgetBusy}>
              <Choices
                label="Budget"
                options={wholeChoices(mp, 'Split evenly')}
                value={mp.budgetFor}
                onChange={(id) => id !== mp.budgetFor && !budgetBusy && void changeBudgetFor(id)}
              />
            </div>
          ) : (
            <div className="keep-it-row">
              <span className="keep-it-name">Budget</span>
              <p className="keep-it-hint">
                {budgetOwner
                  ? `The trip’s budget is all ${budgetOwner.isMe ? 'yours' : `${budgetOwner.name}’s`}.`
                  : 'The trip’s budget is split evenly between you.'}
              </p>
            </div>
          ))
        }
      />
      <p className="keep-it-foot">
        {jp.isOwner
          ? 'Only you, the trip owner, choose Together or Each person. Nothing is lost when you switch.'
          : 'The trip owner chooses Together or Each person.'}
      </p>
      {error && (
        <p role="alert" className="fg-error">
          {error}
        </p>
      )}
    </section>
  )
}

function KeepRow({
  kind,
  each,
  isPrivate,
  isOwner,
  canWrite,
  others,
  onError,
  setMode,
  setPrivate,
  onConfirm,
  eachChoices,
  eachRow,
}: {
  kind: Kind
  each: boolean
  isPrivate: boolean
  isOwner: boolean
  canWrite: boolean
  others: string
  onError: (msg: string | null) => void
  setMode: (mode: JournalMode) => Promise<void>
  setPrivate: (isPrivate: boolean) => Promise<void>
  // Called as the switch sheet opens.
  onConfirm?: () => void
  // Choices asked on switching to each person, and a row shown while each.
  eachChoices?: ReactNode
  eachRow?: ReactNode
}) {
  const c = COPY[kind]
  const [confirm, setConfirm] = useState<JournalMode | null>(null)
  const [busy, setBusy] = useState(false)
  const mode: JournalMode = each ? 'each' : 'together'
  const id = `keep-${kind}`

  async function run(change: () => Promise<void>) {
    setBusy(true)
    onError(null)
    try {
      await change()
      setConfirm(null)
    } catch {
      onError('Couldn’t save that. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  const option = (m: JournalMode, label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={mode === m}
      className={mode === m ? 'segmented-btn segmented-btn--active' : 'segmented-btn'}
      disabled={!isOwner || busy}
      onClick={() => {
        if (mode === m) return
        onConfirm?.()
        setConfirm(m)
      }}
    >
      {label}
    </button>
  )

  return (
    <>
      <div className="keep-it-row">
        <span className="keep-it-name" id={id}>
          {c.name}
        </span>
        <div className="segmented" role="radiogroup" aria-labelledby={id}>
          {option('together', 'Together')}
          {option('each', 'Each person')}
        </div>
        <p className="keep-it-hint">{each ? c.each : c.together}</p>
      </div>
      {each && canWrite && (
        <div className="keep-it-row keep-it-row--switch">
          <span className="keep-it-switch-text">
            <span className="keep-it-name" id={`${id}-readable`}>
              {c.readable}
            </span>
            <span className="keep-it-hint" id={`${id}-readable-hint`}>
              {c.readableHint}
            </span>
          </span>
          <button
            type="button"
            role="switch"
            className="keep-it-switch"
            aria-checked={!isPrivate}
            aria-labelledby={`${id}-readable`}
            aria-describedby={`${id}-readable-hint`}
            disabled={busy}
            onClick={() => void run(() => setPrivate(!isPrivate))}
          >
            <span className="keep-it-knob" />
          </button>
        </div>
      )}
      {each && eachRow}
      <Sheet
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm === 'each' ? c.eachTitle : c.togetherTitle}
      >
        <div className="keep-it-sheet">
          <h2 className="sheet-title">{confirm === 'each' ? c.eachTitle : c.togetherTitle}</h2>
          <p>{confirm === 'each' ? c.toEach(others) : c.toTogether}</p>
          {confirm === 'each' && eachChoices && (
            <div className="keep-it-choices">{eachChoices}</div>
          )}
          <p className="keep-it-note">{confirm === 'each' ? c.toEachNote : c.toTogetherNote}</p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => confirm && void run(() => setMode(confirm))}
          >
            {busy ? 'Saving…' : confirm === 'each' ? 'Switch to each person' : 'Switch to together'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => setConfirm(null)}>
            {confirm === 'each' ? c.keepTogether : c.keepEach}
          </button>
        </div>
      </Sheet>
    </>
  )
}
