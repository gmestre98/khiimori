import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { IDBFactory } from 'fake-indexeddb'
import * as api from '../lib/api'
import type { JournalEntry, Photo } from '../lib/api'
import { _resetForTesting, clearQueue, getAll } from '../lib/mutationQueue'
import { replayQueue } from '../lib/replayQueue'
import { JournalEditor } from './JournalEditor'
import { PhotoGrid } from './PhotoGrid'
import { shownLists } from './photoList'
import { mergeBodies, queueJournal } from './journalQueue'

vi.stubGlobal('indexedDB', new IDBFactory())

vi.mock('../lib/api', async (orig) => {
  const actual = await orig<typeof import('../lib/api')>()
  return {
    ...actual,
    fetchJournalEntry: vi.fn(),
    upsertJournalEntry: vi.fn(),
    listPhotos: vi.fn(),
    uploadPhoto: vi.fn(),
    deletePhoto: vi.fn(),
    fetchTripUsage: vi.fn(),
  }
})

function entry(body: string): JournalEntry {
  return {
    id: 'e1',
    day_id: 'day-1',
    author_id: 'u1',
    body,
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z',
  }
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value })
}

beforeEach(async () => {
  shownLists.clear()
  await clearQueue()
  vi.clearAllMocks()
  setOnline(true)
  vi.mocked(api.listPhotos).mockResolvedValue([])
  vi.mocked(api.fetchTripUsage).mockResolvedValue({
    used_bytes: 0,
    cap_bytes: 1e9,
    near_cap: false,
    used_pct: 0,
  })
})
afterEach(async () => {
  cleanup()
  await clearQueue()
  await _resetForTesting()
})

describe('offline journal text', () => {
  it('keeps text on the phone when the connection fails, and shows it after a refresh', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchJournalEntry).mockResolvedValue(entry('Morning in Dakar.'))
    // "Online" on paper, but requests fail (plane wifi).
    vi.mocked(api.upsertJournalEntry).mockRejectedValue(new TypeError('Failed to fetch'))
    const { unmount } = render(<JournalEditor tripId="trip-1" dayId="day-1" />)
    const box = await screen.findByDisplayValue('Morning in Dakar.')
    await user.type(box, ' Then the gare.')
    await waitFor(
      () =>
        expect(screen.getByText('Saved on this phone — syncs when you’re online')).toBeVisible(),
      { timeout: 3000 },
    )
    const queued = await getAll()
    expect(queued).toHaveLength(1)
    expect(queued[0].kind).toBe('upsertJournalEntry')

    // Refresh while offline: the server copy is the old one (or unreachable).
    unmount()
    setOnline(false)
    vi.mocked(api.fetchJournalEntry).mockRejectedValue(new TypeError('Failed to fetch'))
    render(<JournalEditor tripId="trip-1" dayId="day-1" />)
    expect(await screen.findByDisplayValue('Morning in Dakar. Then the gare.')).toBeVisible()
  })

  it('lets you write on a day that was never saved on the phone, merging on sync', async () => {
    const user = userEvent.setup()
    setOnline(false)
    vi.mocked(api.fetchJournalEntry).mockRejectedValue(new TypeError('Failed to fetch'))
    render(<JournalEditor tripId="trip-1" dayId="day-1" />)
    expect(await screen.findByText(/isn’t on this phone yet/)).toBeVisible()
    await user.type(screen.getByLabelText('Journal entry'), 'Sunset at Ngor.')
    await waitFor(async () => expect(await getAll()).toHaveLength(1), { timeout: 3000 })

    // Back online: the server already had text for that day; nothing is lost.
    setOnline(true)
    vi.mocked(api.fetchJournalEntry).mockResolvedValue(entry('Arrived late.'))
    vi.mocked(api.upsertJournalEntry).mockImplementation(async (_t, _d, input) =>
      entry(input.body ?? ''),
    )
    await replayQueue()
    expect(api.upsertJournalEntry).toHaveBeenCalledWith('trip-1', 'day-1', {
      body: 'Arrived late.\n\nSunset at Ngor.',
    })
  })

  it('keeps only the newest queued text per day', async () => {
    await queueJournal({ tripId: 't', dayId: 'd', input: { body: 'a' }, merge: true })
    await queueJournal({ tripId: 't', dayId: 'd', input: { body: 'ab' } })
    const all = await getAll()
    expect(all).toHaveLength(1)
    expect(all[0].payload).toMatchObject({ input: { body: 'ab' }, merge: true })
  })

  it('merges without repeating text', () => {
    expect(mergeBodies('', 'new')).toBe('new')
    expect(mergeBodies('old', 'old and new')).toBe('old and new')
    expect(mergeBodies('old', 'new')).toBe('old\n\nnew')
  })
})

