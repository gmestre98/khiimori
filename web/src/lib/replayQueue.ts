// Replay engine for the offline mutation queue (M04.6 S2).
//
// When connectivity returns, replayQueue() reads every pending mutation from
// the IndexedDB queue (S1) and dispatches each one to the matching API
// function in seq order. Successfully applied mutations are removed from the
// queue. Permanent failures (4xx) are also removed (the server rejected them);
// transient failures (network, 5xx) leave the mutation in the queue so the
// next reconnect retries.
//
// startReplayOnReconnect() wires connectivity detection: it listens for the
// browser's 'online' event and triggers replay. Call it once at app start.
// stopReplayOnReconnect() tears down the listener (useful in tests).
//
// Design note: the module imports API functions directly so it stays free of
// any React dependency. The Journal (Milestone 06) will extend MutationKind
// and add its own handler entries here without changing the replay loop.

import * as api from './api'
import { rememberPhoto } from './photoCache'
import { mergeBodies, queuedJournal } from '../journal/journalQueue'
import { cacheKeys } from './cacheKeys'
import { writeCache } from './resourceCache'
import { getAll, remove, type QueuedMutation } from './mutationQueue'
import { resolveConflicts } from './conflictResolution'
import { UPLOAD_TIMEOUT_MS, withTimeout, WRITE_TIMEOUT_MS } from './offlineWrite'

// ReplayResult summarises what happened to a single queued mutation during replay.
export type ReplayOutcome = 'success' | 'permanent_failure' | 'transient_failure'

export interface ReplayResult {
  id: string
  seq: number
  kind: QueuedMutation['kind']
  outcome: ReplayOutcome
  error?: unknown
}

// ReplayError is thrown by replayQueue when one or more mutations produced a
// transient failure so the caller can decide whether to show a toast, etc.
export class ReplayError extends Error {
  results: ReplayResult[]
  constructor(results: ReplayResult[]) {
    super(
      `${results.filter((r) => r.outcome === 'transient_failure').length} mutation(s) failed to replay`,
    )
    this.name = 'ReplayError'
    this.results = results
  }
}

// Payload shapes — each matches what the corresponding `enqueue` call provides.
interface CreatePlanItemPayload {
  tripId: string
  input: api.PlanItemInput
}

interface UpdatePlanItemPayload {
  tripId: string
  itemId: string
  input: api.PlanItemInput
}

interface ReorderPlanItemsPayload {
  tripId: string
  dayId: string
  itemIds: string[]
}

interface MovePlanItemPayload {
  tripId: string
  itemId: string
  dayId: string
  startTime?: string
}

interface PromotePlanItemPayload {
  tripId: string
  itemId: string
  dayId: string
  startTime?: string
}

interface DemotePlanItemPayload {
  tripId: string
  itemId: string
}

interface DeletePlanItemPayload {
  tripId: string
  itemId: string
}

interface SetPlanItemStatusPayload {
  tripId: string
  itemId: string
  status: string
}

// Stay payload shapes (M12.1 S4).
interface CreateStayPayload {
  tripId: string
  input: api.StayInput
}

interface UpdateStayPayload {
  tripId: string
  stayId: string
  input: api.StayInput
}

interface DeleteStayPayload {
  tripId: string
  stayId: string
}

// Budget payload shapes (M05.3 S3).
interface SetTripBudgetLinePayload {
  tripId: string
  input: api.SetBudgetLineInput
}

interface SetDayBudgetLinePayload {
  tripId: string
  dayId: string
  input: api.SetBudgetLineInput
}

interface CreateCostEntryPayload {
  tripId: string
  input: api.CreateCostEntryInput
}

interface UpdateCostEntryPayload {
  tripId: string
  entryId: string
  input: api.UpdateCostEntryInput
}

interface DeleteCostEntryPayload {
  tripId: string
  entryId: string
}

// Journal payload shapes (M06.4 S4).
interface UpsertJournalEntryPayload {
  tripId: string
  dayId: string
  input: api.JournalEntryInput
  // merge: written without the day's saved text on the phone, so keep what the
  // server has and add this after it.
  merge?: boolean
}

