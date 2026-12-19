import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { IDBFactory } from 'fake-indexeddb'
import type { ReactNode } from 'react'
import { TripJournalPage } from '../trips/TripJournalPage'
import { KeepItCard } from './KeepItCard'
import { AuthContext, type AuthContextValue } from '../auth/AuthContext'
import * as api from '../lib/api'
import type { Day, JournalSettings, Trip } from '../lib/api'
import { _resetForTesting, clearQueue } from '../lib/mutationQueue'

// A trip that keeps a journal each: you (me) and Maria write their own days.

const trip: Trip = {
  id: 'trip-1',
  owner_id: 'me',
  name: 'Test Trip',
  destinations: [],
  start_date: '2026-06-01',
  end_date: '2026-06-02',
  base_currency: 'EUR',
  cover: '',
  status: 'active',
  created_at: '',
  updated_at: '',
  is_current: false,
}

vi.mock('../trips/useTripShell', () => ({ useTripShell: () => ({ trip }) }))
vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof api>()
  return {
    ...orig,
    fetchDay: vi.fn(),
    fetchJournalEntry: vi.fn(),
    listPhotos: vi.fn(),
    listOtherEntries: vi.fn(),
    fetchJournalSettings: vi.fn(),
    setJournalMode: vi.fn(),
    setJournalPrivate: vi.fn(),
    fetchPrepSettings: vi.fn(),
    fetchSharingData: vi.fn(),
    listPeople: vi.fn(),
    translateTexts: vi.fn(),
  }
})

const EACH: JournalSettings = {
  mode: 'each',
  private: false,
  private_users: [],
  has_own_entries: true,
}

function makeDay(date: string, index: number): Day {
  return {
    id: `day-${index}`,
    trip_id: 'trip-1',
    date,
    index,
    notes: '',
    stays: [],
    plan_items: [],
  }
}

function voice(owner: string, body: string): api.JournalVoice {
  return {
    id: `v-${owner}`,
    owner_id: owner,
    author_id: owner || 'me',
    body,
    updated_at: '',
    photos: [],
  }
}

function signedIn(children: ReactNode, role: api.TripRole = 'owner') {
  vi.mocked(api.fetchSharingData).mockResolvedValue({
    members: [
      { id: 'm1', trip_id: 'trip-1', user_id: 'me', role, name: 'Gonçalo M' },
      { id: 'm2', trip_id: 'trip-1', user_id: 'maria', role: 'editor', name: 'Maria Silva' },
      { id: 'm3', trip_id: 'trip-1', user_id: 'alex', role: 'viewer', name: 'Alex Kim' },
    ],
    invitations: [],
  })
  const auth = { user: { id: 'me', name: 'Gonçalo M' } } as unknown as AuthContextValue
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory()
  await _resetForTesting()
  vi.clearAllMocks()
  vi.mocked(api.fetchDay).mockImplementation(async (_t, date) =>
    makeDay(date, date === '2026-06-01' ? 0 : 1),
  )
  vi.mocked(api.fetchJournalEntry).mockImplementation(async (_t, dayId) => {
    if (dayId !== 'day-0') throw new api.JournalEntryNotFoundError()
    return {
      id: 'mine',
      day_id: 'day-0',
      author_id: 'me',
      owner_id: 'me',
      body: 'My ferry at dawn.',
      created_at: '',
      updated_at: '',
    }
  })
  vi.mocked(api.listPhotos).mockResolvedValue([])
  vi.mocked(api.listOtherEntries).mockImplementation(async (_t, dayId) =>
    dayId === 'day-0'
      ? [voice('maria', 'Maria’s ferry, seasick.')]
      : [voice('', 'Written together before.'), voice('maria', 'Maria alone on day two.')],
  )
  vi.mocked(api.fetchJournalSettings).mockResolvedValue(EACH)
  vi.mocked(api.listPeople).mockResolvedValue([])
  vi.mocked(api.fetchPrepSettings).mockResolvedValue(api.DEFAULT_PREP_SETTINGS)
})
afterEach(async () => {
  cleanup()
  await clearQueue()
})