describe('offline photos', () => {
  it('opens a photo waiting to upload in the viewer, and can drop it there', async () => {
    const user = userEvent.setup()
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:waiting', revokeObjectURL: () => {} }),
    )
    vi.mocked(api.uploadPhoto).mockRejectedValue(new TypeError('Failed to fetch'))
    render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    await user.upload(
      screen.getByLabelText('Attach photos'),
      new File(['img'], 'ngor.jpg', { type: 'image/jpeg' }),
    )
    await user.click(await screen.findByRole('button', { name: 'View photo waiting to upload' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.querySelector('img:not([aria-hidden])')).toHaveAttribute('src', 'blob:waiting')
    expect(screen.getByText('Waiting to upload — kept on this phone')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Delete photo' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(async () => expect(await getAll()).toHaveLength(0))
    await waitFor(() => expect(screen.queryByText('Waiting to upload')).not.toBeInTheDocument())
  })

  it('keeps a photo on the phone when the upload fails and shows it as waiting', async () => {
    const user = userEvent.setup()
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }),
    )
    vi.mocked(api.uploadPhoto).mockRejectedValue(new TypeError('Failed to fetch'))
    render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    const file = new File(['img'], 'ngor.jpg', { type: 'image/jpeg' })
    await user.upload(screen.getByLabelText('Attach photos'), file)
    expect(await screen.findByText('Waiting to upload')).toBeVisible()
    expect((await getAll())[0].kind).toBe('uploadPhoto')

    await user.click(screen.getByRole('button', { name: 'Remove photo waiting to upload' }))
    await waitFor(() => expect(screen.queryByText('Waiting to upload')).not.toBeInTheDocument())
    expect(await getAll()).toHaveLength(0)
  })

  it('shows the phone’s saved photos when the list can’t load', async () => {
    const { writeCache } = await import('../lib/resourceCache')
    const { cacheKeys } = await import('../lib/cacheKeys')
    const photo = {
      id: 'p1',
      journal_entry_id: 'e1',
      storage_url: 'https://x/full.jpg',
      thumbnail_url: 'https://x/thumb.jpg',
      caption: 'Ngor',
      size_bytes: 1,
      created_at: '',
    } as Photo
    await writeCache(cacheKeys.photos('trip-1', 'day-1'), [photo])
    vi.mocked(api.listPhotos).mockRejectedValue(new TypeError('Failed to fetch'))
    render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    expect(await screen.findByRole('button', { name: 'View photo: Ngor' })).toBeVisible()
  })

  it('keeps the saved photo links when the server’s list is unchanged', async () => {
    const { writeCache } = await import('../lib/resourceCache')
    const { cacheKeys } = await import('../lib/cacheKeys')
    const saved = {
      id: 'p1',
      journal_entry_id: 'e1',
      storage_url: 'https://x/full.jpg?sig=old',
      thumbnail_url: 'https://x/thumb.jpg?sig=old',
      caption: 'Ngor',
      size_bytes: 1,
      created_at: '',
    } as Photo
    await writeCache(cacheKeys.photos('trip-1', 'day-1'), [saved])
    vi.mocked(api.listPhotos).mockResolvedValue([
      {
        ...saved,
        storage_url: 'https://x/full.jpg?sig=new',
        thumbnail_url: 'https://x/thumb.jpg?sig=new',
      },
    ])
    const { container } = render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    await screen.findByRole('button', { name: 'View photo: Ngor' })
    await waitFor(() => expect(api.listPhotos).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20))
    const img = container.querySelector('img:not([aria-hidden])') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('https://x/thumb.jpg?sig=old')
  })

  it('shows a changed caption from the server', async () => {
    const { writeCache } = await import('../lib/resourceCache')
    const { cacheKeys } = await import('../lib/cacheKeys')
    const saved = {
      id: 'p1',
      journal_entry_id: 'e1',
      storage_url: 'https://x/full.jpg?sig=old',
      thumbnail_url: 'https://x/thumb.jpg?sig=old',
      caption: 'Ngor',
      size_bytes: 1,
      created_at: '',
    } as Photo
    await writeCache(cacheKeys.photos('trip-1', 'day-1'), [saved])
    vi.mocked(api.listPhotos).mockResolvedValue([{ ...saved, caption: 'Ngor island' }])
    render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    expect(await screen.findByRole('button', { name: 'View photo: Ngor island' })).toBeVisible()
  })
})

describe('deleting photos', () => {
  const photo = {
    id: 'p1',
    journal_entry_id: 'e1',
    storage_url: 'https://x/full.jpg',
    thumbnail_url: 'https://x/thumb.jpg',
    caption: 'Rosso ferry',
    size_bytes: 1,
    created_at: '',
  } as Photo

  it('asks first, then deletes', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listPhotos).mockResolvedValue([photo])
    vi.mocked(api.deletePhoto).mockResolvedValue()
    render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    await user.click(await screen.findByRole('button', { name: 'Delete photo' }))
    expect(screen.getByText('Delete this photo? This can’t be undone.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'View photo: Rosso ferry' }),
      ).not.toBeInTheDocument(),
    )
    expect(api.deletePhoto).toHaveBeenCalledWith('trip-1', 'day-1', 'p1')
  })

  it('can delete from the photo viewer, or cancel', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listPhotos).mockResolvedValue([photo])
    render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    await user.click(await screen.findByRole('button', { name: 'View photo: Rosso ferry' }))
    const viewer = screen.getByRole('dialog', { name: 'Photo: Rosso ferry' })
    await user.click(within(viewer).getByRole('button', { name: 'Delete photo' }))
    await user.click(within(viewer).getByRole('button', { name: 'Cancel' }))
    expect(api.deletePhoto).not.toHaveBeenCalled()
    expect(within(viewer).getByRole('button', { name: 'Delete photo' })).toBeVisible()
  })

  it('keeps an offline delete on the phone, hidden after a refresh', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listPhotos).mockResolvedValue([photo])
    vi.mocked(api.deletePhoto).mockRejectedValue(new TypeError('Failed to fetch'))
    const { unmount } = render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    await user.click(await screen.findByRole('button', { name: 'Delete photo' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(async () => expect((await getAll()).map((m) => m.kind)).toEqual(['deletePhoto']))

    unmount()
    const before = vi.mocked(api.listPhotos).mock.calls.length
    render(<PhotoGrid tripId="trip-1" dayId="day-1" />)
    await waitFor(() => expect(vi.mocked(api.listPhotos).mock.calls.length).toBeGreaterThan(before))
    await new Promise((r) => setTimeout(r, 50))
    expect(
      screen.queryByRole('button', { name: 'View photo: Rosso ferry' }),
    ).not.toBeInTheDocument()
  })
})
