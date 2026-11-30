import { describe, expect, it, vi } from 'vitest'
import type { Photo } from '../lib/api'

vi.mock('../lib/photoCache', () => ({ isPhotoCached: vi.fn(async () => false) }))
import { isPhotoCached } from '../lib/photoCache'
import { linkExpiresAt, reconcilePhotos } from './photoList'

const NOW = Date.UTC(2026, 10, 30, 10, 0, 0)

// signed builds a V4-style link signed `minsAgo` minutes before NOW, valid 15 min.
function signed(path: string, minsAgo: number, sig = 's'): string {
  const d = new Date(NOW - minsAgo * 60_000)
  const stamp = d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  return `https://storage.googleapis.com/b/trips/t/${path}?X-Goog-Date=${stamp}&X-Goog-Expires=900&X-Goog-Signature=${sig}`
}

function photo(id: string, minsAgo: number, sig = 's', extra: Partial<Photo> = {}): Photo {
  return {
    id,
    journal_entry_id: 'e',
    storage_url: signed(id, minsAgo, sig),
    thumbnail_url: signed(`${id}_thumb`, minsAgo, sig),
    caption: '',
    size_bytes: 10,
    created_at: '2026-11-30',
    ...extra,
  }
}

describe('linkExpiresAt', () => {
  it('reads the signed link expiry', () => {
    expect(linkExpiresAt(signed('a', 0))).toBe(NOW + 15 * 60_000)
    expect(linkExpiresAt('/local.jpg')).toBeNull()
    expect(linkExpiresAt('https://x/y.jpg')).toBeNull()
  })
})

describe('reconcilePhotos', () => {
  it('returns the phone’s own list when nothing changed', async () => {
    const onPhone = [photo('a', 5), photo('b', 5)]
    const fresh = [photo('a', 0, 'new'), photo('b', 0, 'new')]
    expect(await reconcilePhotos(onPhone, fresh, NOW)).toBe(onPhone)
  })

  it('swaps in only what changed', async () => {
    const onPhone = [photo('a', 5), photo('b', 5)]
    const fresh = [photo('a', 0, 'new'), photo('b', 0, 'new', { caption: 'Beach' }), photo('c', 0)]
    const out = await reconcilePhotos(onPhone, fresh, NOW)
    expect(out[0]).toBe(onPhone[0])
    expect(out[1]).toBe(fresh[1])
    expect(out[2]).toBe(fresh[2])
  })

  it('drops photos the server no longer has', async () => {
    const onPhone = [photo('a', 5), photo('b', 5)]
    const out = await reconcilePhotos(onPhone, [photo('a', 0, 'new')], NOW)
    expect(out).toEqual([onPhone[0]])
  })

  it('takes the fresh link once the kept one expired and isn’t stored', async () => {
    const onPhone = [photo('a', 20)]
    const fresh = [photo('a', 0, 'new')]
    const out = await reconcilePhotos(onPhone, fresh, NOW)
    expect(out[0].storage_url).toBe(fresh[0].storage_url)
    expect(out[0].thumbnail_url).toBe(fresh[0].thumbnail_url)
  })

  it('keeps an expired link when the photo is stored on the phone', async () => {
    vi.mocked(isPhotoCached).mockResolvedValue(true)
    const onPhone = [photo('a', 20)]
    expect(await reconcilePhotos(onPhone, [photo('a', 0, 'new')], NOW)).toBe(onPhone)
    vi.mocked(isPhotoCached).mockResolvedValue(false)
  })

  it('uses the fresh list when nothing is on the phone', async () => {
    const fresh = [photo('a', 0)]
    expect(await reconcilePhotos(undefined, fresh, NOW)).toBe(fresh)
  })
})
