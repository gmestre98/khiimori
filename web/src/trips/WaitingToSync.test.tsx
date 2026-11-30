import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { IDBFactory } from 'fake-indexeddb'
import { _resetForTesting, clearQueue, enqueue, getAll } from '../lib/mutationQueue'
import type { QueuedMutation } from '../lib/mutationQueue'
import { WaitingToSync } from './WaitingToSync'
import { describeQueued, keptAgo, useTripQueue } from './syncQueue'

vi.stubGlobal('indexedDB', new IDBFactory())

const dayLabel = (id: string) => (id === 'day-28' ? 'Sat 28 Nov' : null)

function q(kind: string, payload: unknown): QueuedMutation {
  return { id: kind, seq: 1, kind, payload, enqueuedAt: new Date().toISOString() } as QueuedMutation
}

describe('describeQueued', () => {
  it('describes each change in plain words', () => {
    expect(
      describeQueued(
        q('upsertJournalEntry', {
          tripId: 't',
          dayId: 'day-28',
          input: { body: 'Sunset at Ngor.' },
        }),
        dayLabel,
      ),
    ).toMatchObject({ area: 'Journal', text: 'Sat 28 Nov', detail: 'Sunset at Ngor.' })
    expect(
      describeQueued(
        q('createPlanItem', { tripId: 't', input: { title: 'Djoudj', day_id: 'day-28' } }),
        dayLabel,
      ),
    ).toMatchObject({ area: 'Plan', text: 'Added “Djoudj”', detail: 'Sat 28 Nov' })
    expect(
      describeQueued(
        q('setPlanItemStatus', { tripId: 't', itemId: 'i', status: 'done' }),
        dayLabel,
      ),
    ).toMatchObject({ area: 'Plan', text: 'Marked an item done' })
    expect(
      describeQueued(
        q('updateTodo', { tripId: 't', todoId: 'x', patch: { done: true } }),
        dayLabel,
      ),
    ).toMatchObject({
      area: 'To-do',
      text: 'Ticked off a to-do',
    })
    expect(
      describeQueued(
        q('updatePackingItem', { tripId: 't', itemId: 'x', patch: { packed: true } }),
        dayLabel,
      ),
    ).toMatchObject({
      area: 'Packing',
      text: 'Packed an item',
    })
    const file = new File(['x'], 'ngor.jpg', { type: 'image/jpeg' })
    expect(
      describeQueued(q('uploadPhoto', { tripId: 't', dayId: 'day-28', file }), dayLabel),
    ).toMatchObject({
      area: 'Photo',
      text: 'Sat 28 Nov',
      file,
    })
    expect(
      describeQueued(
        q('createCostEntry', {
          tripId: 't',
          input: { amount: 12, category: 'Food', note: 'Thieb' },
        }),
        dayLabel,
      ),
    ).toMatchObject({ area: 'Money', text: '€12 · Food', detail: 'Thieb' })
  })

  it('says how long a change has been kept', () => {
    const now = Date.parse('2026-11-30T10:00:00Z')
    expect(keptAgo('2026-11-30T09:59:50Z', now)).toBe('just now')
    expect(keptAgo('2026-11-30T09:45:00Z', now)).toBe('15 min ago')
    expect(keptAgo('2026-11-30T07:00:00Z', now)).toBe('3 h ago')
    expect(keptAgo('2026-11-28T10:00:00Z', now)).toBe('2 days ago')
  })
})

function Host({ tripId }: { tripId: string }) {
  const { items, refresh } = useTripQueue(tripId)
  return (
    <WaitingToSync open onClose={() => {}} items={items} onChanged={refresh} dayLabel={dayLabel} />
  )
}

describe('WaitingToSync', () => {
  beforeEach(async () => {
    await clearQueue()
  })
  afterEach(async () => {
    cleanup()
    await clearQueue()
    await _resetForTesting()
  })

  it('lists only this trip’s waiting changes and can discard one', async () => {
    const user = userEvent.setup()
    await enqueue('upsertJournalEntry', {
      tripId: 'trip-1',
      dayId: 'day-28',
      input: { body: 'Gare routière.' },
    })
    await enqueue('createTodo', { tripId: 'trip-1', input: { title: 'Visa Mauritânia' } })
    await enqueue('createTodo', { tripId: 'other-trip', input: { title: 'Not mine' } })
    render(<Host tripId="trip-1" />)

    const list = await screen.findByRole('list', { name: 'Changes waiting to sync' })
    expect(
      screen.getByText(
        '2 changes are kept on this phone. They upload on their own once there’s a connection.',
      ),
    ).toBeVisible()
    expect(within(list).getByText('Gare routière.')).toBeVisible()
    expect(within(list).getByText('Added “Visa Mauritânia”')).toBeVisible()
    expect(within(list).queryByText(/Not mine/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Discard: To-do Added “Visa Mauritânia”' }))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    await waitFor(() =>
      expect(within(list).queryByText('Added “Visa Mauritânia”')).not.toBeInTheDocument(),
    )
    const left = await getAll()
    expect(left.map((m) => (m.payload as { tripId: string }).tripId).sort()).toEqual([
      'other-trip',
      'trip-1',
    ])
  })

  it('says when nothing is waiting', async () => {
    render(<Host tripId="trip-1" />)
    expect(
      await screen.findByText('Everything is synced. Nothing is waiting on this phone.'),
    ).toBeVisible()
  })
})