// Packing and to-do payload shapes. Updates are partial patches, so they are
// never collapsed (each one replays in order).
interface CreatePackingItemPayload {
  tripId: string
  input: api.PackingItemInput
}
interface UpdatePackingItemPayload {
  tripId: string
  itemId: string
  patch: api.PackingItemPatch
}
interface DeletePackingItemPayload {
  tripId: string
  itemId: string
}
interface CreateTodoPayload {
  tripId: string
  input: api.TodoInput
}
interface UpdateTodoPayload {
  tripId: string
  todoId: string
  patch: api.TodoPatch
}
interface DeleteTodoPayload {
  tripId: string
  todoId: string
}

interface UploadPhotoPayload {
  tripId: string
  dayId: string
  file: File
  caption?: string
}

// isPermanentFailure returns true for HTTP status codes that indicate the server
// definitively rejected the mutation (not a transient issue). 401 is treated as
// permanent so an expired session doesn't block the queue forever; re-auth and
// a fresh action will re-enqueue the write.
function isPermanentFailure(err: unknown): boolean {
  if (err instanceof api.UnauthorizedError) return true
  // 409 on a client-id create: that id belongs elsewhere; retrying won't help.
  if (err instanceof Error && err.message === 'API returned HTTP 409') return true
  if (err instanceof api.PlanItemValidationError) return true
  // A stay that fails validation (400) or overlaps another stay (409) on replay
  // will never succeed on retry — drop it rather than retrying forever (M12.1 S4).
  if (err instanceof api.StayValidationError) return true
  if (err instanceof api.StayOverlapError) return true
  if (err instanceof api.PackingValidationError) return true
  if (err instanceof Error && /^API returned HTTP (4\d\d)$/.test(err.message)) return true
  return false
}

