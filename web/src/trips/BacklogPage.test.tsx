import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { BacklogPage } from './BacklogPage'
import * as api from '../lib/api'
import type { PlanItem, Trip } from '../lib/api'

function makeTrip(overrides?: Partial<Trip>): Trip {
  return {
    id: 'trip-1',
    owner_id: 'user-1',
    name: 'Test Trip',
    destinations: [],
    start_date: '2026-06-01',
    end_date: '2026-06-03',
    base_currency: 'EUR',
    cover: '',
    status: 'upcoming',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    is_current: false,
    ...overrides,
  }
}

function makePlanItem(overrides?: Partial<PlanItem>): PlanItem {
  return {
    id: 'item-1',
    trip_id: 'trip-1',
    title: 'See the Eiffel Tower',
    sort_order: 0,
    status: 'idea',
    ...overrides,
  }
}

import { cacheKeys } from '../lib/cacheKeys'
import { clearCache, writeCache } from '../lib/resourceCache'

vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof api>()
  return {
    ...orig,
    fetchBacklog: vi.fn(),
    createPlanItem: vi.fn(),
    updatePlanItem: vi.fn(),
    fetchDay: vi.fn(),
    promotePlanItem: vi.fn(),
    deletePlanItem: vi.fn(),
  }
})

vi.mock('./useTripShell', () => ({
  useTripShell: vi.fn(() => ({ trip: makeTrip() })),
}))

