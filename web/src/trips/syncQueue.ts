// What's waiting to sync for one trip: the offline queue's changes for that
// trip, each described in a line a traveller understands ("Journal · Sat 28
// Nov", "Plan · added “Djoudj”").
import { useCallback, useEffect, useState } from 'react'
import { getAll, type QueuedMutation } from '../lib/mutationQueue'
import { QUEUED_EVENT } from '../lib/offlineWrite'
import { SYNCED_EVENT } from '../lib/replayQueue'

export interface QueuedLine {
  id: string
  area: string
  text: string
  detail?: string
  file?: File
  enqueuedAt: string
}

type P = Record<string, unknown>

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function quote(v: unknown): string {
  const s = str(v).trim()
  return s ? `“${s}”` : 'an item'
}

const STATUS_WORD: Record<string, string> = {
  planned: 'planned',
  done: 'done',
  skipped: 'skipped',
  cancelled: 'cancelled',
  idea: 'an idea',
}

// describeQueued turns one queued change into a readable line. dayLabel maps a
// day id to "Sat 28 Nov" (null when unknown).
export function describeQueued(
  m: QueuedMutation,
  dayLabel: (dayId: string) => string | null,
): QueuedLine {
  const p = (m.payload ?? {}) as P
  const input = (p.input ?? {}) as P
  const patch = (p.patch ?? {}) as P
  const day = (id: unknown) => (typeof id === 'string' && id ? dayLabel(id) : null)
  const base = { id: m.id, enqueuedAt: m.enqueuedAt }
  switch (m.kind) {
    case 'createPlanItem':
      return {
        ...base,
        area: 'Plan',
        text: `Added ${quote(input.title)}`,
        detail: day(input.day_id) ?? 'Ideas',
      }
    case 'updatePlanItem':
      return { ...base, area: 'Plan', text: `Edited ${quote(input.title)}` }
    case 'reorderPlanItems':
    case 'reorderPlanItemsActual':
      return { ...base, area: 'Plan', text: 'New order', detail: day(p.dayId) ?? undefined }
    case 'movePlanItem':
    case 'promotePlanItem':
      return {
        ...base,
        area: 'Plan',
        text: 'Moved an item',
        detail: day(p.dayId) ? `to ${day(p.dayId)}` : undefined,
      }
    case 'demotePlanItem':
      return { ...base, area: 'Plan', text: 'Moved an item to Ideas' }
    case 'deletePlanItem':
      return { ...base, area: 'Plan', text: 'Deleted an item' }
    case 'setPlanItemStatus':
      return {
        ...base,
        area: 'Plan',
        text: `Marked an item ${STATUS_WORD[str(p.status)] ?? str(p.status)}`,
      }
    case 'setPlanItemSpontaneous':
      return {
        ...base,
        area: 'Plan',
        text: p.spontaneous ? 'Marked an item spontaneous' : 'Marked an item as planned',
      }
    case 'createStay':
      return { ...base, area: 'Stay', text: `Added ${quote(input.name)}` }
    case 'updateStay':
      return { ...base, area: 'Stay', text: `Edited ${quote(input.name)}` }
    case 'deleteStay':
      return { ...base, area: 'Stay', text: 'Deleted a stay' }
    case 'setTripBudgetLine':
      return { ...base, area: 'Budget', text: `${str(input.category) || 'Budget'} for the trip` }
    case 'setDayBudgetLine':
      return {
        ...base,
        area: 'Budget',
        text: `${str(input.category) || 'Budget'} for a day`,
        detail: day(p.dayId) ?? undefined,
      }
    case 'createCostEntry': {
      const amount = typeof input.amount === 'number' ? `€${input.amount}` : 'A cost'
      return {
        ...base,
        area: 'Money',
        text: `${amount} · ${str(input.category) || 'Other'}`,
        detail: str(input.note) || undefined,
      }
    }
    case 'updateCostEntry':
      return { ...base, area: 'Money', text: 'Edited a cost' }
    case 'deleteCostEntry':
      return { ...base, area: 'Money', text: 'Deleted a cost' }
    case 'upsertJournalEntry': {
      const body = str(input.body).trim()
      return {
        ...base,
        area: 'Journal',
        text: day(p.dayId) ?? 'Diary text',
        detail: body ? (body.length > 90 ? `${body.slice(0, 90)}…` : body) : 'Cleared the text',
      }
    }
    case 'uploadPhoto':
      return {
        ...base,
        area: 'Photo',
        text: day(p.dayId) ?? 'A photo',
        detail: p.file instanceof File ? p.file.name : undefined,
        file: p.file instanceof File ? p.file : undefined,
      }
    case 'createPeopleNote': {
      const note = (p.note ?? {}) as Record<string, unknown>
      const who = str(note.name).trim()
      const body = str(note.body).trim()
      return {
        ...base,
        area: 'People',
        text: who ? `Note from ${who}` : 'A note from someone you met',
        detail: body ? (body.length > 90 ? `${body.slice(0, 90)}…` : body) : 'A drawing',
      }
    }
    case 'deletePeopleNote':
      return { ...base, area: 'People', text: 'Deleted a note' }
    case 'deletePhoto':
      return {
        ...base,
        area: 'Photo',
        text: 'Deleted a photo',
        detail: day(p.dayId) ?? undefined,
      }
    case 'createPackingItem':
      return { ...base, area: 'Packing', text: `Added ${quote(input.label)}` }
    case 'updatePackingItem':
      return {
        ...base,
        area: 'Packing',
        text:
          patch.packed === true
            ? 'Packed an item'
            : patch.packed === false
              ? 'Unpacked an item'
              : patch.label
                ? `Edited ${quote(patch.label)}`
                : 'Edited an item',
      }
    case 'deletePackingItem':
      return { ...base, area: 'Packing', text: 'Deleted an item' }
    case 'createTodo':
      return { ...base, area: 'To-do', text: `Added ${quote(input.title)}` }
    case 'updateTodo':
      return {
        ...base,
        area: 'To-do',
        text:
          patch.done === true
            ? 'Ticked off a to-do'
            : patch.done === false
              ? 'Reopened a to-do'
              : patch.title
                ? `Edited ${quote(patch.title)}`
                : 'Edited a to-do',
      }
    case 'deleteTodo':
      return { ...base, area: 'To-do', text: 'Deleted a to-do' }
    default:
      return { ...base, area: 'Change', text: String(m.kind) }
  }
}

