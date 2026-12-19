import { DEFAULT_PREP_SETTINGS, fetchPrepSettings, type PrepSettings } from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { useCachedResource } from '../lib/useCachedResource'
import { saveSettings, useSettingsRefresh, useTripPeople } from '../journal/journalPeople'

// Prep kept Together (one set of to-dos and one packing list) or Each person
// (everyone's own to-dos and bag, plus Shared for what's for everyone).

export function savePrepSettings(tripId: string, settings: PrepSettings) {
  return saveSettings(cacheKeys.prepSettings(tripId), tripId, settings)
}

export function usePrepSettings(tripId: string) {
  const res = useCachedResource(cacheKeys.prepSettings(tripId), (signal) =>
    fetchPrepSettings(tripId, signal),
  )
  useSettingsRefresh(tripId, res.refresh)
  return { settings: res.data ?? DEFAULT_PREP_SETTINGS, loaded: res.data !== null }
}

// usePrepPeople gives the trip's prep settings and its people; '' is Shared.
export function usePrepPeople(tripId: string) {
  const { settings, loaded } = usePrepSettings(tripId)
  const tp = useTripPeople(tripId, settings.private_users, 'Shared')
  const each = settings.mode === 'each'
  // Lists to pick from: yours, the others' you can see, and Shared.
  const lists = [...tp.people.filter((p) => p.writes && (p.isMe || !p.private)), tp.person('')]
  return { ...tp, settings, loaded, each, lists }
}

export type PrepPeople = ReturnType<typeof usePrepPeople>
