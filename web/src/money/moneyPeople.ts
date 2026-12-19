import { useEffect } from 'react'
import {
  DEFAULT_PREP_SETTINGS,
  fetchMoneySettings,
  fetchTripMoney,
  type MoneySettings,
} from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { useCachedResource } from '../lib/useCachedResource'
import { saveSettings, useSettingsRefresh, useTripPeople } from '../journal/journalPeople'

// Money kept Together (one budget, one pot) or Each person (everyone's own
// budget; the app tracks who paid what and who owes whom).

export function saveMoneySettings(tripId: string, settings: MoneySettings) {
  return saveSettings(cacheKeys.moneySettings(tripId), tripId, settings)
}

export function useMoneySettings(tripId: string) {
  const res = useCachedResource(cacheKeys.moneySettings(tripId), (signal) =>
    fetchMoneySettings(tripId, signal),
  )
  useSettingsRefresh(tripId, res.refresh)
  return { settings: res.data ?? DEFAULT_PREP_SETTINGS, loaded: res.data !== null }
}

// useMoneyPeople gives the trip's money settings and its people: those a
// shared cost is split between are the ones who edit the trip.
export function useMoneyPeople(tripId: string) {
  const { settings, loaded } = useMoneySettings(tripId)
  const tp = useTripPeople(tripId, settings.private_users, 'Split equally')
  const each = settings.mode === 'each'
  const writers = tp.people.filter((p) => p.writes)
  // People whose money you can see: you, and the others unless private.
  const visible = writers.filter((p) => p.isMe || !p.private)
  return { ...tp, settings, loaded, each, writers, visible }
}

export type MoneyPeople = ReturnType<typeof useMoneyPeople>

const MONEY_EVENT = 'khiimori:money-changed'

// moneyChanged tells the money split to reload (after an expense, who paid,
// or paying back changed).
export function moneyChanged(tripId: string) {
  window.dispatchEvent(new CustomEvent(MONEY_EVENT, { detail: tripId }))
}

// useTripMoney loads the money split (kept on the phone for offline) when on.
export function useTripMoney(tripId: string, on: boolean) {
  const res = useCachedResource(on ? cacheKeys.money(tripId) : null, (signal) =>
    fetchTripMoney(tripId, signal),
  )
  const { refresh } = res
  useEffect(() => {
    const onChange = (e: Event) => {
      if ((e as CustomEvent<string>).detail === tripId) refresh()
    }
    window.addEventListener(MONEY_EVENT, onChange)
    return () => window.removeEventListener(MONEY_EVENT, onChange)
  }, [tripId, refresh])
  return res.data
}
