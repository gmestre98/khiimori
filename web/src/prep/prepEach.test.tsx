import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { IDBFactory } from 'fake-indexeddb'
import type { ReactNode } from 'react'
import { TripPrepPage } from '../trips/TripPrepPage'
import { KeepItCard } from '../journal/KeepItCard'
import { AuthContext, type AuthContextValue } from '../auth/AuthContext'
import * as api from '../lib/api'
import type { PackingItem, PrepSettings, TripTodo } from '../lib/api'
import { _resetForTesting, clearQueue } from '../lib/mutationQueue'

// A trip keeping prep each: you (me) and Maria have your own to-dos and bags,
// and some things are Shared.

vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof api>()
  return {
    ...orig,
    fetchPrepSettings: vi.fn(),
    setPrepMode: vi.fn(),
    setPrepPrivate: vi.fn(),
    fetchJournalSettings: vi.fn(),
    fetchSharingData: vi.fn(),
    fetchPackingItems: vi.fn(),
    createPackingItem: vi.fn(),
    updatePackingItem: vi.fn(),
    fetchTodos: vi.fn(),
    createTodo: vi.fn(),
    fetchPackingTemplates: vi.fn(),
  }
})

const EACH: PrepSettings = { mode: 'each', private: false, private_users: [] }

function item(id: string, label: string, owner: string, packed = false, by = ''): PackingItem {
  return {
    id,
    trip_id: 'trip-1',
    category: '',
    label,
    quantity: 1,
    note: '',
    packed,
    owner_id: owner,
    packed_by: by,
    position: 0,
    created_at: '',
    updated_at: '',
  }
}

function todo(id: string, title: string, owner: string): TripTodo {
  return {
    id,
    trip_id: 'trip-1',
    title,
    note: '',
    due_date: null,
    done: false,
    owner_id: owner,
    position: 0,
    created_at: '',
    updated_at: '',
  }
}

function signedIn(children: ReactNode, role: api.TripRole = 'owner') {
  vi.mocked(api.fetchSharingData).mockResolvedValue({
    members: [
      { id: 'm1', trip_id: 'trip-1', user_id: 'me', role, name: 'Gonçalo M' },
      { id: 'm2', trip_id: 'trip-1', user_id: 'maria', role: 'editor', name: 'Maria Silva' },
    ],
    invitations: [],
  })
  const auth = { user: { id: 'me', name: 'Gonçalo M' } } as unknown as AuthContextValue
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>
}

