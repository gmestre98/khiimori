import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, Outlet, useLocation, useParams } from 'react-router-dom'
import { UnauthorizedError, fetchSharingData, fetchTrips, type Trip } from '../lib/api'
import { useCachedResource } from '../lib/useCachedResource'
import { cacheKeys } from '../lib/cacheKeys'
import { CacheStatus } from '../components/CacheStatus'
import { Icon } from '../components/ui/Icon'
import { ExportDialog } from './ExportDialog'
import { WaitingToSync } from './WaitingToSync'
import { useTripQueue } from './syncQueue'
import { buildDayMetas, useTripDays, type DayMeta } from './tripDays'
import { tripDayCount } from '../lib/format'
import { countryColor } from '../design/countries'

// todayStr returns today's date as YYYY-MM-DD in local time.
function todayStr(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// clampDate returns date if it falls within [start, end], otherwise the nearest
// boundary. Used to redirect deep links that land outside the trip's range.
function clampDate(date: string, start: string, end: string): string {
  if (date < start) return start
  if (date > end) return end
  return date
}

// The trip's named child routes. Anything else under /trips/:id (the bare trip
// URL) redirects to today's day.
const NAMED_CHILDREN = [
  'backlog',
  'import',
  'plan',
  'map',
  'journal',
  'budget',
  'packing',
  'sharing',
]

// TripShellRoute wraps TripShell with a key derived from the tripId param so
// React remounts TripShell whenever the user navigates to a different trip.
export function TripShellRoute() {
  const { tripId } = useParams<{ tripId: string }>()
  return <TripShell key={tripId} />
}

// headerMeta is the mono line under the trip name: dates · days · countries.
function headerMeta(trip: Trip): string {
  const start = new Date(trip.start_date + 'T00:00:00')
  const end = new Date(trip.end_date + 'T00:00:00')
  const fmt = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
  const days = tripDayCount(trip.start_date, trip.end_date)
  const parts = [`${fmt(start)} – ${fmt(end)}`, `${days} ${days === 1 ? 'day' : 'days'}`]
  if (trip.destinations.length > 0) parts.push(trip.destinations.join(' · '))
  return parts.join(' · ')
}

// ShareButton opens the sharing page, showing who's on the trip as a small
// avatar stack (the owner plus a dashed "invite" slot when it's just you).
function ShareButton({ trip }: { trip: Trip }) {
  const { data } = useCachedResource(`GET /trips/${trip.id}/sharing`, (signal) =>
    fetchSharingData(trip.id, signal),
  )
  const members = data?.members ?? []
  const shown = members.slice(0, 3)
  return (
    <Link
      to={`/trips/${trip.id}/sharing`}
      state={{ trip }}
      className="trip-share-btn"
      aria-label={`Share ${trip.name}${members.length > 1 ? ` — ${members.length} people` : ''}`}
    >
      <span className="avatar-stack" aria-hidden="true">
        {shown.map((m) => (
          <span key={m.id} className="trip-share-avatar">
            {(m.name || m.email || m.user_id || '?')[0].toUpperCase()}
          </span>
        ))}
        {members.length <= 1 && <span className="trip-share-avatar trip-share-avatar--empty" />}
      </span>
      Share
    </Link>
  )
}

// TripMenu is the trip's ⋯ overflow menu: edit, export, and what's still
// waiting to sync from this phone (with a count when anything is).
function TripMenu({
  trip,
  onExport,
  onWaiting,
  waiting,
}: {
  trip: Trip
  onExport: () => void
  onWaiting: () => void
  waiting: number
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  // Close on outside click / Escape.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onDoc = (e: Event) => {
      if (el.open && !el.contains(e.target as Node)) el.open = false
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && el.open) {
        el.open = false
        el.querySelector('summary')?.focus()
      }
    }
    document.addEventListener('pointerdown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [])
  return (
    <details className="fg-menu" ref={ref}>
      <summary
        className="fg-icon-btn fg-icon-btn--outline trip-menu-btn"
        aria-label={`More actions for ${trip.name}${waiting > 0 ? ` — ${waiting} waiting to sync` : ''}`}
      >
        <Icon name="more" size={18} />
        {waiting > 0 && <span className="trip-menu-dot" aria-hidden="true" />}
      </summary>
      <div className="fg-menu-list">
        <Link
          to={`/trips/${trip.id}/edit`}
          state={{ trip }}
          className="fg-menu-item"
          aria-label={`Edit ${trip.name}`}
        >
          Edit trip
        </Link>
        <button
          type="button"
          className="fg-menu-item"
          onClick={() => {
            if (ref.current) ref.current.open = false
            onExport()
          }}
          aria-label={`Export ${trip.name} to Google Docs`}
        >
          Export…
        </button>
        <button
          type="button"
          className="fg-menu-item trip-menu-sync"
          onClick={() => {
            if (ref.current) ref.current.open = false
            onWaiting()
          }}
        >
          Waiting to sync
          <span
            className={waiting > 0 ? 'trip-menu-count' : 'trip-menu-count trip-menu-count--zero'}
          >
            {waiting}
          </span>
        </button>
      </div>
    </details>
  )
}

// DayStrip is the "days at a glance" row: one fixed-width cell per day (a
// country colour bar on top, the day number, weekday and how many plans it
// holds; empty days draw dashed) in a row that scrolls sideways, so it never
// stretches or squashes with the window. The open day is scrolled into the
// middle. Desktop adds arrow buttons; phones show it on a single day (the Days
// list already lists every day). On a day's journal the cells open that day's
// journal instead of its plan.
function DayStrip({
  trip,
  metas,
  current,
  section,
}: {
  trip: Trip
  metas: DayMeta[]
  current?: string
  section: 'days' | 'journal'
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const activeRef = useRef<HTMLAnchorElement | null>(null)
  const firstScroll = useRef(true)
  const [edges, setEdges] = useState({ start: true, end: true })

  const updateEdges = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const start = el.scrollLeft <= 1
    const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
  }, [])

  // Centre the open day inside the strip (only the strip scrolls, never the page).
  useEffect(() => {
    const box = scrollRef.current
    const cell = activeRef.current
    if (box && cell && typeof box.scrollTo === 'function') {
      const left = cell.offsetLeft - (box.clientWidth - cell.offsetWidth) / 2
      box.scrollTo({ left: Math.max(0, left), behavior: firstScroll.current ? 'auto' : 'smooth' })
      firstScroll.current = false
    }
    updateEdges()
  }, [current, metas.length, updateEdges])

  useEffect(() => {
    window.addEventListener('resize', updateEdges)
    return () => window.removeEventListener('resize', updateEdges)
  }, [updateEdges])

  const page = (dir: -1 | 1) => {
    const el = scrollRef.current
    if (el && typeof el.scrollBy === 'function') {
      el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: 'smooth' })
    }
  }

  const countries = [...new Set(metas.map((m) => m.country).filter(Boolean))]
  return (
    <section className="day-glance" aria-label="Days at a glance">
      <div className="day-glance-bar">
        <button
          type="button"
          className="day-glance-arrow"
          onClick={() => page(-1)}
          disabled={edges.start}
          aria-label="Earlier days"
        >
          <Icon name="chevron-left" size={18} />
        </button>
        <div className="day-glance-scroll" ref={scrollRef} onScroll={updateEdges}>
          <ol className="day-glance-row">
            {metas.map((m) => {
              const d = new Date(m.date + 'T00:00:00')
              const n = m.day ? m.day.plan_items.filter((i) => !i.unplanned).length : 0
              const isCurrent = m.date === current
              return (
                <li key={m.date}>
                  <Link
                    ref={isCurrent ? activeRef : undefined}
                    to={`/trips/${trip.id}/${section}/${m.date}`}
                    state={{ trip }}
                    className={[
                      'day-glance-cell',
                      m.hasPlans ? '' : 'day-glance-cell--empty',
                      isCurrent ? 'day-glance-cell--current' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ '--country': m.color } as React.CSSProperties}
                    aria-current={isCurrent ? 'page' : undefined}
                    aria-label={`Day ${m.index + 1}, ${d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}${m.title ? `, ${m.title}` : ''} — ${n === 0 ? 'nothing planned' : `${n} ${n === 1 ? 'plan' : 'plans'}`}`}
                  >
                    <span className="day-glance-num">{d.getDate()}</span>
                    <span className="day-glance-wd">
                      {d.toLocaleDateString('en-US', { weekday: 'short' })}
                    </span>
                    <span className="day-glance-count">{n > 0 ? n : '–'}</span>
                  </Link>
                </li>
              )
            })}
          </ol>
        </div>
        <button
          type="button"
          className="day-glance-arrow"
          onClick={() => page(1)}
          disabled={edges.end}
          aria-label="Later days"
        >
          <Icon name="chevron-right" size={18} />
        </button>
      </div>
      <div className="day-glance-legend">
        {countries.map((c) => (
          <span key={c}>
            <i style={{ background: countryColor(c) }} aria-hidden="true" />
            {c}
          </span>
        ))}
        <span>
          <i className="day-glance-legend-empty" aria-hidden="true" />
          Nothing planned yet
        </span>
        <span>Numbers show how many plans each day has</span>
      </div>
    </section>
  )
}

