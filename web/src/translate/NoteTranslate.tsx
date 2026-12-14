import { useEffect, useRef, useState } from 'react'
import { deviceLanguage, englishName, LANGUAGES, languageName } from './languages'
import { useTranslations } from './translate'
import { LANG_KEY, NOTE_RECENT_MAX, useNoteLanguage } from './useJournalLanguage'
import './translate.css'

// Languages to suggest before any has been picked for notes: the journal's
// reading language, the phone's, then English.
function suggestions(): string[] {
  let journal: string | null = null
  try {
    journal = JSON.parse(localStorage.getItem(LANG_KEY) ?? 'null') as string | null
  } catch {
    // no journal language
  }
  return [journal, deviceLanguage(), 'en'].filter((c): c is string => !!c)
}

const GLOBE = (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="translate-globe">
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" />
    <path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18" />
  </svg>
)
const CHEVRON = (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="translate-chevron">
    <path d="M6 9l6 6 6-6" />
  </svg>
)
const CHECK = (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="translate-check">
    <path d="M5 12l5 5L20 7" />
  </svg>
)

// NoteText shows a People note as it was written, with one "Translate ▾"
// button. Its menu offers the last two languages used, Original, and a search
// for any other language; once translated the button names the language.
export function NoteText({ body }: { body: string }) {
  const { recent, pick } = useNoteLanguage()
  const [lang, setLang] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  const tr = useTranslations([body], lang)
  const translated = lang ? tr.result.get(body) : undefined
  const sameLanguage = translated !== undefined && translated.source === lang

  // The menu closes when you tap anywhere else.
  useEffect(() => {
    if (!open) return
    function onDown(e: PointerEvent) {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open])

  const quick = [...new Set([...recent, ...suggestions()])].slice(0, NOTE_RECENT_MAX)
  const q = query.trim().toLowerCase()
  const matches = q
    ? LANGUAGES.filter(
        (l) => l.native.toLowerCase().includes(q) || l.english.toLowerCase().includes(q),
      )
    : []

  function choose(code: string | null) {
    setLang(code)
    if (code) pick(code)
    setOpen(false)
    setQuery('')
  }

  const item = (code: string | null, title: string, sub?: string) => (
    <button
      key={code ?? 'original'}
      type="button"
      role="menuitemradio"
      aria-checked={lang === code}
      className="translate-menu-item"
      onClick={() => choose(code)}
    >
      <span>
        {title}
        {sub && <span className="translate-option-sub"> {sub}</span>}
      </span>
      {lang === code && CHECK}
    </button>
  )

  const status = !lang
    ? null
    : tr.status === 'loading'
      ? 'Translating…'
      : sameLanguage
        ? `already in ${englishName(lang)}`
        : translated
          ? `from ${englishName(translated.source)}`
          : tr.status === 'offline'
            ? 'can’t translate offline'
            : 'couldn’t translate right now'

  return (
    <>
      <p className="people-sheet-body">“{translated && !sameLanguage ? translated.text : body}”</p>
      <div className="translate-note" ref={boxRef}>
        <div className="translate-note-row">
          <button
            type="button"
            className="translate-lang-pill"
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            {GLOBE}
            {lang ? languageName(lang) : 'Translate'}
            {CHEVRON}
          </button>
          {status && (
            <span className="translate-note-status" role="status">
              {status}
            </span>
          )}
        </div>
        {open && (
          <div className="translate-menu" role="menu" aria-label="Show this note in">
            {quick.map((c) => item(c, languageName(c)))}
            {item(null, 'Original')}
            <input
              className="translate-search"
              aria-label="Other language"
              placeholder="Other language…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoComplete="off"
            />
            {q && (
              <div className="translate-menu-all">
                {matches.map((l) => item(l.code, l.native, l.english))}
                {matches.length === 0 && (
                  <p className="translate-sheet-hint">No language matches “{query}”.</p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}
