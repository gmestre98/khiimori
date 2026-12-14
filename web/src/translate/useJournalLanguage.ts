import { useState } from 'react'

// The journal's reading language: null shows the text as written. Kept on the
// phone, with the languages used recently first in the list.

export const LANG_KEY = 'khiimori:journal-lang'
const RECENT_KEY = 'khiimori:journal-langs-recent'

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

export function useJournalLanguage() {
  const [lang, setLangState] = useState<string | null>(() => load<string | null>(LANG_KEY, null))
  const [recent, setRecent] = useState<string[]>(() => load<string[]>(RECENT_KEY, []))
  function setLang(next: string | null) {
    setLangState(next)
    try {
      localStorage.setItem(LANG_KEY, JSON.stringify(next))
    } catch {
      // not kept beyond this visit
    }
    if (next) {
      const list = [next, ...recent.filter((c) => c !== next)].slice(0, 4)
      setRecent(list)
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(list))
      } catch {
        // not kept beyond this visit
      }
    }
  }
  return { lang, setLang, recent }
}

// Notes from People have their own translation language, separate from the
// journal's: picking one for a note never changes how the journal reads.
const NOTE_LANG_KEY = 'khiimori:note-lang'
const NOTE_RECENT_KEY = 'khiimori:note-langs-recent'

export function useNoteLanguage(fallback: string) {
  const [lang, setLangState] = useState<string>(
    () => load<string | null>(NOTE_LANG_KEY, null) ?? fallback,
  )
  const [recent, setRecent] = useState<string[]>(() => load<string[]>(NOTE_RECENT_KEY, []))
  function setLang(next: string) {
    setLangState(next)
    const list = [next, ...recent.filter((c) => c !== next)].slice(0, 4)
    setRecent(list)
    try {
      localStorage.setItem(NOTE_LANG_KEY, JSON.stringify(next))
      localStorage.setItem(NOTE_RECENT_KEY, JSON.stringify(list))
    } catch {
      // not kept beyond this visit
    }
  }
  return { lang, setLang, recent }
}
