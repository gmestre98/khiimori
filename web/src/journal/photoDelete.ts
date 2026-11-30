import { deletePhoto } from '../lib/api'
import { enqueue, getAll } from '../lib/mutationQueue'
import { QUEUED_EVENT, WRITE_TIMEOUT_MS, isNetworkFailure, withTimeout } from '../lib/offlineWrite'

// deletePhotoOrQueue deletes a journal photo, or — offline, behind other
// waiting changes, or on a network failure — keeps the delete on the phone to
// sync later. Resolves 'deleted' or 'queued'; other errors are thrown.
export async function deletePhotoOrQueue(
  tripId: string,
  dayId: string,
  photoId: string,
): Promise<'deleted' | 'queued'> {
  const keepOnPhone = async () => {
    await enqueue('deletePhoto', { tripId, dayId, photoId })
    window.dispatchEvent(new CustomEvent(QUEUED_EVENT))
    return 'queued' as const
  }
  const queueBusy = await getAll().then(
    (all) => all.length > 0,
    () => false,
  )
  if (!navigator.onLine || queueBusy) return keepOnPhone()
  try {
    await withTimeout(deletePhoto(tripId, dayId, photoId), WRITE_TIMEOUT_MS)
    return 'deleted'
  } catch (err) {
    if (isNetworkFailure(err)) return keepOnPhone()
    throw err
  }
}
