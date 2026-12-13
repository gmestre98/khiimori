import { useEffect, useState } from 'react'
import {
  translateTexts,
  TranslationUnavailableError,
  UnauthorizedError,
  type Translation,
} from '../lib/api'
import { readCache, writeCache } from '../lib/resourceCache'

// Translations are kept on the phone by language and a hash of the text, so a
// text translated once shows again instantly — and offline. Editing a text
// changes its hash, so it gets a fresh translation.

// textKey is a short, stable fingerprint of a text (FNV-1a, 64-bit, plus the
// length) — enough to tell one journal entry from another.
export function textKey(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0
  }
  return `${h1.toString(16)}${h2.toString(16)}-${text.length}`
}

const cacheKey = (target: string, text: string) => `translate:${target}:${textKey(text)}`

export type TranslateStatus = 'idle' | 'loading' | 'done' | 'offline' | 'unavailable' | 'error'

// The server takes at most 100 texts / 30,000 characters per request.
function batches(texts: string[]): string[][] {
  const out: string[][] = []
  let cur: string[] = []
  let size = 0
  for (const t of texts) {
    if (cur.length > 0 && (cur.length >= 50 || size + t.length > 20000)) {
      out.push(cur)
      cur = []
      size = 0
    }
    cur.push(t)
    size += t.length
  }
  if (cur.length) out.push(cur)
  return out
}

// translateAll returns a translation for every text it can: from the phone
// first, then (when online) from the server for the rest, keeping those on the
// phone too. status says why some may be missing.
export async function translateAll(
  texts: string[],
  target: string,
  signal?: AbortSignal,
): Promise<{ result: Map<string, Translation>; status: TranslateStatus }> {
  const unique = [...new Set(texts.filter((t) => t.trim() !== ''))]
  const result = new Map<string, Translation>()
  const saved = await Promise.all(
    unique.map((t) => readCache<Translation>(cacheKey(target, t)).catch(() => undefined)),
  )
  const missing: string[] = []
  unique.forEach((t, i) => {
    const s = saved[i]
    if (s) result.set(t, s.data)
    else missing.push(t)
  })
  if (missing.length === 0) return { result, status: 'done' }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { result, status: 'offline' }
  }
  try {
    for (const batch of batches(missing)) {
      const got = await translateTexts(batch, target, signal)
      batch.forEach((t, i) => {
        if (!got[i]) return
        result.set(t, got[i])
        void writeCache(cacheKey(target, t), got[i])
      })
    }
    return { result, status: 'done' }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    if (err instanceof UnauthorizedError) throw err
    if (err instanceof TranslationUnavailableError) return { result, status: 'unavailable' }
    if (err instanceof TypeError) return { result, status: 'offline' }
    return { result, status: 'error' }
  }
}

// useTranslations translates texts into target (null = show originals) and
// re-runs when either changes. Translations arrive all at once per change.
export function useTranslations(texts: string[], target: string | null) {
  const [state, setState] = useState<{
    key: string
    result: Map<string, Translation>
    status: TranslateStatus
  }>({ key: '', result: new Map(), status: 'idle' })
  const signature = target ? `${target}|${texts.map(textKey).join(',')}` : ''

  useEffect(() => {
    if (!target) return
    const controller = new AbortController()
    void translateAll(texts, target, controller.signal).then(
      ({ result, status }) => {
        if (!controller.signal.aborted) setState({ key: signature, result, status })
      },
      () => {},
    )
    return () => controller.abort()
    // texts are captured through signature, which changes with them
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature])

  if (!target) return { result: new Map<string, Translation>(), status: 'idle' as const }
  if (state.key !== signature) {
    // Still working: keep showing the same language's earlier translations
    // (e.g. other days), never another language's.
    const same = state.key.startsWith(`${target}|`)
    return {
      result: same ? state.result : new Map<string, Translation>(),
      status: 'loading' as const,
    }
  }
  return { result: state.result, status: state.status }
}
