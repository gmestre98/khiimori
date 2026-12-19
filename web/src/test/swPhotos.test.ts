// Runs public/sw.js in a sandbox with fake caches/fetch and checks how journal
// photo requests are served: from the photo cache by object path (whatever
// the signed link's query), never via the network-first data cache.
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

type Handler = (event: unknown) => void

class FakeCache {
  store = new Map<string, Response>()
  async match(req: string | Request) {
    const url = typeof req === 'string' ? req : req.url
    return this.store.get(url)?.clone()
  }
  async put(req: string | Request, res: Response) {
    this.store.set(typeof req === 'string' ? req : req.url, res)
  }
  async keys() {
    return [...this.store.keys()].map((url) => new Request(url))
  }
  async delete(req: string | Request) {
    return this.store.delete(typeof req === 'string' ? req : req.url)
  }
}

function loadWorker() {
  const handlers: Record<string, Handler[]> = {}
  const cachesByName = new Map<string, FakeCache>()
  const caches = {
    open: async (name: string) => {
      if (!cachesByName.has(name)) cachesByName.set(name, new FakeCache())
      return cachesByName.get(name)!
    },
    keys: async () => [...cachesByName.keys()],
    delete: async (name: string) => cachesByName.delete(name),
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return new Response(`net:${url}`, { status: 200 })
  })
  const self = {
    location: new URL('https://app.example/'),
    addEventListener: (type: string, h: Handler) => (handlers[type] ??= []).push(h),
    clients: { claim: async () => {}, matchAll: async () => [] },
    skipWaiting: () => {},
    registration: {},
  }
  const ctx = vm.createContext({
    self,
    caches,
    fetch: fetchMock,
    URL,
    Request,
    Response,
    Promise,
    console,
    setTimeout,
  })
  vm.runInContext(readFileSync(`${process.cwd()}/public/sw.js`, 'utf8'), ctx)
  async function get(url: string): Promise<Response | undefined> {
    let responded: Promise<Response> | undefined
    const event = {
      request: new Request(url),
      respondWith: (p: Promise<Response>) => (responded = p),
      waitUntil: () => {},
    }
    for (const h of handlers.fetch ?? []) h(event)
    return responded ? await responded : undefined
  }
  async function activate() {
    const waits: Promise<unknown>[] = []
    for (const h of handlers.activate ?? [])
      h({ waitUntil: (p: Promise<unknown>) => waits.push(p) })
    await Promise.all(waits)
  }
  return { get, activate, caches, cachesByName, fetchMock }
}

const photo = (sig: string) =>
  `https://storage.googleapis.com/bucket/trips/t1/abc123?X-Goog-Signature=${sig}`

describe('service worker — journal photos', () => {
  it('serves a stored photo from the photo cache even with a new signature', async () => {
    const w = loadWorker()
    const cache = await w.caches.open('khiimori-photos')
    await cache.put('https://storage.googleapis.com/bucket/trips/t1/abc123', new Response('stored'))
    const res = await w.get(photo('fresh'))
    expect(await res!.text()).toBe('stored')
    expect(w.fetchMock).not.toHaveBeenCalled()
  })

  it('never puts photos in the data cache', async () => {
    const w = loadWorker()
    await w.get(photo('a'))
    const keys = [...w.cachesByName.keys()]
    for (const name of keys.filter((k) => k.startsWith('khiimori-data'))) {
      expect((await w.cachesByName.get(name)!.keys()).length).toBe(0)
    }
  })

  it('keeps a viewed photo when that trip’s photos are being kept', async () => {
    const w = loadWorker()
    const cache = await w.caches.open('khiimori-photos')
    await cache.put('https://storage.googleapis.com/bucket/trips/t1/other', new Response('x'))
    await w.get(photo('a'))
    expect(await cache.match('https://storage.googleapis.com/bucket/trips/t1/abc123')).toBeTruthy()
  })

  it('does not keep photos of other trips', async () => {
    const w = loadWorker()
    const cache = await w.caches.open('khiimori-photos')
    await w.get(photo('a'))
    expect(await cache.keys()).toHaveLength(0)
  })

  it('still routes API reads under /trips/ to the data cache', async () => {
    const w = loadWorker()
    await w.get('https://app.example/api/trips/t1/days/2026-11-30')
    const data = [...w.cachesByName.entries()].find(([k]) => k.startsWith('khiimori-data'))
    expect(data).toBeTruthy()
    expect((await data![1].keys()).length).toBe(1)
  })

  it('never stores or replays the status of a running export', async () => {
    const w = loadWorker()
    const poll = 'https://app.example/api/trips/t1/export/google-doc?since=x'
    for (const url of [poll, poll.replace('app.example', 'api.example')]) {
      // Not handled by the worker at all: the browser goes to the network.
      expect(await w.get(url)).toBeUndefined()
    }
    for (const cache of w.cachesByName.values()) expect(await cache.keys()).toHaveLength(0)
  })

  it('keeps stored photos when a new version of the app activates', async () => {
    const w = loadWorker()
    const cache = await w.caches.open('khiimori-photos')
    await cache.put('https://storage.googleapis.com/bucket/trips/t1/abc123', new Response('x'))
    await w.caches.open('khiimori-shell-v0')
    await w.activate()
    expect(w.cachesByName.has('khiimori-photos')).toBe(true)
    expect(w.cachesByName.has('khiimori-shell-v0')).toBe(false)
  })

  it('keeps a viewed photo of a trip the app listed, even with nothing stored yet', async () => {
    const w = loadWorker()
    const cache = await w.caches.open('khiimori-photos')
    await cache.put('https://khiimori.app/kept-photo-trips', new Response(JSON.stringify(['t1'])))
    await w.get(photo('a'))
    expect(await cache.match('https://storage.googleapis.com/bucket/trips/t1/abc123')).toBeTruthy()
  })
})
