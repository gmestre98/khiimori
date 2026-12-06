import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { TripMapPage } from './TripMapPage'
import { TripShellRoute } from './TripShell'
import * as api from '../lib/api'
import type { Day, Trip } from '../lib/api'
import { AuthContext, type AuthContextValue } from '../auth/AuthContext'

const mockTrip: Trip = {
  id: 'trip-1',
  owner_id: 'user-owner',
  name: 'Test Trip',
  destinations: [],
  start_date: '2026-06-01',
  end_date: '2026-06-03',
  base_currency: 'EUR',
  cover: '',
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  is_current: false,
}

const ownerProfile: api.Profile = {
  id: 'user-owner',
  name: 'Owner',
  email: 'owner@example.com',
  avatar: '',
  home_base: '',
  theme: 'light',
  default_currency: 'EUR',
  is_admin: false,
}

// makeDay builds a minimal day with one located plan item unless overridden.
function makeDay(date: string, index: number, location: string | null): Day {
  return {
    id: `day-${index}`,
    trip_id: 'trip-1',
    date,
    index,
    notes: '',
    stays: [],
    plan_items: location
      ? [
          {
            id: `item-${index}`,
            trip_id: 'trip-1',
            title: `Stop ${index}`,
            location,
            sort_order: 0,
            status: 'confirmed',
          },
        ]
      : [],
  }
}

vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof api>()
  return {
    ...orig,
    fetchTrips: vi.fn(),
    fetchDay: vi.fn(),
    fetchDayRoute: vi.fn(),
  }
})

function makeAuthCtx(profile: api.Profile): AuthContextValue {
  return {
    status: 'authenticated',
    user: profile,
    signIn: vi.fn(),
    signOut: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    setProfile: vi.fn(),
  }
}

