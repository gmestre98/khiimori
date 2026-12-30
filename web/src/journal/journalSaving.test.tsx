// The diary must keep the newest text, on the right day, whatever the timing:
// switching days quickly, slow saves, photo uploads and stale saved copies.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { IDBFactory } from 'fake-indexeddb'
import * as api from '../lib/api'
import type { JournalEntry } from '../lib/api'
import { _resetForTesting, clearQueue, enqueue, getAll } from '../lib/mutationQueue'
import { replayQueue } from '../lib/replayQueue'
import { clearCache, readCache, writeCache } from '../lib/resourceCache'
import { cacheKeys } from '../lib/cacheKeys'
import { JournalEditor } from './JournalEditor'
import { queueJournal } from './journalQueue'
import { shownLists } from './photoList'

vi.stubGlobal('indexedDB', new IDBFactory())

vi.mock('../lib/api', async (orig) => {
  const actual = await orig<typeof import('../lib/api')>()
  return {
    ...actual,
    fetchJournalEntry: vi.fn(),
    upsertJournalEntry: vi.fn(),
    listPhotos: vi.fn(),
    uploadPhoto: vi.fn(),
    fetchTripUsage: vi.fn(),
  }
})

// A small server: one text per day, each save stamped later than the last.
let server: Map<string, JournalEntry>
let clock: number
function store(dayId: string, body: string): JournalEntry {
  const at = new Date(Date.UTC(2026, 11, 1) + ++clock * 1000).toISOString()
  const e = {
    id: `e-${dayId}`,
    day_id: dayId,
    author_id: 'u',
    body,
    created_at: at,
    updated_at: at,
  }
  server.set(dayId, e)
  return e
}
const box = () => screen.getByLabelText<HTMLTextAreaElement>('Journal entry')
const write = (value: string) => fireEvent.change(box(), { target: { value } })
const editor = (dayId: string) => <JournalEditor tripId="t" dayId={dayId} />
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const text = (dayId: string) => server.get(dayId)?.body

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}

beforeEach(async () => {
  server = new Map()
  clock = 0
  shownLists.clear()
  await clearQueue()
  await clearCache()
  vi.resetAllMocks()
  vi.mocked(api.fetchJournalEntry).mockImplementation(async (_t, d) => {
    const e = server.get(d)
    if (!e) throw new api.JournalEntryNotFoundError()
    return e
  })
  vi.mocked(api.upsertJournalEntry).mockImplementation(async (_t, d, i) => store(d, i.body ?? ''))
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
  await sleep(20)
  await clearQueue()
  await _resetForTesting()
})

describe('writing several days in a row', () => {
  it('saves the last words when you move to another day right after typing', async () => {
    store('d1', 'One')
    store('d2', 'Two')
    const { rerender } = render(editor('d1'))
    await screen.findByDisplayValue('One')
    write('One, finished')
    rerender(editor('d2'))
    await screen.findByDisplayValue('Two')
    await waitFor(() => expect(text('d1')).toBe('One, finished'))
    expect(text('d2')).toBe('Two')
  })

  it('never carries one day’s text into another that is still loading', async () => {
    store('d1', 'One')
    store('d2', 'Two')
    const { rerender } = render(editor('d1'))
    await screen.findByDisplayValue('One')
    write('One more')
    const slow = deferred<JournalEntry>()
    vi.mocked(api.fetchJournalEntry).mockImplementationOnce(() => slow.promise)
    rerender(editor('d2'))
    expect(box()).toHaveValue('')
    write('Typed early')
    slow.resolve(server.get('d2')!)
    await waitFor(() => expect(text('d2')).toBe('Two\n\nTyped early'), { timeout: 2000 })
    expect(text('d1')).toBe('One more')
  })

  it('shows the new text when you come straight back while it is still saving', async () => {
    store('d1', 'One')
    const { rerender } = render(editor('d1'))
    await screen.findByDisplayValue('One')
    const slow = deferred<JournalEntry>()
    vi.mocked(api.upsertJournalEntry).mockImplementationOnce(() => slow.promise)
    write('One edited')
    rerender(editor('d2'))
    rerender(editor('d1'))
    await screen.findByDisplayValue('One edited')
    await sleep(50)
    expect(box()).toHaveValue('One edited')
    slow.resolve(store('d1', 'One edited'))
  })

  it('keeps text typed on a day that never finished loading', async () => {
    store('d1', 'One')
    vi.mocked(api.fetchJournalEntry).mockImplementationOnce(() => new Promise(() => {}))
    const { unmount } = render(editor('d1'))
    await waitFor(() => expect(api.fetchJournalEntry).toHaveBeenCalled())
    write('Early')
    unmount()
    await waitFor(async () => expect(await getAll()).toHaveLength(1))
    await replayQueue()
    expect(text('d1')).toBe('One\n\nEarly')
  })

  it('keeps the last words when the app is put away', async () => {
    store('d1', 'One')
    render(editor('d1'))
    await screen.findByDisplayValue('One')
    write('One, last words')
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    hidden.mockRestore()
    await waitFor(() => expect(text('d1')).toBe('One, last words'), { timeout: 500 })
  })
})