function prepPage() {
  return signedIn(
    <MemoryRouter initialEntries={['/trips/trip-1/packing']}>
      <Routes>
        <Route path="/trips/:tripId/packing" element={<TripPrepPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory()
  await _resetForTesting()
  vi.clearAllMocks()
  vi.mocked(api.fetchPrepSettings).mockResolvedValue(EACH)
  vi.mocked(api.fetchJournalSettings).mockResolvedValue(api.DEFAULT_JOURNAL_SETTINGS)
  vi.mocked(api.fetchPackingTemplates).mockResolvedValue([])
  vi.mocked(api.fetchPackingItems).mockResolvedValue([
    item('i1', 'Sandals', 'me'),
    item('i2', 'Rain jacket', 'me', true, 'me'),
    item('i3', 'Scarf', 'maria'),
    item('i4', 'First-aid kit', '', true, 'maria'),
  ])
  vi.mocked(api.fetchTodos).mockResolvedValue([
    todo('t1', 'Buy the JR Pass', 'me'),
    todo('t2', 'Visa photos', 'maria'),
    todo('t3', 'Download offline maps', ''),
  ])
})
afterEach(async () => {
  cleanup()
  await clearQueue()
})

describe('Prep with a list each', () => {
  it('shows each bag at a glance, then one bag with the Shared things', async () => {
    const user = userEvent.setup()
    render(prepPage())
    await user.click(await screen.findByRole('button', { name: 'Packing' }))
    const mine = await screen.findByRole('button', { name: 'Your bag: 1 of 2 packed' })
    expect(screen.getByRole('button', { name: 'Maria’s bag: 0 of 1 packed' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Shared: 1 of 1 packed' })).toBeInTheDocument()

    await user.click(mine)
    expect(screen.getByText('Sandals')).toBeInTheDocument()
    expect(screen.queryByText('Scarf')).toBeNull()
    const shared = screen.getByRole('region', { name: 'Shared' })
    expect(within(shared).getByText('First-aid kit')).toBeInTheDocument()
    expect(within(shared).getByText('packed')).toBeInTheDocument() // by Maria
  })

  it('adds to whoever’s list you pick, yours by default', async () => {
    const user = userEvent.setup()
    vi.mocked(api.createPackingItem).mockImplementation(async (_t, input) =>
      item(input.id!, input.label, input.owner_id ?? ''),
    )
    render(prepPage())
    await user.click(await screen.findByRole('button', { name: 'Packing' }))
    const form = screen.getByRole('form', { name: 'Add packing item' })
    await waitFor(() =>
      expect(within(form).getByRole('radio', { name: /You/ })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    )
    await user.type(within(form).getByLabelText('Item'), 'Tea for the host')
    await user.click(within(form).getByRole('radio', { name: /Maria/ }))
    await user.click(within(form).getByRole('button', { name: 'Add' }))
    // The save first looks at the offline queue, so it isn't instant.
    await waitFor(() =>
      expect(api.createPackingItem).toHaveBeenCalledWith(
        'trip-1',
        expect.objectContaining({ label: 'Tea for the host', owner_id: 'maria' }),
      ),
    )
  })

  it('shows to-dos with who does them, and a person’s own with the Shared ones', async () => {
    const user = userEvent.setup()
    render(prepPage())
    await screen.findByText('Visa photos')
    const chips = await screen.findByRole('group', { name: 'Whose list' })
    await user.click(within(chips).getByRole('button', { name: /You/ }))
    expect(screen.getByText('Buy the JR Pass')).toBeInTheDocument()
    expect(screen.getByText('Download offline maps')).toBeInTheDocument()
    expect(screen.queryByText('Visa photos')).toBeNull()
  })

  it('stays one list when kept together', async () => {
    vi.mocked(api.fetchPrepSettings).mockResolvedValue({ ...EACH, mode: 'together' })
    render(prepPage())
    await screen.findByText('Visa photos')
    expect(screen.queryByRole('group', { name: 'Whose list' })).toBeNull()
    expect(screen.queryByRole('radiogroup', { name: 'Who does it' })).toBeNull()
  })
})

describe('How you keep it: Prep', () => {
  it('lets the owner keep prep each, and anyone keep theirs private', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchPrepSettings).mockResolvedValue({ ...EACH, mode: 'together' })
    vi.mocked(api.setPrepMode).mockResolvedValue(EACH)
    vi.mocked(api.setPrepPrivate).mockResolvedValue({ ...EACH, private: true })
    render(signedIn(<KeepItCard tripId="trip-1" />))
    const prep = await screen.findByRole('radiogroup', { name: 'Prep' })
    const each = within(prep).getByRole('radio', { name: 'Each person' })
    await waitFor(() => expect(each).toBeEnabled())
    await user.click(each)
    const sheet = screen.getByRole('dialog')
    expect(sheet).toHaveTextContent('stay on the Shared list')
    vi.mocked(api.fetchPrepSettings).mockResolvedValue(EACH)
    await user.click(within(sheet).getByRole('button', { name: 'Switch to each person' }))
    expect(api.setPrepMode).toHaveBeenCalledWith('trip-1', 'each')

    const toggle = await screen.findByRole('switch', { name: 'Others can see my to-dos and bag' })
    vi.mocked(api.fetchPrepSettings).mockResolvedValue({ ...EACH, private: true })
    await user.click(toggle)
    expect(api.setPrepPrivate).toHaveBeenCalledWith('trip-1', true)
  })
})