function renderPage() {
  return render(
    <AuthContext.Provider value={makeAuthCtx(ownerProfile)}>
      <MemoryRouter initialEntries={[{ pathname: '/trips/trip-1/map', state: { trip: mockTrip } }]}>
        <Routes>
          <Route path="/trips/:tripId" element={<TripShellRoute />}>
            <Route path="map" element={<TripMapPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

beforeEach(() => {
  vi.mocked(api.fetchTrips).mockResolvedValue({ current: [], upcoming: [], past: [] })
  // Day 1 and Day 2 have a located stop; Day 3 has none.
  vi.mocked(api.fetchDay).mockImplementation(async (_tripId, date) => {
    const idx = ['2026-06-01', '2026-06-02', '2026-06-03'].indexOf(date)
    return makeDay(date, idx, idx < 2 ? `City ${idx}` : null)
  })
  vi.mocked(api.fetchDayRoute).mockResolvedValue({ waypoints: [{ lat: 48.85, lng: 2.35 }] })
})

describe('TripMapPage', () => {
  it('shows the Map heading with a Map / Stays switch', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Map' })).toBeInTheDocument())
    const group = screen.getByRole('group', { name: 'Map or stays' })
    expect(within(group).getByRole('button', { name: 'Map' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('switches to the Stays view: bases in order and nights with no bed', async () => {
    vi.mocked(api.fetchDay).mockImplementation(async (_tripId, date) => {
      const idx = ['2026-06-01', '2026-06-02', '2026-06-03'].indexOf(date)
      const day = makeDay(date, idx, null)
      if (idx === 0) {
        day.stays = [
          {
            id: 's1',
            trip_id: 'trip-1',
            name: 'Hotel Paris',
            location: 'Le Marais, Paris, France',
            check_in: '2026-06-01',
            check_out: '2026-06-02',
            cost: 90,
            paid: true,
          },
        ]
      }
      return day
    })
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('group', { name: 'Map or stays' })
    await user.click(screen.getByRole('button', { name: 'Stays' }))
    expect(screen.getByRole('heading', { name: 'Stays' })).toBeInTheDocument()
    const list = await screen.findByRole('list', { name: 'Stays in order' })
    const rows = within(list).getAllByRole('listitem')
    // 3-day trip = 2 nights: one paid stay, then one night with no bed.
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('Le Marais')).toBeInTheDocument()
    expect(within(rows[0]).getByRole('button', { name: 'Status: Hotel Paris' })).toHaveTextContent(
      'Paid',
    )
    expect(within(rows[1]).getByText('Find a bed')).toBeInTheDocument()
    expect(screen.getByText('no bed yet')).toBeInTheDocument()
    expect(screen.getByText('paid').previousElementSibling).toHaveTextContent('1')
  })

  // The day rows live in the "Days" nav; scope queries there since map marker
  // tooltips ("Day 1 · Stop 0") would otherwise collide by accessible name.
  // Single-day toggles sit behind "Pick single days" (the day-group chips are
  // the primary control).
  async function daysNav() {
    fireEvent.click(await screen.findByRole('button', { name: 'Pick single days' }))
    return within(screen.getByRole('navigation', { name: 'Days' }))
  }

  it('uses the day kept on the phone when offline, and skips a day it can’t load', async () => {
    const { writeCache } = await import('../lib/resourceCache')
    const { cacheKeys } = await import('../lib/cacheKeys')
    await writeCache(cacheKeys.day('trip-1', '2026-06-02'), makeDay('2026-06-02', 1, 'City 1'))
    const offline = new TypeError('Failed to fetch')
    vi.mocked(api.fetchDay).mockImplementation(async (_tripId, date) => {
      if (date === '2026-06-01') return makeDay(date, 0, 'City 0')
      throw offline
    })
    renderPage()
    const nav = await daysNav()
    expect(nav.getByRole('button', { name: /day 1/i })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: /day 2/i })).toBeInTheDocument()
    expect(nav.queryByRole('button', { name: /day 3/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('lists every day plus an All days option', async () => {
    renderPage()
    const nav = await daysNav()
    expect(screen.getByRole('button', { name: /all days/i })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: /day 1/i })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: /day 2/i })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: /day 3/i })).toBeInTheDocument()
  })

  it('disables days with no places and labels them', async () => {
    renderPage()
    const nav = await daysNav()
    const day3 = nav.getByRole('button', { name: /day 3/i })
    expect(day3).toBeDisabled()
    expect(within(day3).getByText('No places yet')).toBeInTheDocument()
  })

  it('toggles a day on its row click and off on a second click', async () => {
    const user = userEvent.setup()
    renderPage()
    const nav = await daysNav()
    const day1 = nav.getByRole('button', { name: /day 1/i })
    expect(day1).toHaveAttribute('aria-pressed', 'false')
    await user.click(day1)
    expect(day1).toHaveAttribute('aria-pressed', 'true')
    await user.click(day1)
    expect(day1).toHaveAttribute('aria-pressed', 'false')
  })

  it('supports selecting multiple days at once', async () => {
    const user = userEvent.setup()
    renderPage()
    const nav = await daysNav()
    const allDays = screen.getByRole('button', { name: /all days/i })
    const day1 = nav.getByRole('button', { name: /day 1/i })
    const day2 = nav.getByRole('button', { name: /day 2/i })
    // Empty selection = all days.
    expect(allDays).toHaveAttribute('aria-pressed', 'true')
    await user.click(day1)
    await user.click(day2)
    expect(day1).toHaveAttribute('aria-pressed', 'true')
    expect(day2).toHaveAttribute('aria-pressed', 'true')
    expect(allDays).toHaveAttribute('aria-pressed', 'false')
    // "All days" clears the multi-selection.
    await user.click(allDays)
    expect(day1).toHaveAttribute('aria-pressed', 'false')
    expect(day2).toHaveAttribute('aria-pressed', 'false')
    expect(allDays).toHaveAttribute('aria-pressed', 'true')
  })

  it('hides other days’ pins when a day is selected', async () => {
    const user = userEvent.setup()
    renderPage()
    // Two located days → two markers when showing all days.
    await waitFor(() => expect(screen.getAllByTestId('map-marker')).toHaveLength(2))
    const nav = await daysNav()
    await user.click(nav.getByRole('button', { name: /day 1/i }))
    // Focusing Day 1 hides Day 2's pin rather than dimming it.
    expect(screen.getAllByTestId('map-marker')).toHaveLength(1)
    // Clearing the selection brings every day’s pins back.
    await user.click(screen.getByRole('button', { name: /all days/i }))
    expect(screen.getAllByTestId('map-marker')).toHaveLength(2)
  })

  it('offers a Fit to day control once a day is selected', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('button', { name: /fit to trip/i })
    const nav = await daysNav()
    await user.click(nav.getByRole('button', { name: /day 1/i }))
    expect(screen.getByRole('button', { name: /fit to day/i })).toBeInTheDocument()
  })

  it('renders the map surface with day pins', async () => {
    renderPage()
    // Global test mock renders MapContainer as a div and Marker as a button.
    await waitFor(() => expect(screen.getByLabelText('Trip map — all days')).toBeInTheDocument())
    // Two located days → two markers.
    expect(screen.getAllByTestId('map-marker')).toHaveLength(2)
  })

  it('“What happened” hides pins for things that didn’t happen', async () => {
    const user = userEvent.setup()
    renderPage()
    // Both located days are status 'confirmed' (not done) → nothing "happened".
    await waitFor(() => expect(screen.getAllByTestId('map-marker')).toHaveLength(2))

    const happened = screen.getByRole('button', { name: 'What happened' })
    await user.click(happened)
    expect(happened).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryAllByTestId('map-marker')).toHaveLength(0)
    expect(screen.getByText(/Nothing ticked off yet/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Everything planned' }))
    expect(screen.getAllByTestId('map-marker')).toHaveLength(2)
  })

  it('keeps done pins visible in What happened', async () => {
    vi.mocked(api.fetchDay).mockImplementation(async (_tripId, date) => {
      const idx = ['2026-06-01', '2026-06-02', '2026-06-03'].indexOf(date)
      const day = makeDay(date, idx, idx < 2 ? `City ${idx}` : null)
      // Day 1's stop actually happened; Day 2's did not.
      if (idx === 0 && day.plan_items[0]) day.plan_items[0].status = 'done'
      return day
    })
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(screen.getAllByTestId('map-marker')).toHaveLength(2))

    await user.click(screen.getByRole('button', { name: 'What happened' }))
    // Only the done day's pin remains.
    expect(screen.getAllByTestId('map-marker')).toHaveLength(1)
  })

  it('hides skipped stops by default and reveals them with the toggle', async () => {
    vi.mocked(api.fetchDay).mockImplementation(async (_tripId, date) => {
      const idx = ['2026-06-01', '2026-06-02', '2026-06-03'].indexOf(date)
      const day = makeDay(date, idx, idx < 2 ? `City ${idx}` : null)
      // Day 2's only stop was skipped; Day 1's stands.
      if (idx === 1 && day.plan_items[0]) day.plan_items[0].status = 'skipped'
      return day
    })
    const user = userEvent.setup()
    renderPage()
    // Skipped stop is hidden on load → only the one kept day pins.
    await waitFor(() => expect(screen.getAllByTestId('map-marker')).toHaveLength(1))

    await user.click(screen.getByRole('button', { name: 'Show skipped' }))
    expect(screen.getAllByTestId('map-marker')).toHaveLength(2)

    await user.click(screen.getByRole('button', { name: 'Hide skipped' }))
    expect(screen.getAllByTestId('map-marker')).toHaveLength(1)
  })

  it('omits the skipped toggle when no stop was skipped', async () => {
    renderPage()
    await waitFor(() => expect(screen.getAllByTestId('map-marker')).toHaveLength(2))
    expect(
      screen.queryByRole('button', { name: /show skipped|hide skipped/i }),
    ).not.toBeInTheDocument()
  })
})
