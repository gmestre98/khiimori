import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PHOTO_CACHE,
  photoCacheKey,
  prunePhotos,
  rememberPhoto,
  tripIdOfKey,
  warmPhotos,
} from './photoCache'

// A tiny in-memory Cache API: enough for put/match/keys/delete by URL string.
class FakeCache {
  store = new Map<string, Response>()
  async match(key: string) {
    return this.store.get(key)
  }
  async put(key: string, res: Response) {
    this.store.set(key, res)
  }
  async keys() {
    return [...this.store.keys()].map((url) => ({ url }) as Request)
  }
  async delete(req: Request) {
    return this.store.delete(req.url)
  }
}

let cache: FakeCache
const fetchMock = vi.fn()

beforeEach(() => {
  cache = new FakeCache()
  vi.stubGlobal('caches', {
    open: vi.fn(async (name: string) => {
      expect(name).toBe(PHOTO_CACHE)
      return cache
    }),
  })
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('img', { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const url = (trip: string, id: string, sig = 'a') =>
  `https://storage.googleapis.com/bucket/trips/${trip}/${id}?X-Goog-Signature=${sig}`

describe('photoCache', () => {
  it('keys a signed link by its path, so re-signed links match', () => {
    expect(photoCacheKey(url('t1', 'p1', 'a'))).toBe(photoCacheKey(url('t1', 'p1', 'b')))
    expect(photoCacheKey(url('t1', 'p1'))).toBe('https://storage.googleapis.com/bucket/trips/t1/p1')
    expect(photoCacheKey('blob:abc')).toBeNull()
    expect(tripIdOfKey(photoCacheKey(url('t1', 'p1_thumb'))!)).toBe('t1')
  })

  it('downloads only photos it does not have yet', async () => {
    await rememberPhoto(url('t1', 'p1'), new Blob(['mine'], { type: 'image/jpeg' }))
    const stored = await warmPhotos([url('t1', 'p1', 'new'), url('t1', 'p2'), url('t1', 'p2', 'x')])
    expect(stored).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe(url('t1', 'p2'))
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ mode: 'cors' })
    expect(cache.store.size).toBe(2)
  })

  it('skips failed downloads without stopping', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('', { status: 403 }))
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch')
    })
    const stored = await warmPhotos([url('t1', 'a'), url('t1', 'b'), url('t1', 'c')])
    expect(stored).toBe(1)
  })

  it('prunes photos of other trips', async () => {
    await rememberPhoto(url('keep', 'p1'), new Blob(['x']))
    await rememberPhoto(url('old', 'p2'), new Blob(['x']))
    await prunePhotos(['keep'])
    expect([...cache.store.keys()]).toEqual([photoCacheKey(url('keep', 'p1'))])
  })
})
