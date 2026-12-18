import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import type { Day, Photo, Trip } from '../lib/api'
import { PreviewImage } from '../journal/PreviewImage'
import { PhotoLightbox } from '../journal/PhotoGrid'
import { deletePhotoOrQueue } from '../journal/photoDelete'
import { useRevealOnScroll } from './useRevealOnScroll'
import { PeopleChapter, PeopleJump } from '../people/PeopleViews'
import { usePeople } from '../people/peopleStore'
import { pendingPhotoDeletes, pendingPhotos } from '../journal/journalQueue'
import { remove } from '../lib/mutationQueue'
import { QUEUED_EVENT } from '../lib/offlineWrite'
import { SYNCED_EVENT } from '../lib/replayQueue'
import { DateBox } from '../components/ui/DateBox'
import { buildDayMetas, type DayMeta } from './tripDays'
import { hasContent, type DaySummary } from './travelogue'
import { LanguageSheet, ReadInButton, TranslatedBanner } from '../translate/JournalLanguage'
import { useJournalLanguage } from '../translate/useJournalLanguage'
import { useTranslations } from '../translate/translate'
import type { JournalPeople, JournalPerson } from '../journal/journalPeople'
import '../journal/journalPeople.css'
import { JournalMark as Mark } from '../journal/JournalMark'

// A voice is one person's part of a day — their text and photos — or the
// shared (Together) part.
interface Voice {
  person: JournalPerson
  body: string
  photos: Photo[]
}

// voicesOf lists a day's voices: yours (the entry you edit) and the others you
// can read, each only when it has something in it.
function voicesOf(s: DaySummary, jp: JournalPeople): Voice[] {
  const all = [
    { ownerId: jp.myOwner, body: s.body, photos: s.photos },
    ...s.others.map((v) => ({ ownerId: v.owner_id, body: v.body, photos: v.photos })),
  ]
  return all
    .filter((v) => v.body.trim() !== '' || v.photos.length > 0)
    .map((v) => ({ person: jp.person(v.ownerId), body: v.body, photos: v.photos }))
}

// whatHappened lists, for the chips under an entry: done items, things logged
// after the fact, and skipped/cancelled plans (struck through).
function whatHappened(day: Day) {
  const items = [...day.plan_items].sort(
    (a, b) => (a.actual_order ?? a.sort_order) - (b.actual_order ?? b.sort_order),
  )
  return items
    .filter((i) => i.status === 'done' || i.unplanned || i.status === 'skipped')
    .map((i) => ({
      id: i.id,
      title: i.title,
      kind: i.unplanned ? 'unplanned' : i.status === 'done' ? 'done' : 'skipped',
    }))
}

