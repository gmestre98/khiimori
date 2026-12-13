import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { IDBFactory } from 'fake-indexeddb'
import { TripJournalPage } from './TripJournalPage'
import * as api from '../lib/api'
import type { Day, Trip } from '../lib/api'
import { _resetForTesting, clearQueue, getAll } from '../lib/mutationQueue'

const trip: Trip = {
  id: 'trip-1',
  owner_id: 'u',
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

vi.mock('./useTripShell', () => ({ useTripShell: () => ({ trip }) }))
vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof api>()
  return {
    ...orig,
    fetchDay: vi.fn(),
    fetchJournalEntry: vi.fn(),
    listPhotos: vi.fn(),
    deletePhoto: vi.fn(),
    translateTexts: vi.fn(),
  }
})

function makeDay(date: string, index: number): Day {
  return {
    id: `day-${index}`,
    trip_id: 'trip-1',
    date,
    index,
    notes: '',
    stays: [],
    plan_items:
      index === 0
        ? [
            {
              id: 'p1',
              trip_id: 'trip-1',
              title: 'Gorée',
              location: 'Gorée, Dakar, Senegal',
              status: 'done',
              sort_order: 0,
            },
          ]
        : [],
  }
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory()
  await _resetForTesting()
  vi.mocked(api.fetchDay).mockImplementation(async (_t, date) =>
    makeDay(date, date === '2026-06-01' ? 0 : 1),
  )
  vi.mocked(api.fetchJournalEntry).mockImplementation(async (_t, dayId) => {
    if (dayId !== 'day-0') throw new api.JournalEntryNotFoundError()
    return {
      id: 'e',
      day_id: 'day-0',
      author_id: 'u',
      body: 'Ferry at dawn.',
      created_at: '',
      updated_at: '',
    }
  })
  vi.mocked(api.listPhotos).mockResolvedValue([])
})
afterEach(async () => {
  cleanup()
  await clearQueue()
})