// dispatch calls the right API function for a single queued mutation and returns
// the promise. Throws on failure so the caller can classify the error.
async function dispatch(m: QueuedMutation): Promise<void> {
  const p = m.payload as Record<string, unknown>
  switch (m.kind) {
    case 'createPlanItem': {
      const { tripId, input } = p as unknown as CreatePlanItemPayload
      await api.createPlanItem(tripId, input)
      return
    }
    case 'updatePlanItem': {
      const { tripId, itemId, input } = p as unknown as UpdatePlanItemPayload
      await api.updatePlanItem(tripId, itemId, input)
      return
    }
    case 'reorderPlanItems': {
      const { tripId, dayId, itemIds } = p as unknown as ReorderPlanItemsPayload
      await api.reorderPlanItems(tripId, dayId, itemIds)
      return
    }
    case 'reorderPlanItemsActual': {
      const { tripId, dayId, itemIds } = p as unknown as ReorderPlanItemsPayload
      await api.reorderPlanItemsActual(tripId, dayId, itemIds)
      return
    }
    case 'movePlanItem': {
      const { tripId, itemId, dayId, startTime } = p as unknown as MovePlanItemPayload
      await api.movePlanItem(tripId, itemId, dayId, startTime)
      return
    }
    case 'promotePlanItem': {
      const { tripId, itemId, dayId, startTime } = p as unknown as PromotePlanItemPayload
      await api.promotePlanItem(tripId, itemId, dayId, startTime)
      return
    }
    case 'demotePlanItem': {
      const { tripId, itemId } = p as unknown as DemotePlanItemPayload
      await api.demotePlanItem(tripId, itemId)
      return
    }
    case 'deletePlanItem': {
      const { tripId, itemId } = p as unknown as DeletePlanItemPayload
      await api.deletePlanItem(tripId, itemId)
      return
    }
    case 'setPlanItemStatus': {
      const { tripId, itemId, status } = p as unknown as SetPlanItemStatusPayload
      await api.setPlanItemStatus(tripId, itemId, status)
      return
    }
    case 'setPlanItemSpontaneous': {
      const { tripId, itemId, spontaneous } = p as unknown as {
        tripId: string
        itemId: string
        spontaneous: boolean
      }
      await api.setPlanItemSpontaneous(tripId, itemId, spontaneous)
      return
    }
    case 'createStay': {
      const { tripId, input } = p as unknown as CreateStayPayload
      await api.createStay(tripId, input)
      return
    }
    case 'updateStay': {
      const { tripId, stayId, input } = p as unknown as UpdateStayPayload
      await api.updateStay(tripId, stayId, input)
      return
    }
    case 'deleteStay': {
      const { tripId, stayId } = p as unknown as DeleteStayPayload
      await api.deleteStay(tripId, stayId)
      return
    }
    case 'setTripBudgetLine': {
      const { tripId, input } = p as unknown as SetTripBudgetLinePayload
      await api.setTripBudgetLine(tripId, input)
      return
    }
    case 'setDayBudgetLine': {
      const { tripId, dayId, input } = p as unknown as SetDayBudgetLinePayload
      await api.setDayBudgetLine(tripId, dayId, input)
      return
    }
    case 'createCostEntry': {
      const { tripId, input } = p as unknown as CreateCostEntryPayload
      await api.createCostEntry(tripId, input)
      return
    }
    case 'updateCostEntry': {
      const { tripId, entryId, input } = p as unknown as UpdateCostEntryPayload
      await api.updateCostEntry(tripId, entryId, input)
      return
    }
    case 'deleteCostEntry': {
      const { tripId, entryId } = p as unknown as DeleteCostEntryPayload
      await api.deleteCostEntry(tripId, entryId)
      return
    }
    case 'upsertJournalEntry': {
      const { tripId, dayId, input, merge } = p as unknown as UpsertJournalEntryPayload
      let body = input.body
      if (merge) {
        try {
          const server = await api.fetchJournalEntry(tripId, dayId)
          body = mergeBodies(server.body ?? '', body ?? '')
        } catch (err) {
          if (!(err instanceof api.JournalEntryNotFoundError)) throw err
        }
      }
      const saved = await api.upsertJournalEntry(tripId, dayId, { ...input, body })
      // The day may not be open: its copy on the phone must follow too.
      if (saved) await writeCache(cacheKeys.journal(tripId, dayId), saved)
      return
    }
    case 'uploadPhoto': {
      const { tripId, dayId, file, caption } = p as unknown as UploadPhotoPayload
      const photo = await api.uploadPhoto(tripId, dayId, file, caption)
      void rememberPhoto(photo.storage_url, file)
      return
    }
    case 'deletePhoto': {
      const { tripId, dayId, photoId } = p as unknown as {
        tripId: string
        dayId: string
        photoId: string
      }
      await api.deletePhoto(tripId, dayId, photoId)
      return
    }
    case 'createPeopleNote': {
      const { tripId, dayId, note } = p as unknown as {
        tripId: string
        dayId: string
        note: api.NewPeopleNote
      }
      const saved = await api.createPeopleNote(tripId, dayId, note)
      if (note.drawing && saved.drawing_url) void rememberPhoto(saved.drawing_url, note.drawing)
      return
    }
    case 'deletePeopleNote': {
      const { tripId, noteId } = p as unknown as { tripId: string; noteId: string }
      await api.deletePeopleNote(tripId, noteId)
      return
    }
    case 'createPackingItem': {
      const { tripId, input } = p as unknown as CreatePackingItemPayload
      await api.createPackingItem(tripId, input)
      return
    }
    case 'updatePackingItem': {
      const { tripId, itemId, patch } = p as unknown as UpdatePackingItemPayload
      await api.updatePackingItem(tripId, itemId, patch)
      return
    }
    case 'deletePackingItem': {
      const { tripId, itemId } = p as unknown as DeletePackingItemPayload
      await api.deletePackingItem(tripId, itemId)
      return
    }
    case 'createTodo': {
      const { tripId, input } = p as unknown as CreateTodoPayload
      await api.createTodo(tripId, input)
      return
    }
    case 'updateTodo': {
      const { tripId, todoId, patch } = p as unknown as UpdateTodoPayload
      await api.updateTodo(tripId, todoId, patch)
      return
    }
    case 'deleteTodo': {
      const { tripId, todoId } = p as unknown as DeleteTodoPayload
      await api.deleteTodo(tripId, todoId)
      return
    }
    default: {
      // Unknown kind — treat as permanent so it doesn't clog the queue.
      throw new api.PlanItemValidationError(
        `unknown mutation kind: ${String((m as QueuedMutation).kind)}`,
      )
    }
  }
}