// TripShell is the authenticated wrapper for a single trip. It resolves the trip
// (from router state if available, falling back to the trips listing), renders
// the trip header, and redirects the bare trip URL to today's day. Child routes
// render via <Outlet> and receive the trip through the outlet context.
function TripShell() {
  const { tripId, date: dateParam } = useParams<{ tripId: string; date?: string }>()
  const location = useLocation()
  const [exportOpen, setExportOpen] = useState(false)
  const stateTrip = (location.state as { trip?: Trip } | null)?.trip ?? null

  const {
    data: trips,
    error: loadError,
    fromCache,
    isValidating,
  } = useCachedResource(stateTrip ? null : cacheKeys.trips(), (signal) => fetchTrips(signal))

  const trip =
    stateTrip ??
    (trips
      ? ([...trips.current, ...trips.upcoming, ...trips.past].find((t) => t.id === tripId) ?? null)
      : null)

  const loading = !stateTrip && trips === null && loadError === null
  const notFound = trips !== null && !stateTrip && trip === null
  const error =
    loadError && !(loadError instanceof UnauthorizedError)
      ? 'Could not load trip.'
      : notFound
        ? 'Trip not found.'
        : null

  if (loading) {
    return (
      <p className="trip-shell-loading" aria-busy="true">
        Loading trip…
      </p>
    )
  }
  if (error || !trip) {
    return (
      <p role="alert" className="trip-shell-error">
        {error ?? 'Trip not found.'}
      </p>
    )
  }

  const lastSegment = location.pathname.replace(/\/+$/, '').split('/').pop() ?? ''
  const isAtRoot = !dateParam && !NAMED_CHILDREN.includes(lastSegment)
  if (isAtRoot) {
    const target = clampDate(todayStr(), trip.start_date, trip.end_date)
    return <Navigate to={`/trips/${trip.id}/days/${target}`} replace state={{ trip }} />
  }

  return (
    <TripShellBody
      trip={trip}
      dateParam={dateParam}
      fromCache={fromCache}
      isValidating={isValidating}
      onExport={() => setExportOpen(true)}
      exportOpen={exportOpen}
      onExportClose={() => setExportOpen(false)}
    />
  )
}