describe('TripJournalPage', () => {
  it('shows written days in a strip and the travelogue entries', async () => {
    render(
      <MemoryRouter>
        <TripJournalPage />
      </MemoryRouter>,
    )
    expect(await screen.findByText('1 of 2 days written')).toBeInTheDocument()
    const strip = screen.getByRole('list', { name: 'Days written' })
    expect(within(strip).getByText('Day 1: written')).toBeInTheDocument()
    expect(within(strip).getByText('Day 2: not written')).toBeInTheDocument()
    const entry = screen.getByRole('article', { name: 'Day 1' })
    expect(within(entry).getByRole('heading', { name: 'Gorée' })).toBeInTheDocument()
    expect(within(entry).getByText('Ferry at dawn.')).toBeInTheDocument()
    // "What happened" is built from done items.
    expect(within(entry).getByText('Gorée', { selector: 'li' })).toBeInTheDocument()
  })

  it('reads the journal in another language, leaving the text as written', async () => {
    const user = userEvent.setup()
    vi.mocked(api.translateTexts).mockImplementation(async (texts) =>
      texts.map((t) => ({ text: t === '' ? '' : `PT: ${t}`, source: t === '' ? '' : 'en' })),
    )
    render(
      <MemoryRouter>
        <TripJournalPage />
      </MemoryRouter>,
    )
    const entry = await screen.findByRole('article', { name: 'Day 1' })
    await user.click(screen.getByRole('button', { name: 'Read in…' }))
    await user.click(screen.getByRole('button', { name: /Português/ }))
    expect(await within(entry).findByText('PT: Ferry at dawn.')).toBeInTheDocument()
    expect(screen.getByText('Translated from English')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Read in Português' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show original' }))
    expect(within(entry).getByText('Ferry at dawn.')).toBeInTheDocument()
    expect(localStorage.getItem('khiimori:journal-lang')).toBe('null')
  })

  it('switches between Days and Photos views', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <TripJournalPage />
      </MemoryRouter>,
    )
    await screen.findByText('1 of 2 days written')
    await user.click(screen.getByRole('button', { name: 'Photos' }))
    expect(screen.getByRole('button', { name: 'Photos' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/No photos yet/)).toBeInTheDocument()
  })

  it('deletes a photo from the Photos view, asking first', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listPhotos).mockImplementation(async (_t, dayId) =>
      dayId === 'day-0'
        ? [
            {
              id: 'ph1',
              journal_entry_id: 'e',
              storage_url: 'https://x/a.jpg',
              thumbnail_url: 'https://x/a_t.jpg',
              caption: 'Ferry',
              size_bytes: 1,
              created_at: '',
            },
          ]
        : [],
    )
    vi.mocked(api.deletePhoto).mockResolvedValue(undefined)
    render(
      <MemoryRouter>
        <TripJournalPage />
      </MemoryRouter>,
    )
    await screen.findByText('1 of 2 days written')
    await user.click(screen.getByRole('button', { name: 'Photos' }))
    await user.click(screen.getByRole('button', { name: 'Photo: Ferry' }))
    await user.click(screen.getByRole('button', { name: 'Delete photo' }))
    expect(api.deletePhoto).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(api.deletePhoto).toHaveBeenCalledWith('trip-1', 'day-0', 'ph1')
    expect(await screen.findByText(/No photos yet/)).toBeInTheDocument()
  })

  it('keeps a delete on the phone when offline', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listPhotos).mockImplementation(async (_t, dayId) =>
      dayId === 'day-0'
        ? [
            {
              id: 'ph1',
              journal_entry_id: 'e',
              storage_url: 'https://x/a.jpg',
              thumbnail_url: '',
              caption: 'Ferry',
              size_bytes: 1,
              created_at: '',
            },
          ]
        : [],
    )
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    render(
      <MemoryRouter>
        <TripJournalPage />
      </MemoryRouter>,
    )
    await screen.findByText('1 of 2 days written')
    await user.click(screen.getByRole('button', { name: 'Photos' }))
    await user.click(screen.getByRole('button', { name: 'Photo: Ferry' }))
    await user.click(screen.getByRole('button', { name: 'Delete photo' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/No photos yet/)).toBeInTheDocument()
    const queued = await getAll()
    expect(queued.map((m) => m.kind)).toEqual(['deletePhoto'])
    online.mockRestore()
  })

  it('shows what the phone has kept when there is no connection', async () => {
    const { writeCache } = await import('../lib/resourceCache')
    const { cacheKeys } = await import('../lib/cacheKeys')
    await writeCache(cacheKeys.day('trip-1', '2026-06-01'), makeDay('2026-06-01', 0))
    await writeCache(cacheKeys.day('trip-1', '2026-06-02'), makeDay('2026-06-02', 1))
    await writeCache(cacheKeys.journal('trip-1', 'day-0'), {
      id: 'e',
      day_id: 'day-0',
      author_id: 'u',
      body: 'Kept on the phone.',
      created_at: '',
      updated_at: '',
    })
    await writeCache(cacheKeys.photos('trip-1', 'day-0'), [
      {
        id: 'ph1',
        journal_entry_id: 'e',
        storage_url: 'https://x/a.jpg',
        thumbnail_url: 'https://x/a_t.jpg',
        caption: 'Ferry',
        size_bytes: 1,
        created_at: '',
      },
    ])
    const offline = new TypeError('Failed to fetch')
    vi.mocked(api.fetchDay).mockRejectedValue(offline)
    vi.mocked(api.fetchJournalEntry).mockRejectedValue(offline)
    vi.mocked(api.listPhotos).mockRejectedValue(offline)
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <TripJournalPage />
      </MemoryRouter>,
    )
    expect(await screen.findByText('Kept on the phone.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Photos' }))
    expect(screen.getByRole('button', { name: 'Photo: Ferry' })).toBeInTheDocument()
  })

  it('offers "Ask someone to write" for the shortcut day', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <TripJournalPage />
      </MemoryRouter>,
    )
    await screen.findByText('1 of 2 days written')
    await user.click(screen.getByRole('button', { name: 'Ask someone to write' }))
    expect(screen.getByRole('dialog', { name: 'Write a note' })).toBeVisible()
  })
})
