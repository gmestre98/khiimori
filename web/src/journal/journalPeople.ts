import { useContext, useEffect } from 'react'
import { AuthContext } from '../auth/AuthContext'
import {
  DEFAULT_JOURNAL_SETTINGS,
  fetchJournalSettings,
  fetchSharingData,
  type JournalSettings,
  type TripMember,
} from '../lib/api'
import { cacheKeys } from '../lib/cacheKeys'
import { writeCache } from '../lib/resourceCache'
import { useCachedResource } from '../lib/useCachedResource'

// A trip keeps its journal Together (one shared journal, as it always was) or
// Each person (everyone writes their own days and collects their own People
// notes). This file answers "whose is this?" for the journal screens: the
// trip's journal settings, who you are, and each person's name and colour.

const SETTINGS_EVENT = 'khiimori:journal-settings'

// saveSettings keeps new settings on the phone under key and tells every open
// screen showing them to refresh.
export async function saveSettings(key: string, tripId: string, settings: unknown) {
  await writeCache(key, settings).catch(() => {})
  window.dispatchEvent(new CustomEvent(SETTINGS_EVENT, { detail: tripId }))
}

// saveJournalSettings keeps new journal settings and refreshes the screens.
export function saveJournalSettings(tripId: string, settings: JournalSettings) {
  return saveSettings(cacheKeys.journalSettings(tripId), tripId, settings)
}

// useSettingsRefresh re-reads cached settings when saveSettings says so.
export function useSettingsRefresh(tripId: string, refresh: () => void) {
  useEffect(() => {
    const onChange = (e: Event) => {
      if ((e as CustomEvent<string>).detail === tripId) refresh()
    }
    window.addEventListener(SETTINGS_EVENT, onChange)
    return () => window.removeEventListener(SETTINGS_EVENT, onChange)
  }, [tripId, refresh])
}

export function useJournalSettings(tripId: string) {
  const res = useCachedResource(cacheKeys.journalSettings(tripId), (signal) =>
    fetchJournalSettings(tripId, signal),
  )
  useSettingsRefresh(tripId, res.refresh)
  return { settings: res.data ?? DEFAULT_JOURNAL_SETTINGS, loaded: res.data !== null }
}

// Each person's colour, in the order they joined the trip. Dark enough for
// white initials (4.5:1) and told apart by lightness as well as hue.
const COLORS = ['#2a3a8f', '#b4542e', '#1e6b4a', '#7b3a8c', '#7a5a12', '#1f5f7a']

export interface JournalPerson {
  id: string // user id; '' is the shared (Together) journal
  name: string // "You", a first name, or "Together"
  initial: string
  color: string
  isMe: boolean
  // Keeps a journal of their own (can write): owners and editors.
  writes: boolean
  private: boolean
}

function firstName(m: TripMember): string {
  const name = (m.name ?? '').trim()
  if (name) return name.split(/\s+/)[0]
  const email = (m.email ?? '').trim()
  if (email) return email.split('@')[0]
  return 'Someone'
}

// useTripPeople gives the trip's people for telling apart whose something is:
// you first, then the others in the order they joined, each with a colour.
// sharedName names the '' owner ("Together" in the journal, "Shared" in Prep).
export function useTripPeople(tripId: string, privateUsers: string[], sharedName: string) {
  // Read directly (not useAuth) so screens rendered without sign-in in tests
  // simply have no "you".
  const user = useContext(AuthContext)?.user ?? null
  const sharing = useCachedResource(`GET /trips/${tripId}/sharing`, (signal) =>
    fetchSharingData(tripId, signal),
  )
  const me = user?.id ?? ''
  const members = sharing.data?.members ?? []
  const people: JournalPerson[] = members.map((m, i) => ({
    id: m.user_id,
    name: m.user_id === me ? 'You' : firstName(m),
    initial: (m.user_id === me ? (user?.name ?? 'You') : firstName(m))[0]?.toUpperCase() ?? '?',
    color: COLORS[i % COLORS.length],
    isMe: m.user_id === me,
    writes: m.role !== 'viewer',
    private: privateUsers.includes(m.user_id),
  }))
  people.sort((a, b) => Number(b.isMe) - Number(a.isMe))
  const byId = new Map(people.map((p) => [p.id, p]))
  const shared: JournalPerson = {
    id: '',
    name: sharedName,
    initial: '∞',
    color: '#46525c',
    isMe: false,
    writes: true,
    private: false,
  }
  function person(id: string): JournalPerson {
    if (id === '') return shared
    return (
      byId.get(id) ?? {
        id,
        name: 'Someone',
        initial: '?',
        color: '#46525c',
        isMe: id === me,
        writes: false,
        private: false,
      }
    )
  }
  const myRole = members.find((m) => m.user_id === me)?.role
  return {
    me,
    people,
    person,
    isOwner: myRole === 'owner',
    canWrite: myRole === 'owner' || myRole === 'editor',
  }
}

// useJournalPeople gives the trip's journal settings and its people. split is
// true when the journal has more than one voice to tell apart — the trip keeps
// a journal each, or did at some point.
export function useJournalPeople(tripId: string) {
  const { settings, loaded } = useJournalSettings(tripId)
  const tp = useTripPeople(tripId, settings.private_users, 'Together')
  const each = settings.mode === 'each'
  return {
    ...tp,
    settings,
    loaded,
    each,
    // Whose entry you edit: your own with a journal each, else the shared one.
    myOwner: each ? tp.me : '',
    split: each || settings.has_own_entries,
  }
}

export type JournalPeople = ReturnType<typeof useJournalPeople>