describe('Journal with a journal each', () => {
  it('shows everyone’s part of each day, and one person’s when picked', async () => {
    const user = userEvent.setup()
    render(
      signedIn(
        <MemoryRouter>
          <TripJournalPage />
        </MemoryRouter>,
      ),
    )
    const day1 = await screen.findByRole('article', { name: 'Day 1' })
    await within(day1).findByText('Maria’s ferry, seasick.')
    expect(within(day1).getByText('My ferry at dawn.')).toBeInTheDocument()
    expect(within(day1).getByText('You')).toBeInTheDocument()
    expect(within(day1).getByText('Maria')).toBeInTheDocument()

    // Day 2: you haven't written; the shared entry and Maria's are there.
    const day2 = screen.getByRole('article', { name: 'Day 2' })
    expect(within(day2).getByText('You haven’t written about this day yet.')).toBeInTheDocument()
    expect(within(day2).getByText('Written together before.')).toBeInTheDocument()

    // Pick Maria: only her parts, and only her days.
    const chips = screen.getByRole('group', { name: 'Whose journal' })
    expect(within(chips).queryByRole('button', { name: /Alex/ })).toBeNull() // viewer: no journal
    await user.click(within(chips).getByRole('button', { name: /Maria/ }))
    expect(within(day1).queryByText('My ferry at dawn.')).toBeNull()
    expect(within(day1).getByText('Maria’s ferry, seasick.')).toBeInTheDocument()

    // Pick yourself: day 2 has nothing of yours, so it goes.
    await user.click(within(chips).getByRole('button', { name: /You/ }))
    expect(screen.queryByRole('article', { name: 'Day 2' })).toBeNull()
  })

  it('leaves out the journals people keep private', async () => {
    vi.mocked(api.fetchJournalSettings).mockResolvedValue({ ...EACH, private_users: ['maria'] })
    vi.mocked(api.listOtherEntries).mockResolvedValue([]) // the server leaves hers out
    render(
      signedIn(
        <MemoryRouter>
          <TripJournalPage />
        </MemoryRouter>,
      ),
    )
    const day1 = await screen.findByRole('article', { name: 'Day 1' })
    expect(within(day1).getByText('My ferry at dawn.')).toBeInTheDocument()
    await waitFor(() => expect(api.fetchSharingData).toHaveBeenCalled())
    // No "hasn't written" line nor chip for someone whose journal is private.
    expect(screen.queryByText(/Maria hasn’t written/)).toBeNull()
    expect(screen.queryByRole('group', { name: 'Whose journal' })).toBeNull()
  })
})

describe('How you keep it', () => {
  it('lets the owner switch to a journal each, after confirming', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchJournalSettings).mockResolvedValue({ ...EACH, mode: 'together' })
    vi.mocked(api.setJournalMode).mockResolvedValue(EACH)
    render(signedIn(<KeepItCard tripId="trip-1" />))
    const journal = await screen.findByRole('radiogroup', { name: 'Journal' })
    const each = within(journal).getByRole('radio', { name: 'Each person' })
    await waitFor(() => expect(each).toBeEnabled())
    await user.click(each)
    const sheet = screen.getByRole('dialog')
    expect(sheet).toHaveTextContent('you and Maria each write your own days')
    expect(sheet).toHaveTextContent('Days already written stay as they are')
    vi.mocked(api.fetchJournalSettings).mockResolvedValue(EACH) // the server now says so
    await user.click(within(sheet).getByRole('button', { name: 'Switch to each person' }))
    expect(api.setJournalMode).toHaveBeenCalledWith('trip-1', 'each')
    await waitFor(() =>
      expect(within(journal).getByRole('radio', { name: 'Each person' })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    )
  })

  it('lets anyone who writes keep their journal private', async () => {
    const user = userEvent.setup()
    vi.mocked(api.setJournalPrivate).mockResolvedValue({ ...EACH, private: true })
    render(signedIn(<KeepItCard tripId="trip-1" />, 'editor'))
    const toggle = await screen.findByRole('switch', { name: 'Others can read my journal' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    // Not the owner: the mode can't be changed.
    const journal = screen.getByRole('radiogroup', { name: 'Journal' })
    await waitFor(() =>
      expect(within(journal).getByRole('radio', { name: 'Together' })).toBeDisabled(),
    )
    vi.mocked(api.fetchJournalSettings).mockResolvedValue({ ...EACH, private: true })
    await user.click(toggle)
    expect(api.setJournalPrivate).toHaveBeenCalledWith('trip-1', true)
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Others can read my journal' })).toHaveAttribute(
        'aria-checked',
        'false',
      ),
    )
  })
})