function TripShellBody({
  trip,
  dateParam,
  fromCache,
  isValidating,
  onExport,
  exportOpen,
  onExportClose,
}: {
  trip: Trip
  dateParam?: string
  fromCache: boolean
  isValidating: boolean
  onExport: () => void
  exportOpen: boolean
  onExportClose: () => void
}) {
  const location = useLocation()
  // The days are shared across the shell (desktop strip) and the Days list. The
  // open day's route is the refresh key so edits made there re-sync from cache.
  const tripDays = useTripDays(trip, location.pathname)
  const metas = tripDays.days ? buildDayMetas(tripDays.dates, tripDays.days) : null
  // The full trip header shows on the trip's overview screens; a single day and
  // the backlog have their own compact headers on phones.
  const onDay = !!dateParam
  const onBacklog = location.pathname.endsWith('/backlog')
  const queue = useTripQueue(trip.id)
  const [syncOpen, setSyncOpen] = useState(false)
  const dayLabel = (dayId: string): string | null => {
    const m = metas?.find((x) => x.day?.id === dayId)
    if (!m) return null
    const d = new Date(`${m.date}T12:00:00`)
    const when = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
    return m.title ? `${when} · ${m.title}` : when
  }

  return (
    <div className="trip-shell" data-screen={onDay ? 'day' : onBacklog ? 'backlog' : 'section'}>
      <header className="trip-header">
        <div className="trip-header-top">
          <Link to="/" className="fg-back trip-header-back" aria-label="Back to trips">
            <Icon name="back" size={18} />
            Trips
          </Link>
          <div className="trip-header-actions">
            <ShareButton trip={trip} />
            <TripMenu
              trip={trip}
              onExport={onExport}
              onWaiting={() => {
                queue.refresh()
                setSyncOpen(true)
              }}
              waiting={queue.items.length}
            />
          </div>
        </div>
        <div className="trip-header-titles">
          <p className="fg-meta trip-header-meta">{headerMeta(trip)}</p>
          <h1 className="trip-header-name">
            {trip.name}
            <CacheStatus fromCache={fromCache} isValidating={isValidating} />
          </h1>
        </div>
      </header>
      {exportOpen && (
        <ExportDialog tripId={trip.id} tripName={trip.name} open onClose={onExportClose} />
      )}
      {syncOpen && (
        <WaitingToSync
          open
          onClose={() => setSyncOpen(false)}
          items={queue.items}
          onChanged={queue.refresh}
          dayLabel={dayLabel}
        />
      )}
      {metas && (onDay || location.pathname.endsWith('/plan')) && (
        <DayStrip
          trip={trip}
          metas={metas}
          current={dateParam}
          section={location.pathname.includes('/journal/') ? 'journal' : 'days'}
        />
      )}
      <Outlet context={{ trip, tripDays }} />
    </div>
  )
}
