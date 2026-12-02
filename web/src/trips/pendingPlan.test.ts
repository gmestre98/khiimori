import { describe, expect, it } from 'vitest'
import type { Day, PlanItem } from '../lib/api'
import type { QueuedMutation } from '../lib/mutationQueue'
import { applyPendingPlanChanges } from './pendingPlan'

const item = (id: string, extra: Partial<PlanItem> = {}): PlanItem =>
  ({
    id,
    trip_id: 't1',
    day_id: 'd1',
    title: id,
    sort_order: 0,
    status: 'planned',
    ...extra,
  }) as PlanItem

const day = (items: PlanItem[]): Day =>
  ({ id: 'd1', trip_id: 't1', date: '2026-12-02', plan_items: items, stays: [] }) as unknown as Day

let seq = 0
const q = (kind: QueuedMutation['kind'], payload: object): QueuedMutation =>
  ({ id: `m${++seq}`, kind, payload, seq, createdAt: 0 }) as unknown as QueuedMutation

describe('applyPendingPlanChanges', () => {
  it('shows an item marked done offline as done', () => {
    const out = applyPendingPlanChanges(day([item('a'), item('b')]), 't1', [
      q('setPlanItemStatus', { tripId: 't1', itemId: 'a', status: 'done' }),
    ])
    expect(out.plan_items.map((i) => i.status)).toEqual(['done', 'planned'])
  })

  it('applies changes in the order they were made', () => {
    const out = applyPendingPlanChanges(day([item('a')]), 't1', [
      q('setPlanItemStatus', { tripId: 't1', itemId: 'a', status: 'done' }),
      q('setPlanItemStatus', { tripId: 't1', itemId: 'a', status: 'planned' }),
    ])
    expect(out.plan_items[0].status).toBe('planned')
  })

  it('applies edits, deletes and moves away', () => {
    const out = applyPendingPlanChanges(day([item('a'), item('b'), item('c')]), 't1', [
      q('updatePlanItem', { tripId: 't1', itemId: 'a', input: { title: 'Lac Rose', cost: null } }),
      q('deletePlanItem', { tripId: 't1', itemId: 'b' }),
      q('movePlanItem', { tripId: 't1', itemId: 'c', dayId: 'd2' }),
    ])
    expect(out.plan_items).toHaveLength(1)
    expect(out.plan_items[0].title).toBe('Lac Rose')
    expect(out.plan_items[0].cost).toBeUndefined()
  })

  it('ignores other trips and returns the same day when nothing applies', () => {
    const d = day([item('a')])
    expect(
      applyPendingPlanChanges(d, 't1', [
        q('setPlanItemStatus', { tripId: 't2', itemId: 'a', status: 'done' }),
        q('setPlanItemStatus', { tripId: 't1', itemId: 'zzz', status: 'done' }),
      ]),
    ).toBe(d)
  })
})