// TravelogueDay renders one day's entry: date box + place, a photo mosaic that
// opens the lightbox, the diary text and "what happened" chips.
function TravelogueDay({
  trip,
  summary,
  meta,
  onOpenPhoto,
  t,
  voices,
  missing = [],
}: {
  trip: Trip
  summary: DaySummary
  meta: DayMeta
  onOpenPhoto: (p: Photo) => void
  // t shows a text in the reading language (the text itself when untranslated).
  t: (text: string) => string
  // With more than one voice: whose text and photos to show, marked by person;
  // missing names the people who haven't written about the day yet.
  voices?: Voice[]
  missing?: JournalPerson[]
}) {
  const planned = summary.day.plan_items.filter((i) => !i.unplanned)
  const doneCount = planned.filter((i) => i.status === 'done').length
  const unplanned = summary.day.plan_items.filter((i) => i.unplanned).length
  const chips = whatHappened(summary.day)
  const photos = voices ? voices.flatMap((v) => v.photos) : summary.photos
  const ownerOf = new Map(voices?.flatMap((v) => v.photos.map((p) => [p.id, v.person])) ?? [])
  const shown = photos.slice(0, 3)
  const extra = photos.length - shown.length
  return (
    <article className="journal-entry fg-card" aria-label={`Day ${summary.index + 1}`}>
      <header className="journal-entry-head">
        <DateBox date={summary.date} color={meta.color} size="md" showMonth />
        <span className="journal-entry-titles">
          <h2 className="journal-entry-place">
            <Link to={`/trips/${trip.id}/journal/${summary.date}`} state={{ trip }}>
              {meta.title ? t(meta.title) : `Day ${summary.index + 1}`}
            </Link>
          </h2>
          {planned.length + unplanned > 0 && (
            <span className="journal-entry-sub">
              {planned.length > 0 && `${doneCount} of ${planned.length} plans done`}
              {planned.length > 0 && unplanned > 0 && ' · '}
              {unplanned > 0 && `${unplanned} unplanned`}
            </span>
          )}
        </span>
      </header>

      {shown.length > 0 && (
        <div className={`journal-mosaic journal-mosaic--${shown.length}`}>
          {shown.map((p, i) => (
            <button
              key={p.id}
              type="button"
              className="journal-mosaic-tile"
              onClick={() => onOpenPhoto(p)}
              aria-label={p.caption ? `Photo: ${p.caption}` : 'Open photo'}
            >
              <PreviewImage
                src={p.thumbnail_url || p.storage_url}
                preview={p.preview}
                alt={p.caption || 'Photo'}
                previewClassName="trip-journal-thumb-preview"
                imgClassName="trip-journal-thumb-img"
                loadedClassName="trip-journal-thumb-img--loaded"
              />
              {i === shown.length - 1 && extra > 0 && (
                <span className="journal-mosaic-more">+{extra}</span>
              )}
              {ownerOf.get(p.id) && <Mark person={ownerOf.get(p.id)!} className="jp-photo-mark" />}
            </button>
          ))}
        </div>
      )}

      {voices ? (
        <>
          {voices
            .filter((v) => v.body.trim() !== '')
            .map((v) => (
              <div
                key={v.person.id || 'together'}
                className="jp-voice"
                style={{ '--jp-color': v.person.color } as React.CSSProperties}
              >
                <span className="jp-voice-label">
                  <Mark person={v.person} /> {v.person.name}
                </span>
                <p className="journal-entry-body">{t(v.body)}</p>
              </div>
            ))}
          {missing.map((p) => (
            <div
              key={p.id}
              className="jp-voice jp-voice--missing"
              style={{ '--jp-color': p.color } as React.CSSProperties}
            >
              <span className="jp-voice-label">
                <Mark person={p} /> {p.name}
              </span>
              <p className="jp-voice-text">
                {p.isMe
                  ? 'You haven’t written about this day yet.'
                  : `${p.name} hasn’t written about this day yet.`}
              </p>
            </div>
          ))}
        </>
      ) : (
        summary.body.trim() !== '' && <p className="journal-entry-body">{t(summary.body)}</p>
      )}

      {chips.length > 0 && (
        <div className="journal-entry-happened">
          <span className="fg-label">What happened</span>
          <ul className="journal-chips">
            {chips.map((c) => (
              <li key={c.id} className={`journal-chip journal-chip--${c.kind}`}>
                {c.kind === 'done' && <span aria-hidden="true">✓ </span>}
                {c.kind === 'unplanned' && <span aria-hidden="true">+ </span>}
                {t(c.title)}
                {c.kind === 'skipped' && <span className="visually-hidden"> (skipped)</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </article>
  )
}

// TripTravelogue is the read view of the trip journal: Days (entries in order)
// or Photos (every photo grouped by day). It renders inside the Journal tab.
// MoreMarker sits after the shown days; reaching it shows the next few.
function MoreMarker({
  sentinelRef,
  label,
}: {
  sentinelRef: (el: Element | null) => void
  label: string
}) {
  return (
    <p ref={sentinelRef} className="journal-more" role="status">
      {label}
    </p>
  )
}

export function TripTravelogue({
  trip,
  view,
  summaries,
  jp,
}: {
  trip: Trip
  view: 'days' | 'photos'
  summaries: DaySummary[]
  // Who's who in the journal: settings, you, and the people with their colours.
  jp: JournalPeople
}) {
  // Whose journal to show: everyone (null), one person, or '' for Together.
  const [who, setWho] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<{ photo: Photo; dayId: string } | null>(null)
  const allNotes = usePeople(trip.id).notes ?? []
  // With a journal each, a person's view shows the People notes they collected.
  const people =
    jp.each && who !== null ? allNotes.filter((n) => (n.collected_by ?? '') === who) : allNotes
  // removed hides photos deleted here, or deleted offline and still waiting to
  // sync, until the travelogue is next loaded.
  const [removed, setRemoved] = useState<Set<string>>(new Set())
  const [deleteError, setDeleteError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void Promise.all(summaries.map((s) => pendingPhotoDeletes(trip.id, s.day.id))).then(
      (sets) => {
        if (!alive) return
        const ids = sets.flatMap((set) => [...set])
        if (ids.length) setRemoved((prev) => new Set([...prev, ...ids]))
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [trip.id, summaries])

  // Photos added offline and still waiting to upload, shown from the files on
  // the phone (object URLs, released when the list changes or the page closes).
  const [waiting, setWaiting] = useState<Map<string, Photo[]>>(new Map())
  const [waitingKey, setWaitingKey] = useState(0)
  useEffect(() => {
    const bump = () => setWaitingKey((k) => k + 1)
    window.addEventListener(QUEUED_EVENT, bump)
    window.addEventListener(SYNCED_EVENT, bump)
    return () => {
      window.removeEventListener(QUEUED_EVENT, bump)
      window.removeEventListener(SYNCED_EVENT, bump)
    }
  }, [])
  useEffect(() => {
    let alive = true
    let urls: string[] = []
    void Promise.all(summaries.map((s) => pendingPhotos(trip.id, s.day.id))).then(
      (lists) => {
        if (!alive) return
        const next = new Map<string, Photo[]>()
        lists.forEach((list, i) => {
          if (!list.length) return
          next.set(
            summaries[i].day.id,
            list.map((w) => {
              const url = URL.createObjectURL(w.file)
              urls.push(url)
              return {
                id: w.id,
                journal_entry_id: '',
                storage_url: url,
                thumbnail_url: '',
                caption: '',
                size_bytes: 0,
                created_at: '',
              }
            }),
          )
        })
        setWaiting(next)
      },
      () => {},
    )
    return () => {
      alive = false
      urls.forEach((u) => URL.revokeObjectURL(u))
      urls = []
    }
  }, [trip.id, summaries, waitingKey])
  const waitingIds = new Set([...waiting.values()].flat().map((p) => p.id))

  const visible = summaries.map((s) => {
    const kept = removed.size ? s.photos.filter((p) => !removed.has(p.id)) : s.photos
    const extra = waiting.get(s.day.id)
    return kept === s.photos && !extra ? s : { ...s, photos: extra ? [...kept, ...extra] : kept }
  })
  const metas = buildDayMetas(
    visible.map((s) => s.date),
    visible.map((s) => s.day),
  )
  // Each day's voices, narrowed to the person picked.
  const dayVoices = new Map(
    visible.map((s) => [
      s.date,
      voicesOf(s, jp).filter((v) => who === null || v.person.id === who),
    ]),
  )
  const written = jp.split
    ? visible.filter((s) => (dayVoices.get(s.date)?.length ?? 0) > 0)
    : visible.filter(hasContent)
  const photosOf = (s: DaySummary) =>
    jp.split ? (dayVoices.get(s.date) ?? []).flatMap((v) => v.photos) : s.photos
  const photoDays = visible.filter((s) => photosOf(s).length > 0)
  // Writers who can be read: you, and the others unless they keep theirs private.
  const readable = jp.people.filter((p) => p.writes && (p.isMe || !p.private))
  const missingOn = (s: DaySummary) => {
    if (!jp.each || who !== null) return []
    const wrote = new Set((dayVoices.get(s.date) ?? []).map((v) => v.person.id))
    return readable.filter((p) => !wrote.has(p.id))
  }
  // Your own photos are yours to delete; the others' are only to look at.
  const ownPhotoIds = new Set(visible.flatMap((s) => s.photos.map((p) => p.id)))
  // People to pick from: everyone who can be read, and Together when there are
  // shared days to read alongside a journal each.
  const hasTogether = jp.each && visible.some((s) => s.others.some((v) => v.owner_id === ''))
  const choices = jp.split
    ? [...readable, ...(hasTogether ? [jp.person('')] : [])].filter(
        (p) => jp.each || visible.some((s) => voicesOf(s, jp).some((v) => v.person.id === p.id)),
      )
    : []
  // Long journals show a few days at a time and add more as you scroll, so the
  // photos of days far down only load when you get near them.
  const feed = useRevealOnScroll(written.length, 4)
  const photoFeed = useRevealOnScroll(photoDays.length, 4)
  // Every photo of the trip in day order, so the viewer can swipe across days.
  // Reading language: the journal can be shown translated for others to read;
  // what was written is never changed.
  const { lang, setLang, recent } = useJournalLanguage()
  const [langOpen, setLangOpen] = useState(false)
  // Stable, so the sheet doesn't move focus back to its close button on re-render.
  const closeLang = useCallback(() => setLangOpen(false), [])
  const toTranslate =
    view === 'days' && lang
      ? written.flatMap((s) => [
          s.body,
          ...s.others.map((v) => v.body),
          metas[s.index]?.title ?? '',
          ...whatHappened(s.day).map((c) => c.title),
        ])
      : []
  const translations = useTranslations(toTranslate, view === 'days' ? lang : null)
  const t = (text: string) => translations.result.get(text)?.text ?? text
  // The language most of the journal was written in, for "Translated from …".
  const sources = new Map<string, number>()
  for (const tr of translations.result.values()) {
    if (tr.source && tr.source !== lang) sources.set(tr.source, (sources.get(tr.source) ?? 0) + 1)
  }
  const mainSource = [...sources.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  const allPhotos = (jp.split ? photoDays : visible).flatMap((s) =>
    photosOf(s).map((photo) => ({ photo, dayId: s.day.id })),
  )

  async function handleDelete(photo: Photo, dayId: string) {
    setLightbox(null)
    setDeleteError(null)
    if (waitingIds.has(photo.id)) {
      // Not uploaded yet: just drop it from the phone's queue.
      await remove(photo.id).catch(() => {})
      setWaitingKey((k) => k + 1)
      return
    }
    setRemoved((prev) => new Set(prev).add(photo.id))
    try {
      await deletePhotoOrQueue(trip.id, dayId, photo.id)
    } catch {
      setRemoved((prev) => {
        const next = new Set(prev)
        next.delete(photo.id)
        return next
      })
      setDeleteError('Couldn’t delete the photo. Try again.')
    }
  }

  return (
    <section className="trip-travelogue" aria-label="Travelogue">
      {choices.length > 1 && (
        <div className="jp-chips" role="group" aria-label="Whose journal">
          <button
            type="button"
            className="jp-chip"
            aria-pressed={who === null}
            onClick={() => setWho(null)}
          >
            Everyone
          </button>
          {choices.map((p) => (
            <button
              key={p.id || 'together'}
              type="button"
              className="jp-chip jp-chip--person"
              aria-pressed={who === p.id}
              onClick={() => setWho(p.id)}
            >
              <Mark person={p} />
              {p.name}
            </button>
          ))}
        </div>
      )}
      {view === 'days' ? (
        <>
          {(written.length > 0 || people.length > 0) && (
            <div className="journal-tools">
              {written.length > 0 ? (
                <ReadInButton lang={lang} onOpen={() => setLangOpen(true)} />
              ) : (
                <span />
              )}
              <PeopleJump count={people.length} onReveal={feed.revealAll} />
            </div>
          )}
          {lang && written.length > 0 && (
            <TranslatedBanner
              lang={lang}
              source={mainSource}
              status={translations.status}
              onOriginal={() => setLang(null)}
            />
          )}
          <LanguageSheet
            open={langOpen}
            lang={lang}
            recent={recent}
            onPick={setLang}
            onClose={closeLang}
          />
          {written.length > 0 ? (
            <div className="journal-feed">
              {written.slice(0, feed.shown).map((s) => (
                <TravelogueDay
                  key={s.date}
                  trip={trip}
                  summary={s}
                  meta={metas[s.index]}
                  onOpenPhoto={(p) => setLightbox({ photo: p, dayId: s.day.id })}
                  t={t}
                  voices={jp.split ? dayVoices.get(s.date) : undefined}
                  missing={missingOn(s)}
                />
              ))}
              {feed.more && (
                <MoreMarker sentinelRef={feed.sentinelRef} label="Loading more days…" />
              )}
            </div>
          ) : people.length === 0 ? (
            <p className="fg-empty">
              No journal entries yet. Open a day and switch to Journal to write about it and add
              photos — whatever you tick off in the plan shows up there too.
            </p>
          ) : null}
          {!feed.more && (
            <PeopleChapter
              tripId={trip.id}
              notes={people}
              metas={metas}
              canEdit
              collector={jp.each ? (n) => jp.person(n.collected_by ?? '') : undefined}
              canDelete={jp.each ? (n) => (n.collected_by ?? '') === jp.me : undefined}
            />
          )}
        </>
      ) : photoDays.length > 0 ? (
        <div className="journal-photo-days">
          <span className="fg-label">All photos · grouped by day</span>
          {photoDays.slice(0, photoFeed.shown).map((s) => (
            <section
              key={s.date}
              className="journal-photo-day"
              aria-label={`Photos, day ${s.index + 1}`}
            >
              <h2 className="journal-photo-day-title">
                {new Date(s.date + 'T00:00:00').toLocaleDateString('en-GB', {
                  day: 'numeric',
                  month: 'short',
                })}
                {metas[s.index].title ? ` · ${metas[s.index].title}` : ''}
              </h2>
              <div className="journal-photo-grid">
                {photosOf(s).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="journal-photo-tile"
                    onClick={() => setLightbox({ photo: p, dayId: s.day.id })}
                    aria-label={p.caption ? `Photo: ${p.caption}` : 'Open photo'}
                  >
                    <PreviewImage
                      src={p.thumbnail_url || p.storage_url}
                      preview={p.preview}
                      alt={p.caption || 'Photo'}
                      previewClassName="trip-journal-thumb-preview"
                      imgClassName="trip-journal-thumb-img"
                      loadedClassName="trip-journal-thumb-img--loaded"
                    />
                  </button>
                ))}
              </div>
            </section>
          ))}
          {photoFeed.more && (
            <MoreMarker sentinelRef={photoFeed.sentinelRef} label="Loading more photos…" />
          )}
        </div>
      ) : (
        <p className="fg-empty">No photos yet. Add some from a day’s Journal view.</p>
      )}
      {deleteError && (
        <p role="alert" className="fg-error">
          {deleteError}
        </p>
      )}
      {lightbox && (
        <PhotoLightbox
          key={lightbox.photo.id}
          photo={lightbox.photo}
          photos={allPhotos.map((a) => a.photo)}
          waitingIds={waitingIds}
          onNavigate={(p) => {
            const hit = allPhotos.find((a) => a.photo.id === p.id)
            if (hit) setLightbox(hit)
          }}
          onClose={() => setLightbox(null)}
          onDelete={
            ownPhotoIds.has(lightbox.photo.id) || waitingIds.has(lightbox.photo.id)
              ? () => void handleDelete(lightbox.photo, lightbox.dayId)
              : undefined
          }
        />
      )}
    </section>
  )
}