function forTrip(m: QueuedMutation, tripId: string): boolean {
  return (m.payload as P | null)?.tripId === tripId
}

// useTripQueue lists this trip's waiting changes, oldest first, and keeps the
// list fresh as changes are queued and synced.
export function useTripQueue(tripId: string) {
  const [items, setItems] = useState<QueuedMutation[]>([])
  const refresh = useCallback(() => {
    void getAll().then(
      (all) => setItems(all.filter((m) => forTrip(m, tripId))),
      () => setItems([]),
    )
  }, [tripId])
  useEffect(() => {
    refresh()
    const id = window.setInterval(refresh, 15000)
    window.addEventListener(QUEUED_EVENT, refresh)
    window.addEventListener(SYNCED_EVENT, refresh)
    return () => {
      window.clearInterval(id)
      window.removeEventListener(QUEUED_EVENT, refresh)
      window.removeEventListener(SYNCED_EVENT, refresh)
    }
  }, [refresh])
  return { items, refresh }
}

// keptAgo is "just now", "5 min ago", "2 h ago" or "3 days ago".
export function keptAgo(iso: string, now = Date.now()): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const min = Math.max(0, Math.round((now - t) / 60000))
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.round(min / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  return `${d} day${d === 1 ? '' : 's'} ago`
}
