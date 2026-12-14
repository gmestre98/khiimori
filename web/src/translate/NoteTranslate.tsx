import { useState } from 'react'
import { deviceLanguage, englishName, LANGUAGES, languageName } from './languages'
import { useTranslations } from './translate'
import { LANG_KEY, useNoteLanguage } from './useJournalLanguage'
import './translate.css'

// The language notes translate to before one is picked: the journal's reading
// language, or else the phone's.
function defaultNoteLanguage(): string {
  try {
    const saved = JSON.parse(localStorage.getItem(LANG_KEY) ?? 'null') as string | null
    if (saved) return saved
  } catch {
    // fall back to the phone's language
  }
  return deviceLanguage()
}

const CHEVRON = (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="translate-chevron">
    <path d="M6 9l6 6 6-6" />
  </svg>
)

// NoteText shows a People note as it was written, with "Translate to
// [language ▾]": tapping the words translates, tapping the language picks
// another one (recent ones first, any language under "More languages…").
export function NoteText({ body }: { body: string }) {
  const [fallback] = useState(defaultNoteLanguage)
  const { lang, setLang, recent } = useNoteLanguage(fallback)
  const [translating, setTranslating] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [more, setMore] = useState(false)
  const [query, setQuery] = useState('')
  const tr = useTranslations([body], translating ? lang : null)
  const translated = translating ? tr.result.get(body) : undefined
  const sameLanguage = translated !== undefined && translated.source === lang

  const quick = [...new Set([lang, ...recent, fallback, deviceLanguage(), 'en'])].slice(0, 4)
  const q = query.trim().toLowerCase()
  const all = LANGUAGES.filter(
    (l) => !q || l.native.toLowerCase().includes(q) || l.english.toLowerCase().includes(q),
  )

  function pick(code: string) {
    setLang(code)
    setTranslating(true)
    setMenuOpen(false)
    setMore(false)
    setQuery('')
  }

  const pill = (
    <button
      type="button"
      className="translate-lang-pill"
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      aria-label={`Language: ${languageName(lang)}. Change`}
      onClick={() => setMenuOpen((o) => !o)}
    >
      {languageName(lang)}
      {CHEVRON}
    </button>
  )

  const option = (code: string, title: string, sub: string) => (
    <button
      key={code}
      type="button"
      role="menuitemradio"
      aria-checked={translating && code === lang}
      className="translate-menu-item"
      onClick={() => pick(code)}
    >
      <span>
        {title} <span className="translate-option-sub">{sub}</span>
      </span>
      {translating && code === lang && (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="translate-check">
          <path d="M5 12l5 5L20 7" />
        </svg>
      )}
    </button>
  )

  return (
    <>
      <p className="people-sheet-body">“{translated && !sameLanguage ? translated.text : body}”</p>
      <div className="translate-note-toggle" role="status">
        {!translating ? (
          <>
            <span>Original</span>
            <span className="translate-note-actions">
              <button type="button" onClick={() => setTranslating(true)}>
                Translate to
              </button>
              {pill}
            </span>
          </>
        ) : (
          <>
            <span className="translate-note-status">
              {tr.status === 'loading' ? (
                'Translating…'
              ) : sameLanguage ? (
                <>Already in {pill}</>
              ) : translated ? (
                <>
                  From {englishName(translated.source)} into {pill}
                </>
              ) : (
                <>
                  {tr.status === 'offline'
                    ? 'Can’t translate offline into'
                    : 'Couldn’t translate into'}{' '}
                  {pill}
                </>
              )}
            </span>
            <button
              type="button"
              onClick={() => {
                setTranslating(false)
                setMenuOpen(false)
              }}
            >
              Show original
            </button>
          </>
        )}
      </div>
      {menuOpen && (
        <div className="translate-menu" role="menu" aria-label="Translate to">
          {quick.map((c) => option(c, languageName(c), englishName(c)))}
          <div className="translate-menu-sep" />
          {!more ? (
            <button
              type="button"
              role="menuitem"
              className="translate-menu-item translate-menu-more"
              onClick={() => setMore(true)}
            >
              More languages…
            </button>
          ) : (
            <>
              <input
                className="translate-search"
                aria-label="Search languages"
                placeholder="Any language"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                autoComplete="off"
              />
              <div className="translate-menu-all">
                {all.map((l) => option(l.code, l.native, l.english))}
                {all.length === 0 && (
                  <p className="translate-sheet-hint">No language matches “{query}”.</p>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </>
  )
}
