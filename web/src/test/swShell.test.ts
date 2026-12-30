// Runs public/sw.js in a sandbox and checks how the app opens: the network's
// version when it is quick, the saved one when it isn't, and never a saved
// page without the scripts it needs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const ORIGIN = 'https://app.example'
const SHELL = 'khiimori-shell-v3'
const href = (req: string | Request) =>
  new URL(typeof req === 'string' ? req : req.url, ORIGIN).href

class FakeCache {
  store = new Map<string, Response>()
  match = async (req: string | Request) => this.store.get(href(req))?.clone()
  put = async (req: string | Request, res: Response) => void this.store.set(href(req), res)
  addAll = async () => {}
  keys = async () => [...this.store.keys()].map((url) => new Request(url))
  delete = async (req: string | Request) => this.store.delete(href(req))
  has = (path: string) => this.store.has(href(path))
}

type Reply = { body: string; type: string } | 'hang' | 'fail'
const page = (v: string): Reply => ({
  body: `<script src="/assets/index-${v}.js"></script>`,
  type: 'text/html',
})
const js = (body = ''): Reply => ({ body, type: 'text/javascript' })

// version is a deploy: a page, its entry script, and a lazily loaded screen.
const version = (v: string): Record<string, Reply> => ({
  '/index.html': page(v),
  [`/assets/index-${v}.js`]: js(`import("./Home-${v}.js")`),
  [`/assets/Home-${v}.js`]: js(),
})
const V1 = 'aaaaaaa1'
const V2 = 'aaaaaaa2'
const V3 = 'aaaaaaa3'

function loadWorker() {
  const handlers: Record<string, (event: unknown) => void> = {}
  const cache = new FakeCache()
  const net: { files: Record<string, Reply> } = { files: version(V1) }
  const fetchMock = async (input: string | Request) => {
    const path = new URL(href(input)).pathname
    // Like Hosting: any unknown path answers with the app's page.
    const reply = net.files[path] ?? net.files['/index.html']
    if (reply === 'hang') return new Promise<Response>(() => {})
    if (reply === 'fail') throw new TypeError('Failed to fetch')
    return new Response(reply.body, { headers: { 'Content-Type': reply.type } })
  }
  const self = {
    location: new URL(`${ORIGIN}/`),
    addEventListener: (type: string, h: (event: unknown) => void) => (handlers[type] = h),
  }
  const caches = { open: async (name: string) => (name === SHELL ? cache : new FakeCache()) }
  vm.runInContext(
    readFileSync(`${process.cwd()}/public/sw.js`, 'utf8'),
    vm.createContext({
      self,
      caches,
      fetch: fetchMock,
      URL,
      Request,
      Response,
      console,
      setTimeout,
    }),
  )
  const install = () => {
    let done: Promise<unknown> = Promise.resolve()
    handlers.install({ waitUntil: (p: Promise<unknown>) => (done = p) })
    return done
  }
  const open = async () => {
    let responded!: Promise<Response>
    handlers.fetch({
      request: { method: 'GET', mode: 'navigate', url: `${ORIGIN}/trips/t1` },
      respondWith: (p: Promise<Response>) => (responded = p),
      waitUntil: () => {},
    })
    const text = responded.then((r) => r.text())
    await vi.advanceTimersByTimeAsync(5000)
    return text
  }
  return { cache, net, install, open }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('service worker — opening the app', () => {
  it('saves the page with every script it can load', async () => {
    const w = loadWorker()
    await w.install()
    for (const path of Object.keys(version(V1))) expect(w.cache.has(path)).toBe(true)
  })

  it('opens the saved version when the connection hangs', async () => {
    const w = loadWorker()
    await w.install()
    w.net.files = { '/index.html': 'hang' }
    expect(await w.open()).toContain(V1)
  })

  it('opens the saved version when offline', async () => {
    const w = loadWorker()
    await w.install()
    w.net.files = { '/index.html': 'fail' }
    expect(await w.open()).toContain(V1)
  })

  it('opens a new version, saved whole, when the connection is good', async () => {
    const w = loadWorker()
    await w.install()
    w.net.files = version(V2)
    expect(await w.open()).toContain(V2)
    expect(w.cache.has(`/assets/Home-${V2}.js`)).toBe(true)
  })

  it.each(['hang', 'fail'] as const)(
    'keeps the saved version when a script of the new one doesn’t arrive (%s)',
    async (reply) => {
      const w = loadWorker()
      await w.install()
      w.net.files = { ...version(V2), [`/assets/Home-${V2}.js`]: reply }
      expect(await w.open()).toContain(V1)
      w.net.files = { '/index.html': 'fail' }
      expect(await w.open()).toContain(V1)
    },
  )

  it('keeps the scripts of the previous version only', async () => {
    const w = loadWorker()
    await w.install()
    for (const v of [V2, V3]) {
      w.net.files = version(v)
      await w.open()
    }
    expect(w.cache.has(`/assets/index-${V1}.js`)).toBe(false)
    expect(w.cache.has(`/assets/index-${V2}.js`)).toBe(true)
    expect(w.cache.has(`/assets/index-${V3}.js`)).toBe(true)
  })

  it('never saves the app’s page under a missing script’s name', async () => {
    const w = loadWorker()
    w.net.files[`/assets/index-${V1}.js`] = js('import("./Gone-aaaaaaa1.js")')
    await w.install()
    expect(w.cache.has('/index.html')).toBe(true)
    expect(w.cache.has('/assets/Gone-aaaaaaa1.js')).toBe(false)
  })
})