describe('edits are not overruled', () => {
  it('sends saves one at a time, so a slow older one can’t land last', async () => {
    store('d1', '')
    render(editor('d1'))
    await waitFor(() => expect(api.fetchJournalEntry).toHaveBeenCalled())
    await sleep(20)
    const slow = deferred<JournalEntry>()
    vi.mocked(api.upsertJournalEntry).mockImplementationOnce(() => slow.promise)
    write('old')
    await waitFor(() => expect(api.upsertJournalEntry).toHaveBeenCalledTimes(1), { timeout: 2000 })
    write('new')
    await sleep(900)
    slow.reject(new TypeError('Failed to fetch')) // the old save fails and is kept for later
    await sleep(100)
    await replayQueue()
    expect(text('d1')).toBe('new')
  })

  it('saves a change back to the original text', async () => {
    store('d1', 'Original')
    render(editor('d1'))
    await screen.findByDisplayValue('Original')
    write('Changed')
    await waitFor(() => expect(text('d1')).toBe('Changed'), { timeout: 2000 })
    write('Original')
    await waitFor(() => expect(text('d1')).toBe('Original'), { timeout: 2000 })
  })

  it('ignores an answer older than what this phone already saved', async () => {
    const old = store('d1', 'Old')
    const { unmount } = render(editor('d1'))
    await screen.findByDisplayValue('Old')
    write('New')
    await waitFor(() => expect(text('d1')).toBe('New'), { timeout: 2000 })
    await screen.findByText('Saved')
    unmount()
    // A dropped connection: the app's offline copy answers with the old text.
    vi.mocked(api.fetchJournalEntry).mockResolvedValue(old)
    render(editor('d1'))
    await screen.findByDisplayValue('New')
    await sleep(50)
    expect(box()).toHaveValue('New')
    expect((await readCache<JournalEntry>(cacheKeys.journal('t', 'd1')))?.data.body).toBe('New')
  })

  it('still shows a newer version written on another device', async () => {
    await writeCache(cacheKeys.journal('t', 'd1'), store('d1', 'Phone'))
    store('d1', 'Laptop')
    render(editor('d1'))
    await screen.findByDisplayValue('Laptop')
  })

  it('remembers synced text for days that are not open', async () => {
    store('d1', 'Old')
    await queueJournal({ tripId: 't', dayId: 'd1', input: { body: 'Synced later' } })
    await replayQueue()
    const kept = await readCache<JournalEntry>(cacheKeys.journal('t', 'd1'))
    expect(kept?.data.body).toBe('Synced later')
  })
})

describe('writing while photos upload', () => {
  const files = [1, 2].map((n) => new File(['x'], `${n}.jpg`, { type: 'image/jpeg' }))
  const attach = (list: File[]) =>
    fireEvent.change(screen.getByLabelText('Attach photos'), { target: { files: list } })

  it('does not put back the text from before the upload', async () => {
    render(editor('d1'))
    await sleep(50)
    const first = deferred<api.Photo>()
    vi.mocked(api.uploadPhoto).mockImplementationOnce(() => first.promise)
    vi.mocked(api.uploadPhoto).mockRejectedValue(new Error('API returned HTTP 400'))
    attach(files)
    await waitFor(() => expect(api.uploadPhoto).toHaveBeenCalledTimes(1))
    write('Written meanwhile')
    await waitFor(() => expect(text('d1')).toBe('Written meanwhile'), { timeout: 2000 })
    first.reject(new Error('API returned HTTP 400'))
    await waitFor(() => expect(api.uploadPhoto).toHaveBeenCalledTimes(2))
    expect(text('d1')).toBe('Written meanwhile')
  })

  it('does not blank the diary when a photo is added before the day has loaded', async () => {
    store('d1', 'Already written')
    const slow = deferred<JournalEntry>()
    vi.mocked(api.fetchJournalEntry).mockImplementationOnce(() => slow.promise)
    vi.mocked(api.uploadPhoto).mockRejectedValue(new Error('API returned HTTP 400'))
    render(editor('d1'))
    attach(files.slice(0, 1))
    await sleep(50)
    slow.resolve(server.get('d1')!)
    await waitFor(() => expect(api.uploadPhoto).toHaveBeenCalled())
    expect(text('d1')).toBe('Already written')
  })

  it('keeps the day’s text ahead of its waiting photos', async () => {
    await queueJournal({ tripId: 't', dayId: 'd1', input: { body: '' } })
    await enqueue('uploadPhoto', { tripId: 't', dayId: 'd1', file: files[0] })
    await queueJournal({ tripId: 't', dayId: 'd1', input: { body: 'Later text' } })
    const all = await getAll()
    expect(all.map((m) => m.kind)).toEqual(['upsertJournalEntry', 'uploadPhoto'])
    expect(all[0].payload).toMatchObject({ input: { body: 'Later text' } })
  })
})
