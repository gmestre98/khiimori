import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { IDBFactory } from 'fake-indexeddb'
import * as api from '../lib/api'
import type { Day, PeopleNote } from '../lib/api'
import { _resetForTesting, clearQueue, enqueue, getAll } from '../lib/mutationQueue'
import { replayQueue } from '../lib/replayQueue'
import { GuestMode } from './GuestMode'
import { DayPeople } from './PeopleViews'

vi.stubGlobal('indexedDB', new IDBFactory())

vi.mock('../lib/api', async (orig) => {
  const actual = await orig<typeof import('../lib/api')>()
  return {
    ...actual,
    listPeople: vi.fn(),
    createPeopleNote: vi.fn(),
    deletePeopleNote: vi.fn(),
    translateTexts: vi.fn(),
  }
})

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value })
}

const day: Day = {
  id: 'day-1',
  trip_id: 'trip-1',
  date: '2026-12-02',
  index: 0,
  notes: '',
  stays: [],
  plan_items: [],
}

function saved(over: Partial<PeopleNote> = {}): PeopleNote {
  return {
    id: 'n1',
    trip_id: 'trip-1',
    day_id: 'day-1',
    body: 'Come back for the jazz festival!',
    author_name: 'Awa',
    author_from: 'Saint-Louis',
    drawing_url: '',
    created_at: '2026-12-02T10:00:00Z',
    ...over,
  }
}

function renderGuest(onClose = vi.fn()) {
  render(
    <GuestMode
      tripId="trip-1"
      dayId="day-1"
      place="Saint-Louis"
      dateLabel="2 Dec"
      ownerName="Gonçalo"
      onClose={onClose}
    />,
  )
  return onClose
}

async function writeNote(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('YOUR NOTE'), 'Come back for the jazz festival!')
  await user.type(screen.getByLabelText('YOUR NAME'), 'Awa')
  await user.type(screen.getByLabelText('FROM (OPTIONAL)'), 'Saint-Louis')
}

beforeEach(async () => {
  await clearQueue()
  vi.clearAllMocks()
  setOnline(true)
  vi.mocked(api.listPeople).mockResolvedValue([])
})
afterEach(async () => {
  cleanup()
  await clearQueue()
  await _resetForTesting()
})

