import { useMemo, useState } from 'react'
import { Sheet } from '../components/ui/Sheet'
import { englishName, LANGUAGES, languageName } from './languages'
import type { TranslateStatus } from './translate'
import './translate.css'

const GLOBE = (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="translate-globe">
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" />
    <path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18" />
  </svg>
)

// ReadInButton opens the language sheet; it names the current language.
export function ReadInButton({ lang, onOpen }: { lang: string | null; onOpen: () => void }) {
  return (
    <button type="button" className="translate-readin" onClick={onOpen}>
      {GLOBE}
      {lang ? `Read in ${languageName(lang)}` : 'Read in…'}
    </button>
  )
}

// TranslatedBanner says the journal is shown translated, and offers the original.
export function TranslatedBanner({
  lang,
  source,
  status,
  onOriginal,
}: {
  lang: string
  source: string | null
  status: TranslateStatus
  onOriginal: () => void
}) {
  const text =
    status === 'loading'
      ? `Translating into ${languageName(lang)}…`
      : status === 'offline'
        ? 'Some days can’t be translated offline yet — they show as written.'
        : status === 'unavailable'
          ? 'Translation isn’t available right now — showing as written.'
          : status === 'error'
            ? 'Couldn’t translate some days — they show as written.'
            : source
              ? `Translated from ${englishName(source)}`
              : `Shown in ${languageName(lang)}`
  return (
    <div className="translate-banner" role="status">
      <span>{text}</span>
      <button type="button" onClick={onOriginal}>
        Show original
      </button>
    </div>
  )
}

// LanguageSheet picks the reading language: the original, recent ones, or any
// in the list (searchable by its own or English name).
export function LanguageSheet({
  open,
  lang,
  recent,
  onPick,
  onClose,
}: {
  open: boolean
  lang: string | null
  recent: string[]
  onPick: (lang: string | null) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const all = useMemo(
    () =>
      LANGUAGES.filter(
        (l) => !q || l.native.toLowerCase().includes(q) || l.english.toLowerCase().includes(q),
      ),
    [q],
  )
  const recentLangs = q ? [] : LANGUAGES.filter((l) => recent.includes(l.code))
  const rest = all.filter((l) => q || !recent.includes(l.code))

  const option = (code: string | null, title: string, sub?: string) => {
    const on = lang === code
    return (
      <button
        key={code ?? 'original'}
        type="button"
        className="translate-option"
        aria-pressed={on}
        onClick={() => {
          onPick(code)
          onClose()
        }}
      >
        <span className="translate-option-text">
          <span className="translate-option-title">{title}</span>
          {sub && <span className="translate-option-sub">{sub}</span>}
        </span>
        {on && (
          <svg viewBox="0 0 24 24" aria-hidden="true" className="translate-check">
            <path d="M5 12l5 5L20 7" />
          </svg>
        )}
      </button>
    )
  }

  return (
    <Sheet open={open} onClose={onClose} title="Read the journal in">
      <div className="translate-sheet">
        <h2 className="sheet-title">Read the journal in…</h2>
        <p className="translate-sheet-hint">
          Your text stays as you wrote it. Translations are kept on this phone, so they work offline
          once made.
        </p>
        <label className="fg-label" htmlFor="translate-search">
          Search
        </label>
        <input
          id="translate-search"
          className="translate-search"
          placeholder="Any language"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoComplete="off"
        />
        {!q && (
          <>
            <h3 className="fg-label">Original</h3>
            {option(null, 'As you wrote it')}
          </>
        )}
        {recentLangs.length > 0 && (
          <>
            <h3 className="fg-label">Recent</h3>
            {recentLangs.map((l) => option(l.code, l.native, l.english))}
          </>
        )}
        <h3 className="fg-label">{q ? 'Languages' : 'All languages'}</h3>
        {rest.map((l) => option(l.code, l.native, l.english))}
        {rest.length === 0 && (
          <p className="translate-sheet-hint">No language matches “{query}”.</p>
        )}
      </div>
    </Sheet>
  )
}