// replayQueue reads all pending mutations in seq order, applies each one, and
// removes it on success or permanent failure. Returns the full list of results.
// Throws ReplayError if any mutation experienced a transient failure.
// SYNCED_EVENT is dispatched on window after a replay applied at least one
// change, so screens holding a local copy can refetch the server's version.
export const SYNCED_EVENT = 'khiimori:synced'

let _inFlight: Promise<ReplayResult[]> | null = null

// replayQueue runs one replay at a time: a call while one is running joins it,
// so the same queued write is never sent twice concurrently.
export function replayQueue(): Promise<ReplayResult[]> {
  if (_inFlight) return _inFlight
  _inFlight = replayOnce().finally(() => {
    _inFlight = null
  })
  return _inFlight
}

async function replayOnce(): Promise<ReplayResult[]> {
  const pending = await getAll()
  if (pending.length === 0) return []

  const { toDispatch, superseded } = resolveConflicts(pending)

  // Drop superseded mutations immediately so they are never retried.
  // IDB errors here are unrecoverable (corrupted store); let them propagate
  // rather than silently proceeding with a partially-cleaned queue.
  for (const m of superseded) {
    await remove(m.id)
  }

  const results: ReplayResult[] = []

  for (let m of toDispatch) {
    // Diary text may have been rewritten since this replay started (photos take
    // a while): send what is waiting now, never the older text.
    if (m.kind === 'upsertJournalEntry') {
      const { tripId, dayId } = m.payload as UpsertJournalEntryPayload
      const now = await queuedJournal(tripId, dayId)
      if (!now) continue
      m = now
    }
    let outcome: ReplayOutcome
    let error: unknown
    try {
      // A hanging request (bad wifi) must not block this and every later
      // replay; a timeout is a transient failure, retried next time.
      // A photo is megabytes, not a few hundred bytes: give it time on a slow
      // link instead of timing out and retrying the same upload forever.
      await withTimeout(
        dispatch(m),
        m.kind === 'uploadPhoto' || m.kind === 'createPeopleNote'
          ? UPLOAD_TIMEOUT_MS
          : WRITE_TIMEOUT_MS,
      )
      outcome = 'success'
    } catch (err) {
      error = err
      outcome = isPermanentFailure(err) ? 'permanent_failure' : 'transient_failure'
    }

    if (outcome !== 'transient_failure') {
      await remove(m.id)
    }

    results.push({ id: m.id, seq: m.seq, kind: m.kind, outcome, error })
  }

  if (results.some((r) => r.outcome === 'success') && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SYNCED_EVENT))
  }

  const hasTransient = results.some((r) => r.outcome === 'transient_failure')
  if (hasTransient) {
    throw new ReplayError(results)
  }

  return results
}

// --- Connectivity detection --------------------------------------------------

let _replayHandler: (() => void) | null = null

// startReplayOnReconnect registers a window 'online' listener that triggers
// replayQueue() whenever the browser regains connectivity. Call once at app
// start. If replay throws (transient failures), errors are logged but not
// re-thrown — the next reconnect will retry the remaining queue items.
export function startReplayOnReconnect(
  onReplay?: (results: ReplayResult[]) => void,
  onError?: (err: ReplayError) => void,
): void {
  if (_replayHandler) return // already registered
  _replayHandler = () => {
    replayQueue()
      .then((results) => {
        if (results.length > 0) onReplay?.(results)
      })
      .catch((err: unknown) => {
        if (err instanceof ReplayError) onError?.(err)
      })
  }
  window.addEventListener('online', _replayHandler)
}

// stopReplayOnReconnect removes the 'online' listener. Useful in tests and on
// app teardown.
export function stopReplayOnReconnect(): void {
  if (_replayHandler) {
    window.removeEventListener('online', _replayHandler)
    _replayHandler = null
  }
}