function renderBacklogPage(tripId = 'trip-1') {
  return render(
    <MemoryRouter initialEntries={[`/trips/${tripId}/backlog`]}>
      <Routes>
        <Route path="/trips/:tripId/backlog" element={<BacklogPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  return clearCache()
})

describe('BacklogPage', () => {
  it('shows loading state before data arrives', () => {
    vi.mocked(api.fetchBacklog).mockReturnValue(new Promise(() => {}))
    renderBacklogPage()
    expect(screen.getByText('Loading ideas…')).toBeInTheDocument()
  })

  it('renders backlog items after load', async () => {
    const item = makePlanItem()
    vi.mocked(api.fetchBacklog).mockResolvedValue([item])
    renderBacklogPage()
    await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())
  })

  it('shows the ideas kept on the phone while the connection is slow', async () => {
    await writeCache(cacheKeys.backlog('trip-1'), [makePlanItem()])
    vi.mocked(api.fetchBacklog).mockReturnValue(new Promise(() => {}))
    renderBacklogPage()
    expect(await screen.findByText('See the Eiffel Tower')).toBeInTheDocument()
    expect(screen.queryByText('Loading ideas…')).not.toBeInTheDocument()
  })

  it('shows empty message when backlog is empty', async () => {
    vi.mocked(api.fetchBacklog).mockResolvedValue([])
    renderBacklogPage()
    await waitFor(() => expect(screen.getByText(/No ideas yet\./)).toBeInTheDocument())
  })

  it('shows error message on fetch failure', async () => {
    vi.mocked(api.fetchBacklog).mockRejectedValue(new Error('network'))
    renderBacklogPage()
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load backlog.')
  })

  it('renders the shared plan-item add form', async () => {
    vi.mocked(api.fetchBacklog).mockResolvedValue([])
    renderBacklogPage()
    // The backlog reuses the day's full-detail add form (title + kind picker),
    // rather than a title-only quick-add.
    await waitFor(() => expect(screen.getByLabelText('New idea')).toBeInTheDocument())
    // Kind chips appear once the add bar is focused.
    expect(screen.queryByRole('group', { name: 'Kind' })).not.toBeInTheDocument()
    fireEvent.focus(screen.getByLabelText('New idea'))
    expect(screen.getByRole('group', { name: 'Kind' })).toBeInTheDocument()
  })

  it('adds a new backlog idea via the shared form and shows it in the list', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchBacklog).mockResolvedValue([])
    const newItem = makePlanItem({ id: 'new-1', title: 'Visit the Louvre' })
    vi.mocked(api.createPlanItem).mockResolvedValue(newItem)

    renderBacklogPage()
    await waitFor(() => expect(screen.getByLabelText('New idea')).toBeInTheDocument())

    await user.type(screen.getByLabelText('New idea'), 'Visit the Louvre')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(screen.getByText('Visit the Louvre')).toBeInTheDocument())
    // Creating from the backlog omits a day (day_id: null) so the item lands in
    // the backlog, exactly as adding to a day sends that day's id.
    expect(api.createPlanItem).toHaveBeenCalledWith(
      'trip-1',
      expect.objectContaining({ title: 'Visit the Louvre', day_id: null }),
    )
  })

  it('clears the form after a successful add', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchBacklog).mockResolvedValue([])
    vi.mocked(api.createPlanItem).mockResolvedValue(makePlanItem({ id: 'new-1', title: 'Picnic' }))

    renderBacklogPage()
    await waitFor(() => expect(screen.getByLabelText('New idea')).toBeInTheDocument())

    const input = screen.getByLabelText('New idea') as HTMLInputElement
    await user.type(input, 'Picnic')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(input.value).toBe(''))
  })

  it('carries the full plan detail (kind, location) into the created idea', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchBacklog).mockResolvedValue([])
    vi.mocked(api.createPlanItem).mockResolvedValue(
      makePlanItem({ id: 'new-1', title: 'Ferry to the island' }),
    )

    renderBacklogPage()
    await waitFor(() => expect(screen.getByLabelText('New idea')).toBeInTheDocument())

    await user.type(screen.getByLabelText('New idea'), 'Ferry to the island')
    // Switch the kind — a detail that only the full form can capture.
    await user.click(screen.getByRole('button', { name: /Food/ }))
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() =>
      expect(api.createPlanItem).toHaveBeenCalledWith(
        'trip-1',
        expect.objectContaining({ title: 'Ferry to the island', day_id: null, kind: 'food' }),
      ),
    )
  })

  it('shows error when add fails', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchBacklog).mockResolvedValue([])
    vi.mocked(api.createPlanItem).mockRejectedValue(new Error('network'))

    renderBacklogPage()
    await waitFor(() => expect(screen.getByLabelText('New idea')).toBeInTheDocument())

    await user.type(screen.getByLabelText('New idea'), 'Bad idea')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByRole('alert')).toHaveTextContent('Could not add item.')
  })

  describe('promote to day', () => {
    it('renders an Add to a day button on each idea', async () => {
      const item = makePlanItem()
      vi.mocked(api.fetchBacklog).mockResolvedValue([item])
      renderBacklogPage()
      await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())
      expect(
        screen.getByRole('button', { name: /Add See the Eiffel Tower to a day/ }),
      ).toBeInTheDocument()
    })

    it('clicking Add to a day shows the day picker', async () => {
      const user = userEvent.setup()
      const item = makePlanItem()
      vi.mocked(api.fetchBacklog).mockResolvedValue([item])
      renderBacklogPage()
      await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())

      await user.click(screen.getByRole('button', { name: /Add See the Eiffel Tower to a day/ }))
      expect(screen.getByLabelText('Target day')).toBeInTheDocument()
    })

    it('confirming calls promotePlanItem and removes the idea', async () => {
      const user = userEvent.setup()
      const item = makePlanItem()
      vi.mocked(api.fetchBacklog).mockResolvedValue([item])
      vi.mocked(api.fetchDay).mockResolvedValue({
        id: 'day-1',
        trip_id: 'trip-1',
        date: '2026-06-01',
        index: 0,
        notes: '',
        stays: [],
        plan_items: [],
      })
      vi.mocked(api.promotePlanItem).mockResolvedValue({ ...item, day_id: 'day-1' })

      renderBacklogPage()
      await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())

      await user.click(screen.getByRole('button', { name: /Add See the Eiffel Tower to a day/ }))
      await user.click(screen.getByRole('button', { name: 'Add to day' }))

      await waitFor(() =>
        expect(screen.queryByText('See the Eiffel Tower')).not.toBeInTheDocument(),
      )
      expect(api.promotePlanItem).toHaveBeenCalledWith('trip-1', 'item-1', 'day-1')
    })
  })

  describe('delete', () => {
    it('deletes an idea after confirming and removes it from the list', async () => {
      const user = userEvent.setup()
      const item = makePlanItem()
      vi.mocked(api.fetchBacklog).mockResolvedValue([item])
      vi.mocked(api.deletePlanItem).mockResolvedValue(undefined)

      renderBacklogPage()
      await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())

      await user.click(screen.getByRole('button', { name: /Delete See the Eiffel Tower/ }))
      await user.click(screen.getByRole('button', { name: /Confirm delete See the Eiffel Tower/ }))

      await waitFor(() =>
        expect(screen.queryByText('See the Eiffel Tower')).not.toBeInTheDocument(),
      )
      expect(api.deletePlanItem).toHaveBeenCalledWith('trip-1', 'item-1')
    })

    it('cancelling the delete confirm keeps the item', async () => {
      const user = userEvent.setup()
      const item = makePlanItem()
      vi.mocked(api.fetchBacklog).mockResolvedValue([item])

      renderBacklogPage()
      await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())

      await user.click(screen.getByRole('button', { name: /Delete See the Eiffel Tower/ }))
      await user.click(screen.getByRole('button', { name: 'Cancel delete' }))

      expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument()
      expect(api.deletePlanItem).not.toHaveBeenCalled()
    })
  })

  describe('edit', () => {
    it('renders the entered detail (start time, location) like a day item', async () => {
      const item = makePlanItem({ start_time: '09:30:00', location: 'Champ de Mars' })
      vi.mocked(api.fetchBacklog).mockResolvedValue([item])
      renderBacklogPage()
      await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())

      expect(screen.getByText('09:30')).toBeInTheDocument()
      expect(screen.getByText('Champ de Mars')).toBeInTheDocument()
    })

    it('opens the shared edit form on click and saves changes with day_id null', async () => {
      const user = userEvent.setup()
      const item = makePlanItem()
      vi.mocked(api.fetchBacklog).mockResolvedValue([item])
      vi.mocked(api.updatePlanItem).mockResolvedValue(
        makePlanItem({ title: 'Climb the Eiffel Tower' }),
      )

      renderBacklogPage()
      await waitFor(() => expect(screen.getByText('See the Eiffel Tower')).toBeInTheDocument())

      // Tapping the item opens the same full-detail form the day view uses. The
      // edit form's Title is prefilled, which distinguishes it from the always-
      // present (empty) add form at the foot of the list.
      await user.click(screen.getByRole('button', { name: /Edit See the Eiffel Tower/ }))
      const title = (await screen.findByDisplayValue('See the Eiffel Tower')) as HTMLInputElement

      await user.clear(title)
      await user.type(title, 'Climb the Eiffel Tower')
      await user.click(screen.getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(screen.getByText('Climb the Eiffel Tower')).toBeInTheDocument())
      // A backlog edit keeps the item in the backlog (day_id stays null).
      expect(api.updatePlanItem).toHaveBeenCalledWith(
        'trip-1',
        'item-1',
        expect.objectContaining({ title: 'Climb the Eiffel Tower', day_id: null }),
      )
    })
  })
})
