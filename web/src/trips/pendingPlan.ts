import type { Day, PlanItem, PlanItemInput } from '../lib/api'
import { getAll, type QueuedMutation } from '../lib/mutationQueue'

// Plan-item changes made offline wait in the queue until they sync. Meanwhile a
// day loaded from the server — or, offline, the service worker's older copy —
// doesn't have them, and would put the item back as it was (e.g. "done" shown
// unticked while "Waiting to sync" still lists it). withPendingPlanChanges lays
// the waiting changes over a loaded day, in the order they were made, so the
// screen always shows what the phone has done.

type Payload = {
  tripId?: string
  itemId?: string
  dayId?: string
  status?: string
  spontaneous?: boolean
  input?: PlanItemInput
}

// fromInput copies an update's fields onto the item (null → cleared). id and
// day_id are left alone: moves are their own change.
function fromInput(item: PlanItem, input: PlanItemInput): PlanItem {
  const next: Record<string, unknown> = { ...item }
  for (const [k, v] of Object.entries(input)) {
    if (k === 'id' || k === 'day_id') continue
    next[k] = v === null ? undefined : v
  }
  return next as unknown as PlanItem
}

export function applyPendingPlanChanges(day: Day, tripId: string, queued: QueuedMutation[]): Day {
  let items = day.plan_items
  let changed = false
  const edit = (itemId: string | undefined, f: (item: PlanItem) => PlanItem | null) => {
    if (!itemId || !items.some((i) => i.id === itemId)) return
    changed = true
    items = items.flatMap((i) => {
      if (i.id !== itemId) return [i]
      const next = f(i)
      return next ? [next] : []
    })
  }
  for (const m of queued) {
    const p = (m.payload ?? {}) as Payload
    if (p.tripId !== tripId) continue
    switch (m.kind) {
      case 'setPlanItemStatus':
        edit(p.itemId, (i) => (p.status ? { ...i, status: p.status } : i))
        break
      case 'setPlanItemSpontaneous':
        edit(p.itemId, (i) => ({ ...i, spontaneous: !!p.spontaneous }))
        break
      case 'updatePlanItem':
        edit(p.itemId, (i) => (p.input ? fromInput(i, p.input) : i))
        break
      case 'deletePlanItem':
      case 'demotePlanItem':
        edit(p.itemId, () => null)
        break
      case 'movePlanItem':
        if (p.dayId && p.dayId !== day.id) edit(p.itemId, () => null)
        break
    }
  }
  return changed ? { ...day, plan_items: items } : day
}

// withPendingPlanChanges reads the queue and applies it (see above). If the
// queue can't be read the day is returned as loaded.
export async function withPendingPlanChanges(day: Day, tripId: string): Promise<Day> {
  try {
    return applyPendingPlanChanges(day, tripId, await getAll())
  } catch {
    return day
  }
}