describe('guest screen', () => {
  it('saves the note and thanks the guest, staying locked', async () => {
    const user = userEvent.setup()
    vi.mocked(api.createPeopleNote).mockResolvedValue(saved())
    const onClose = renderGuest()
    expect(
      screen.getByRole('heading', { name: 'Write something for Gonçalo’s trip' }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled()
    await writeNote(user)
    await user.click(screen.getByRole('button', { name: 'Done' }))

    expect(await screen.findByRole('heading', { name: 'Thank you, Awa!' })).toBeVisible()
    const [tripId, dayId, note] = vi.mocked(api.createPeopleNote).mock.calls[0]
    expect([tripId, dayId]).toEqual(['trip-1', 'day-1'])
    expect(note).toMatchObject({
      body: 'Come back for the jazz festival!',
      name: 'Awa',
      from: 'Saint-Louis',
    })
    expect(note.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps the note on the phone when offline', async () => {
    const user = userEvent.setup()
    setOnline(false)
    renderGuest()
    await writeNote(user)
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(await screen.findByRole('heading', { name: 'Thank you, Awa!' })).toBeVisible()
    expect(api.createPeopleNote).not.toHaveBeenCalled()
    const queued = await getAll()
    expect(queued.map((m) => m.kind)).toEqual(['createPeopleNote'])
    expect(queued[0].payload).toMatchObject({
      tripId: 'trip-1',
      dayId: 'day-1',
      note: { body: 'Come back for the jazz festival!', name: 'Awa' },
    })
  })

  it('only unlocks after a long press, and Back does not leave', async () => {
    const onClose = renderGuest()
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(screen.getByRole('dialog', { name: 'Write a note' })).toBeVisible()

    const lock = screen.getByRole('button', { name: 'Hold to cancel and return to your trip' })
    fireEvent.pointerDown(lock)
    fireEvent.pointerUp(lock)
    await new Promise((r) => setTimeout(r, 1000))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.pointerDown(lock)
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 2000 })
  })

  it('starts over for the next person', async () => {
    const user = userEvent.setup()
    vi.mocked(api.createPeopleNote).mockResolvedValue(saved())
    renderGuest()
    await writeNote(user)
    await user.click(screen.getByRole('button', { name: 'Done' }))
    await user.click(await screen.findByRole('button', { name: 'Someone else wants to write' }))
    expect(screen.getByLabelText('YOUR NOTE')).toHaveValue('')
    expect(screen.getByLabelText('YOUR NAME')).toHaveValue('')
  })
})

describe('people on a day', () => {
  it('shows the day’s notes, including one waiting to sync', async () => {
    vi.mocked(api.listPeople).mockResolvedValue([
      saved(),
      saved({ id: 'n2', day_id: 'other-day', body: 'Elsewhere' }),
    ])
    await enqueue('createPeopleNote', {
      tripId: 'trip-1',
      dayId: 'day-1',
      note: { id: 'n3', body: 'Obrigada pela boleia!', name: 'Marta', from: '' },
    })
    render(<DayPeople tripId="trip-1" day={day} canEdit />)
    expect(await screen.findByText('People you met · 2')).toBeVisible()
    expect(screen.getByText('“Come back for the jazz festival!”')).toBeVisible()
    expect(screen.getByText('“Obrigada pela boleia!”')).toBeVisible()
    expect(screen.queryByText('“Elsewhere”')).not.toBeInTheDocument()
    expect(screen.getByText('Waiting to sync')).toBeVisible()
  })

  it('deletes a note, asking first', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listPeople).mockResolvedValue([saved()])
    vi.mocked(api.deletePeopleNote).mockResolvedValue()
    render(<DayPeople tripId="trip-1" day={day} canEdit />)
    await user.click(await screen.findByRole('button', { name: 'Note from Awa' }))
    await user.click(screen.getByRole('button', { name: 'Delete note' }))
    expect(api.deletePeopleNote).not.toHaveBeenCalled()
    vi.mocked(api.listPeople).mockResolvedValue([])
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(api.deletePeopleNote).toHaveBeenCalledWith('trip-1', 'n1')
    await waitFor(() => expect(screen.queryByText('People you met · 1')).not.toBeInTheDocument())
  })

  it('shows a note as written, translating it only when asked', async () => {
    const user = userEvent.setup()
    localStorage.setItem('khiimori:journal-lang', JSON.stringify('en'))
    vi.mocked(api.listPeople).mockResolvedValue([
      saved({ id: 'n-fr', body: 'Reviens pour le festival de jazz !' }),
    ])
    vi.mocked(api.translateTexts).mockResolvedValue([
      { text: 'Come back for the jazz festival!', source: 'fr' },
    ])
    render(<DayPeople tripId="trip-1" day={day} canEdit />)
    await user.click(await screen.findByRole('button', { name: 'Note from Awa' }))
    const sheet = screen.getByRole('dialog')
    expect(sheet).toHaveTextContent('Reviens pour le festival de jazz !')
    expect(api.translateTexts).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Translate' }))
    expect(screen.getByRole('menuitemradio', { name: 'Original' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await user.click(screen.getByRole('menuitemradio', { name: 'English' }))
    await waitFor(() => expect(sheet).toHaveTextContent('Come back for the jazz festival!'))
    expect(sheet).toHaveTextContent('from French')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'English' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Original' }))
    expect(sheet).toHaveTextContent('Reviens pour le festival de jazz !')
    expect(screen.getByRole('button', { name: 'Translate' })).toBeInTheDocument()
    localStorage.removeItem('khiimori:journal-lang')
    localStorage.removeItem('khiimori:note-lang')
    localStorage.removeItem('khiimori:note-langs-recent')
  })

  it('shows the words first and the drawing below them', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listPeople).mockResolvedValue([
      saved({ id: 'n-draw', body: 'A tiny boat for you', drawing_url: '/d/boat.png' }),
    ])
    render(<DayPeople tripId="trip-1" day={day} canEdit />)
    const card = await screen.findByRole('button', { name: 'Note from Awa' })
    const cardText = within(card).getByText('“A tiny boat for you”')
    expect(cardText.compareDocumentPosition(card.querySelector('img')!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    await user.click(card)
    const sheet = screen.getByRole('dialog')
    const words = within(sheet).getByText('“A tiny boat for you”')
    const translate = within(sheet).getByRole('button', { name: 'Translate' })
    const drawing = within(sheet).getByRole('img', { name: 'Drawing' })
    expect(words.compareDocumentPosition(translate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(
      translate.compareDocumentPosition(drawing) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('offers only the last two languages, searching for any other', async () => {
    const user = userEvent.setup()
    localStorage.setItem('khiimori:note-langs-recent', JSON.stringify(['pt', 'en', 'de', 'it']))
    vi.mocked(api.listPeople).mockResolvedValue([
      saved({ id: 'n-fr2', body: 'Merci pour le thé !' }),
    ])
    vi.mocked(api.translateTexts).mockResolvedValue([{ text: '¡Gracias por el té!', source: 'fr' }])
    render(<DayPeople tripId="trip-1" day={day} canEdit />)
    await user.click(await screen.findByRole('button', { name: 'Note from Awa' }))
    const sheet = screen.getByRole('dialog')
    await user.click(screen.getByRole('button', { name: 'Translate' }))
    const names = screen.getAllByRole('menuitemradio').map((b) => b.textContent)
    expect(names).toEqual(['Português', 'English', 'Original'])

    await user.type(screen.getByLabelText('Other language'), 'span')
    await user.click(screen.getByRole('menuitemradio', { name: /Español/ }))
    await waitFor(() => expect(sheet).toHaveTextContent('¡Gracias por el té!'))
    expect(api.translateTexts).toHaveBeenLastCalledWith(
      ['Merci pour le thé !'],
      'es',
      expect.anything(),
    )
    expect(localStorage.getItem('khiimori:note-langs-recent')).toBe('["es","pt"]')
    expect(localStorage.getItem('khiimori:journal-lang')).toBeNull()

    // Tapping outside closes the menu.
    await user.click(screen.getByRole('button', { name: 'Español' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await user.click(within(sheet).getByText('Awa · Saint-Louis'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    localStorage.removeItem('khiimori:note-lang')
    localStorage.removeItem('khiimori:note-langs-recent')
  })

  it('hides the ask button for people who can only read', async () => {
    render(<DayPeople tripId="trip-1" day={day} canEdit={false} />)
    await waitFor(() => expect(api.listPeople).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Ask someone to write' })).not.toBeInTheDocument()
  })
})

describe('sync', () => {
  it('sends a note kept on the phone when back online', async () => {
    vi.mocked(api.createPeopleNote).mockResolvedValue(saved({ id: 'n3' }))
    await enqueue('createPeopleNote', {
      tripId: 'trip-1',
      dayId: 'day-1',
      note: { id: 'n3', body: 'Hi', name: 'Marta', from: '' },
    })
    await replayQueue()
    expect(api.createPeopleNote).toHaveBeenCalledWith('trip-1', 'day-1', {
      id: 'n3',
      body: 'Hi',
      name: 'Marta',
      from: '',
    })
    expect(await getAll()).toHaveLength(0)
  })
})
