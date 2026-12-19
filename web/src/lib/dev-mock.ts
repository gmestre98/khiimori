// Dev-only API mock. Delete alongside mock-trips.ts and the VITE_USE_MOCK_TRIPS
// env var when no longer needed.
//
// When VITE_USE_MOCK_TRIPS === 'true' this installs a window.fetch interceptor
// that serves canned JSON for every endpoint the UI reads, so the whole app can
// be driven (and the v1 design verified) without a backend or a real session.
// It is imported for its side effect from main.tsx behind the same env flag, so
// production builds never include this code path.
import { MOCK_CURRENT_TRIP_ID, MOCK_TRIP_START } from './mock-trips'

// dayIdForDate maps a YYYY-MM-DD to a stable synthetic day id. Day 4 (today) is
// the rich Kyoto day from the design; other days return a calmer skeleton.
function dayOffset(date: string): number {
  const start = new Date(MOCK_TRIP_START + 'T00:00:00').getTime()
  const d = new Date(date + 'T00:00:00').getTime()
  return Math.round((d - start) / 86_400_000)
}

const DAY4_ID = 'mock-day-4'

// addDays returns a YYYY-MM-DD offset from the given date.
function addDays(date: string, n: number): string {
  return new Date(new Date(date + 'T00:00:00Z').getTime() + n * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function richKyotoDay(date: string) {
  return {
    id: DAY4_ID,
    trip_id: MOCK_CURRENT_TRIP_ID,
    date,
    index: 3,
    notes: '',
    stays: [
      {
        id: 'stay-1',
        trip_id: MOCK_CURRENT_TRIP_ID,
        name: 'Hotel Mume',
        location: 'Gion, Kyoto, Japan',
        check_in: addDays(date, -2),
        check_out: addDays(date, 2),
        cost: 300,
        paid: false,
        booking_status: 'booked',
      },
    ],
    plan_items: [
      {
        id: 'pi-1',
        trip_id: MOCK_CURRENT_TRIP_ID,
        day_id: DAY4_ID,
        title: 'Fushimi Inari Shrine',
        kind: 'activity',
        type: 'activities',
        start_time: '09:00',
        duration: '2h',
        location: 'Fushimi',
        booking_status: 'to_book',
        cost: 0,
        sort_order: 1,
        status: 'active',
      },
      {
        id: 'pi-2',
        trip_id: MOCK_CURRENT_TRIP_ID,
        day_id: DAY4_ID,
        title: 'Nishiki Market lunch',
        kind: 'food',
        type: 'food',
        start_time: '12:30',
        location: 'Nishiki',
        booking_status: 'none',
        cost: 14.2,
        sort_order: 2,
        status: 'active',
      },
      {
        id: 'pi-transport',
        trip_id: MOCK_CURRENT_TRIP_ID,
        day_id: DAY4_ID,
        title: 'Train to Arashiyama',
        kind: 'transport',
        type: 'transport',
        start_time: '13:30',
        origin: 'Nishiki',
        destination: 'Arashiyama',
        arrive_time: '14:00',
        booking_status: 'paid',
        note: 'Buy an ICOCA card at the station first. Sit on the right for the river views; the last stretch runs along the Hozu gorge.',
        cost: 4.5,
        sort_order: 2.5,
        status: 'active',
      },
      {
        id: 'pi-3',
        trip_id: MOCK_CURRENT_TRIP_ID,
        day_id: DAY4_ID,
        title: 'Tea ceremony (tour)',
        kind: 'activity',
        type: 'activities',
        start_time: '15:00',
        location: 'Higashiyama',
        booking_status: 'booked',
        cost: 29.0,
        sort_order: 3,
        status: 'active',
      },
      {
        id: 'pi-idea-1',
        trip_id: MOCK_CURRENT_TRIP_ID,
        day_id: DAY4_ID,
        title: "Walk the Philosopher's Path",
        kind: 'activity',
        type: 'activities',
        sort_order: 4,
        status: 'idea',
      },
      {
        id: 'pi-idea-2',
        trip_id: MOCK_CURRENT_TRIP_ID,
        day_id: DAY4_ID,
        title: 'Try a kissaten (old coffee house)',
        kind: 'food',
        type: 'food',
        sort_order: 5,
        status: 'idea',
      },
    ],
  }
}

function calmDay(date: string, offset: number) {
  return {
    id: `mock-day-${offset + 1}`,
    trip_id: MOCK_CURRENT_TRIP_ID,
    date,
    index: offset,
    notes: '',
    stays: [
      {
        id: `stay-${offset}`,
        trip_id: MOCK_CURRENT_TRIP_ID,
        name: 'Hotel Mume',
        location: 'Gion, Kyoto, Japan',
        check_in: addDays(date, -offset),
        check_out: addDays(date, 5 - offset),
        cost: 0,
        booking_status: 'paid',
      },
    ],
    plan_items: [],
  }
}

const budgetRollup = {
  trip_total: 640,
  planned_trip_total: 1800,
  // Capitalized keys match the real backend's fixed categories (budget.Category*).
  by_category: { Stays: 320, Transport: 95, Food: 170, Activities: 55, Other: 0 },
  planned_by_category: { Stays: 700, Transport: 250, Food: 200, Activities: 450, Other: 200 },
  by_day: { [DAY4_ID]: 43.2 },
  planned_by_day: { [DAY4_ID]: 110 },
  by_day_category: { [DAY4_ID]: { Transport: 7, Food: 14.2, Activities: 29 } },
  // Upcoming (not-yet-happened) estimate: an unpaid stay + planned activities (M12.2).
  estimated_trip_total: 380,
  estimated_by_category: { Stays: 300, Activities: 65, Food: 15 },
  estimated_by_day: { [DAY4_ID]: 80 },
}

const profile = {
  id: 'mock-user',
  name: 'Gonçalo',
  email: 'goncalo@gmail.com',
  avatar: '',
  home_base: 'Lisbon',
  theme: 'light',
  default_currency: 'EUR',
  is_admin: true,
}

// Admin backoffice mock data (M08.5). A small, believable roster so the
// Overview KPIs, Users list and Trips list render with real-looking variety.
const adminUsers = [
  {
    id: 'u1',
    name: 'Gonçalo Mestre',
    email: 'goncalo.mestre1998@gmail.com',
    is_admin: true,
    active: true,
    joined: '2026-01-12T09:20:00Z',
    trip_count: 2,
  },
  {
    id: 'u2',
    name: 'Maria Costa',
    email: 'maria.costa@gmail.com',
    is_admin: false,
    active: true,
    joined: '2026-03-03T14:05:00Z',
    trip_count: 2,
  },
  {
    id: 'u3',
    name: 'João Ferreira',
    email: 'joao.ferreira@outlook.com',
    is_admin: false,
    active: true,
    joined: '2026-03-21T18:40:00Z',
    trip_count: 2,
  },
  {
    id: 'u4',
    name: 'Pedro Alves',
    email: 'pedro.alves@gmail.com',
    is_admin: false,
    active: true,
    joined: '2026-07-17T08:10:00Z',
    trip_count: 0,
  },
  {
    id: 'u5',
    name: '',
    email: 'spam@test.io',
    is_admin: false,
    active: false,
    joined: '2026-07-13T22:00:00Z',
    trip_count: 0,
  },
]

const adminDay = (offsetDays: number) => {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  return d.toISOString().slice(0, 10)
}
const adminTrips = [
  {
    id: 't1',
    name: 'Japan 2026',
    owner_id: 'u1',
    owner_email: 'goncalo.mestre1998@gmail.com',
    start_date: adminDay(-2),
    end_date: adminDay(12),
    status: 'active',
    member_count: 3,
  },
  {
    id: 't2',
    name: 'Algarve Summer',
    owner_id: 'u2',
    owner_email: 'maria.costa@gmail.com',
    start_date: adminDay(-1),
    end_date: adminDay(6),
    status: 'active',
    member_count: 4,
  },
  {
    id: 't3',
    name: 'Rome City Break',
    owner_id: 'u3',
    owner_email: 'joao.ferreira@outlook.com',
    start_date: adminDay(20),
    end_date: adminDay(24),
    status: 'active',
    member_count: 2,
  },
  {
    id: 't4',
    name: 'Lisbon Weekend',
    owner_id: 'u2',
    owner_email: 'maria.costa@gmail.com',
    start_date: adminDay(30),
    end_date: adminDay(32),
    status: 'active',
    member_count: 2,
  },
  {
    id: 't5',
    name: 'Porto Getaway',
    owner_id: 'u3',
    owner_email: 'joao.ferreira@outlook.com',
    start_date: adminDay(-40),
    end_date: adminDay(-38),
    status: 'archived',
    member_count: 2,
  },
]

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
const adminActivity = [
  { kind: 'signup', at: hoursAgo(2), actor: 'pedro.alves@gmail.com', target: '' },
  {
    kind: 'trip_created',
    at: hoursAgo(5),
    actor: 'maria.costa@gmail.com',
    target: 'Lisbon Weekend',
  },
  { kind: 'trip_shared', at: hoursAgo(28), actor: 'ana@gmail.com', target: 'Japan 2026' },
  {
    kind: 'trip_created',
    at: hoursAgo(50),
    actor: 'joao.ferreira@outlook.com',
    target: 'Rome City Break',
  },
  { kind: 'signup', at: hoursAgo(120), actor: 'spam@test.io', target: '' },
]

const adminStats = {
  users: { total: 5, active: 4, admins: 1 },
  trips: { total: 5, active: 4, archived: 1 },
  user_growth: [
    { month: '2026-02', count: 1 },
    { month: '2026-03', count: 3 },
    { month: '2026-04', count: 3 },
    { month: '2026-05', count: 4 },
    { month: '2026-06', count: 4 },
    { month: '2026-07', count: 5 },
  ],
  trip_growth: [
    { month: '2026-02', count: 0 },
    { month: '2026-03', count: 1 },
    { month: '2026-04', count: 2 },
    { month: '2026-05', count: 3 },
    { month: '2026-06', count: 4 },
    { month: '2026-07', count: 5 },
  ],
}

const sharingMembers = {
  members: [
    {
      id: 'm1',
      trip_id: MOCK_CURRENT_TRIP_ID,
      user_id: 'mock-user',
      role: 'owner',
      name: 'Mock User',
    },
    {
      id: 'm2',
      trip_id: MOCK_CURRENT_TRIP_ID,
      user_id: 'maria',
      role: 'editor',
      name: 'Maria Silva',
    },
    { id: 'm3', trip_id: MOCK_CURRENT_TRIP_ID, user_id: 'alex', role: 'viewer', name: 'Alex Kim' },
  ],
}
const sharingInvites = {
  invitations: [
    {
      id: 'i1',
      trip_id: MOCK_CURRENT_TRIP_ID,
      trip_name: 'Japan — Spring 2026',
      email: 'sofia@gmail.com',
      role: 'viewer',
      status: 'sent',
    },
  ],
}

const journalEntry = {
  id: 'j1',
  day_id: DAY4_ID,
  body: {
    text: 'The orange torii gates went on forever. We got lost near the top but found the best ramen of the trip on the way down.',
  },
}

// Journal: Together or Each person. Kept in localStorage so a reload keeps the
// mode while checking the screens.
const mockJournal = {
  mode: (localStorage.getItem('mock-journal-mode') ?? 'together') as 'together' | 'each',
  private: false,
  private_users: [] as string[],
  get has_own_entries() {
    return this.mode === 'each'
  },
}
function journalSettingsBody() {
  return {
    mode: mockJournal.mode,
    private: mockJournal.private,
    private_users: mockJournal.private_users,
    has_own_entries: mockJournal.has_own_entries,
  }
}
const mockPrep = {
  mode: (localStorage.getItem('mock-prep-mode') ?? 'together') as 'together' | 'each',
  private: false,
  private_users: [] as string[],
}
const mockMoney = {
  mode: (localStorage.getItem('mock-money-mode') ?? 'together') as 'together' | 'each',
  budgetFor: localStorage.getItem('mock-money-budget-for') ?? '',
  owners: {
    'expense/ce-1': { paid_by: 'mock-user', for_user: '' },
    'expense/ce-2': { paid_by: 'maria', for_user: 'maria' },
    'plan_item/mock-tea': { paid_by: 'maria', for_user: '' },
  } as Record<string, { paid_by: string; for_user: string }>,
  settlements: [] as { id: string; from: string; to: string; amount: number; created_at: string }[],
}
// mockMoneySplit mirrors the server's split for a few canned costs.
function mockMoneySplit() {
  const writers = ['mock-user', 'maria']
  const items = [
    { kind: 'expense', id: 'ce-1', label: 'Street takoyaki', category: 'Food', amount: 6.5 },
    { kind: 'expense', id: 'ce-2', label: 'Bottle of water', category: 'Other', amount: 2 },
    {
      kind: 'plan_item',
      id: 'mock-tea',
      label: 'Tea ceremony',
      category: 'Activities',
      amount: 58,
    },
    { kind: 'stay', id: 'mock-stay', label: 'Kyoto ryokan', category: 'Stays', amount: 320 },
    { kind: 'expense', id: 'ce-3', label: 'Ryokan dinner', category: 'Food', amount: 86 },
  ].map((it) => ({
    ...it,
    day_id: '',
    happened: true,
    paid_by:
      mockMoney.owners[`${it.kind}/${it.id}`]?.paid_by ?? (it.id === 'ce-3' ? 'mock-user' : ''),
    for_user: mockMoney.owners[`${it.kind}/${it.id}`]?.for_user ?? '',
  }))
  const share: Record<string, number> = {}
  const paid: Record<string, number> = {}
  const byCat: Record<string, Record<string, number>> = {}
  const owes: Record<string, number> = {} // positive: maria owes mock-user
  for (const it of items) {
    const forWhom = it.for_user ? [it.for_user] : writers
    const part = it.amount / forWhom.length
    for (const w of forWhom) {
      share[w] = (share[w] ?? 0) + part
      byCat[w] = byCat[w] ?? {}
      byCat[w][it.category] = (byCat[w][it.category] ?? 0) + part
      if (it.paid_by && w !== it.paid_by) owes.x = (owes.x ?? 0) + (w === 'maria' ? part : -part)
    }
    if (it.paid_by) paid[it.paid_by] = (paid[it.paid_by] ?? 0) + it.amount
  }
  for (const st of mockMoney.settlements)
    owes.x = (owes.x ?? 0) + (st.from === 'maria' ? -st.amount : st.amount)
  const net = Math.round((owes.x ?? 0) * 100) / 100
  return {
    mode: mockMoney.mode,
    private: false,
    private_users: [],
    writers,
    items,
    people: writers.map((w) => ({
      user_id: w,
      share: Math.round((share[w] ?? 0) * 100) / 100,
      paid: paid[w] ?? 0,
      budget: 900,
      share_by_category: byCat[w] ?? {},
      budget_by_category: {},
    })),
    balances:
      net > 0
        ? [{ from: 'maria', to: 'mock-user', amount: net }]
        : net < 0
          ? [{ from: 'mock-user', to: 'maria', amount: -net }]
          : [],
    settlements: mockMoney.settlements,
  }
}
const MARIA_DAYS = [
  'My feet will remember this day. Stopped for matcha twice and regret nothing.',
  'Took the slow way round and found a tiny shrine with a cat asleep on the steps.',
  'Rain all morning, so we hid in a bookshop. The afternoon light made up for it.',
]
function othersFor(dayId: string) {
  if (mockJournal.mode !== 'each') return { voices: [] }
  const n = [...dayId].reduce((a, c) => a + c.charCodeAt(0), 0)
  const voices = []
  if (dayId === DAY4_ID) {
    voices.push({
      id: 'jt-' + dayId,
      day_id: dayId,
      author_id: 'mock-user',
      owner_id: '',
      body: { text: 'Written together before we split the journal: arrived late, ate well.' },
      created_at: '2026-04-04T09:00:00Z',
      updated_at: '2026-04-04T09:00:00Z',
      photos: [],
    })
  }
  if (n % 4 !== 0) {
    voices.push({
      id: 'jm-' + dayId,
      day_id: dayId,
      author_id: 'maria',
      owner_id: 'maria',
      body: { text: MARIA_DAYS[n % MARIA_DAYS.length] },
      created_at: '2026-04-04T20:00:00Z',
      updated_at: '2026-04-04T20:00:00Z',
      photos: [],
    })
  }
  return { voices }
}

const usage = { used_bytes: 320_000_000, cap_bytes: 1_073_741_824, near_cap: false, used_pct: 30 }

// --- Packing list mock state (M-packing) ---
// A tiny in-memory store so add/toggle/edit/delete and templates behave for real
// in local dev. Seeded with the iron-ore-train example the feature was built for.
type MockPackingItem = {
  id: string
  trip_id: string
  category: string
  label: string
  quantity: number
  note: string
  packed: boolean
  owner_id?: string
  packed_by?: string
  position: number
  created_at: string
  updated_at: string
}
let packingSeq = 0
const nowIso = () => new Date().toISOString()
function mkItem(partial: Partial<MockPackingItem>): MockPackingItem {
  packingSeq += 1
  return {
    id: `pk-${packingSeq}`,
    trip_id: MOCK_CURRENT_TRIP_ID,
    category: '',
    label: '',
    quantity: 1,
    note: '',
    packed: false,
    position: packingSeq,
    created_at: nowIso(),
    updated_at: nowIso(),
    ...partial,
  }
}
const packingItems: MockPackingItem[] = [
  mkItem({
    category: 'Safety gear',
    label: 'Steel-toe boots',
    packed: true,
    owner_id: 'mock-user',
  }),
  mkItem({ category: 'Safety gear', label: 'Ear protection', note: 'the iron ore train is loud' }),
  mkItem({ category: 'Safety gear', label: 'Dust mask (FFP2)', quantity: 3 }),
  mkItem({ category: 'Clothing', label: 'Warm jacket', owner_id: 'mock-user' }),
  mkItem({ category: 'Clothing', label: 'Wool socks', quantity: 4, owner_id: 'maria' }),
  mkItem({ category: 'Clothing', label: 'Scarf', owner_id: 'maria', packed: true }),
  mkItem({ label: 'Passport', owner_id: 'mock-user' }),
  mkItem({ label: 'First-aid kit', packed: true, packed_by: 'maria' }),
]
type MockTemplate = {
  id: string
  name: string
  item_count: number
  created_at: string
  updated_at: string
  items: MockPackingItem[]
}
const packingTemplates: MockTemplate[] = []
// templateMeta returns a template without its items array (the list/create wire shape).
function templateMeta(t: MockTemplate) {
  return {
    id: t.id,
    name: t.name,
    item_count: t.item_count,
    created_at: t.created_at,
    updated_at: t.updated_at,
  }
}

// --- Trip to-dos mock state ---
type MockTodo = {
  id: string
  trip_id: string
  title: string
  note: string
  due_date: string | null
  done: boolean
  owner_id?: string
  done_by?: string
  position: number
  created_at: string
  updated_at: string
}
let todoSeq = 0
// mockDate offsets the mock trip's start by `days` (YYYY-MM-DD).
function mockDate(days: number): string {
  const d = new Date(MOCK_TRIP_START + 'T00:00:00')
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}
function mkTodo(partial: Partial<MockTodo>): MockTodo {
  todoSeq += 1
  return {
    id: `td-${todoSeq}`,
    trip_id: MOCK_CURRENT_TRIP_ID,
    title: '',
    note: '',
    due_date: null,
    done: false,
    position: todoSeq,
    created_at: nowIso(),
    updated_at: nowIso(),
    ...partial,
  }
}
const todos: MockTodo[] = [
  mkTodo({
    title: 'Book the tea ceremony',
    due_date: mockDate(-10),
    done: true,
    owner_id: 'mock-user',
  }),
  mkTodo({ title: 'Visa photos', due_date: mockDate(-8), done: true, owner_id: 'maria' }),
  mkTodo({
    title: 'Reserve the ryokan dinner',
    note: 'Ask for the kaiseki menu',
    due_date: mockDate(-1),
  }),
  mkTodo({ title: 'Buy the JR Pass', due_date: mockDate(6), owner_id: 'mock-user' }),
  mkTodo({ title: 'Print hotel confirmations', owner_id: 'maria' }),
]
// sortTodos mirrors the server: soonest deadline first, undated last.
function sortTodos(list: MockTodo[]): MockTodo[] {
  return [...list].sort((a, b) => {
    if (!a.due_date !== !b.due_date) return a.due_date ? -1 : 1
    if (a.due_date !== b.due_date) return (a.due_date ?? '') < (b.due_date ?? '') ? -1 : 1
    return a.position - b.position
  })
}

function resolveTodos(path: string, method: string, body: unknown): Response | null {
  const one = path.match(/\/trips\/[^/]+\/todos\/([^/]+)$/)
  if (one) {
    const idx = todos.findIndex((t) => t.id === one[1])
    if (method === 'PATCH') {
      if (idx < 0) return json({ error: { message: 'not found' } }, 404)
      todos[idx] = { ...todos[idx], ...(body as Partial<MockTodo>), updated_at: nowIso() }
      return json(todos[idx])
    }
    if (method === 'DELETE') {
      if (idx >= 0) todos.splice(idx, 1)
      return new Response(null, { status: 204 })
    }
  }
  if (/\/trips\/[^/]+\/todos$/.test(path)) {
    if (method === 'GET') return json(sortTodos(todos))
    if (method === 'POST') {
      const b = (body ?? {}) as Partial<MockTodo>
      const t = mkTodo({
        title: b.title ?? '',
        note: b.note ?? '',
        due_date: b.due_date || null,
        owner_id: b.owner_id ?? '',
      })
      todos.push(t)
      return json(t, 201)
    }
  }
  return null
}

function resolvePacking(path: string, method: string, body: unknown): Response | null {
  // Apply a template into a trip.
  if (/\/trips\/[^/]+\/packing\/apply-template$/.test(path) && method === 'POST') {
    const id = (body as { template_id?: string })?.template_id ?? ''
    const tmpl = packingTemplates.find((t) => t.id === id)
    const created: MockPackingItem[] = []
    if (tmpl) {
      for (const ti of tmpl.items) {
        const it = mkItem({
          category: ti.category,
          label: ti.label,
          quantity: ti.quantity,
          note: ti.note,
        })
        packingItems.push(it)
        created.push(it)
      }
    }
    return json(created, 201)
  }
  // Item update / delete.
  const itemMatch = path.match(/\/trips\/[^/]+\/packing\/([^/]+)$/)
  if (itemMatch) {
    const idx = packingItems.findIndex((it) => it.id === itemMatch[1])
    if (method === 'PATCH') {
      const b = (body ?? {}) as Partial<MockPackingItem>
      if (idx >= 0) {
        packingItems[idx] = { ...packingItems[idx], ...b, updated_at: nowIso() }
        return json(packingItems[idx])
      }
      return json({ error: { message: 'not found' } }, 404)
    }
    if (method === 'DELETE') {
      if (idx >= 0) packingItems.splice(idx, 1)
      return new Response(null, { status: 204 })
    }
  }
  // Item list / create.
  if (/\/trips\/[^/]+\/packing$/.test(path)) {
    if (method === 'GET') return json(packingItems)
    if (method === 'POST') {
      const b = (body ?? {}) as Partial<MockPackingItem>
      const it = mkItem({
        category: b.category ?? '',
        label: b.label ?? '',
        quantity: b.quantity && b.quantity > 0 ? b.quantity : 1,
        note: b.note ?? '',
        owner_id: b.owner_id ?? '',
      })
      packingItems.push(it)
      return json(it, 201)
    }
  }
  // Templates.
  if (path === '/packing/templates') {
    if (method === 'GET') return json(packingTemplates.map(templateMeta))
    if (method === 'POST') {
      const b = (body ?? {}) as { name?: string; from_trip_id?: string }
      const items = b.from_trip_id ? packingItems.map((it) => ({ ...it })) : []
      packingSeq += 1
      const tmpl: MockTemplate = {
        id: `tmpl-${packingSeq}`,
        name: b.name ?? 'Template',
        item_count: items.length,
        created_at: nowIso(),
        updated_at: nowIso(),
        items,
      }
      packingTemplates.unshift(tmpl)
      return json(templateMeta(tmpl), 201)
    }
  }
  const tmplMatch = path.match(/\/packing\/templates\/([^/]+)$/)
  if (tmplMatch) {
    const idx = packingTemplates.findIndex((t) => t.id === tmplMatch[1])
    if (method === 'GET') {
      if (idx >= 0) return json(packingTemplates[idx])
      return json({ error: { message: 'not found' } }, 404)
    }
    if (method === 'DELETE') {
      if (idx >= 0) packingTemplates.splice(idx, 1)
      return new Response(null, { status: 204 })
    }
  }
  return null
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Packages (one price covering several days) in local dev.
type MockPackage = Record<string, unknown> & {
  id: string
  stay_ids: string[]
  plan_item_ids: string[]
}
const mockPackages: MockPackage[] = []
let pkgSeq = 0
function resolvePackages(path: string, method: string, body: unknown): Response | null {
  const one = path.match(/\/trips\/[^/]+\/packages\/([^/]+)$/)
  if (one) {
    const i = mockPackages.findIndex((p) => p.id === one[1])
    if (method === 'PATCH') {
      if (i < 0) return json({ error: { message: 'not found' } }, 404)
      mockPackages[i] = { ...mockPackages[i], ...(body as object), updated_at: nowIso() }
      return json(mockPackages[i])
    }
    if (method === 'DELETE') {
      if (i >= 0) mockPackages.splice(i, 1)
      return new Response(null, { status: 204 })
    }
  }
  if (/\/trips\/[^/]+\/packages$/.test(path)) {
    if (method === 'GET') return json(mockPackages)
    if (method === 'POST') {
      pkgSeq += 1
      const b = (body ?? {}) as Record<string, unknown>
      const p: MockPackage = {
        provider: '',
        link: '',
        category: 'Other',
        paid_amount: b.total_cost ?? 0,
        balance_due: null,
        includes: [],
        ...b,
        id: `pkg-${pkgSeq}`,
        trip_id: MOCK_CURRENT_TRIP_ID,
        stay_ids: (b.stay_ids as string[]) ?? [],
        plan_item_ids: (b.plan_item_ids as string[]) ?? [],
        created_at: nowIso(),
        updated_at: nowIso(),
      }
      mockPackages.push(p)
      return json(p, 201)
    }
  }
  return null
}

// rollupWithPackages adds the mock packages to their category, like the
// backend does: paid as spent, the rest as estimated.
function rollupWithPackages() {
  const r = structuredClone(budgetRollup) as typeof budgetRollup & {
    by_category: Record<string, number>
    estimated_by_category?: Record<string, number>
    estimated_trip_total?: number
  }
  r.estimated_by_category = { ...(r.estimated_by_category ?? {}) }
  for (const p of mockPackages) {
    const total = Number(p.total_cost ?? 0)
    const paid = Math.min(Number(p.paid_amount ?? 0), total)
    const cat = String(p.category ?? 'Other')
    r.trip_total += paid
    r.by_category[cat] = (r.by_category[cat] ?? 0) + paid
    r.estimated_trip_total = (r.estimated_trip_total ?? 0) + total - paid
    r.estimated_by_category[cat] = (r.estimated_by_category[cat] ?? 0) + total - paid
  }
  return r
}

// Custom day titles set in local dev (PATCH /trips/:id/days/:date).
const dayTitles = new Map<string, string>()

// route handlers, in priority order. Each entry: [RegExp, handler].
function resolve(path: string, method: string, search: string, body: unknown): Response | null {
  // /me — auth probe
  if (path === '/me') return json(profile)

  // Packages (stateful in-memory mock).
  if (path.includes('/packages')) {
    const res = resolvePackages(path, method, body)
    if (res) return res
  }

  // Trip to-dos (stateful in-memory mock).
  if (path.includes('/todos')) {
    const res = resolveTodos(path, method, body)
    if (res) return res
  }

  // Translation: a pretend translator that tags each text with the language,
  // so the "Read in…" switch can be driven without the real service.
  if (path === '/translate' && method === 'POST') {
    const { texts = [], target = 'en' } = (body ?? {}) as { texts?: string[]; target?: string }
    return json({
      translations: texts.map((t) => ({
        text: t.trim() === '' ? '' : `[${target}] ${t}`,
        source: t.trim() === '' ? '' : target === 'pt' ? 'en' : 'pt',
      })),
    })
  }

  // Packing list + templates (stateful in-memory mock).
  if (path.includes('/packing') || path.startsWith('/packing/')) {
    const res = resolvePacking(path, method, body)
    if (res) return res
  }
  if (path === '/trips' && method === 'GET') return null // handled by fetchTrips' own mock branch

  // Single-location geocode proxy — powers the location field's live feedback.
  // Mimics a real geocoder: resolves anything with letters, 404s on gibberish
  // (no alphabetic characters) so the "couldn't place this" path is exercisable.
  if (path === '/geo/geocode') {
    const loc = new URLSearchParams(search).get('location') ?? ''
    if (!/[a-z]/i.test(loc)) return json({ error: 'location not found' }, 404)
    return json({ lat: 35.0116, lng: 135.7681 })
  }

  // Place autocomplete — returns a few plausible predictions built from the
  // typed input so the suggestions dropdown is exercisable in local dev.
  if (path === '/geo/autocomplete') {
    const input = (new URLSearchParams(search).get('input') ?? '').trim()
    if (input.length < 3) return json({ suggestions: [] })
    const suggestions = [
      { description: `${input}, Kyoto, Japan`, place_id: `mock-${input}-1` },
      { description: `${input} Station, Osaka, Japan`, place_id: `mock-${input}-2` },
      { description: `${input}, Tokyo, Japan`, place_id: `mock-${input}-3` },
    ]
    return json({ suggestions })
  }

  // Day route geo proxy. Return one waypoint per non-empty input location, spread
  // deterministically around Kyoto, so waypoints line up positionally with the
  // located points the caller sent (including a transport leg's two ends).
  if (path === '/geo/day-route') {
    const locations = Array.isArray((body as { locations?: unknown })?.locations)
      ? ((body as { locations: string[] }).locations ?? [])
      : []
    const waypoints = locations
      .filter((l) => l && l.trim() !== '')
      .map((loc) => {
        let h = 0
        for (let i = 0; i < loc.length; i++) h = (h * 31 + loc.charCodeAt(i)) | 0
        const lat = 34.98 + ((h % 60) / 60) * 0.06
        const lng = 135.74 + (((h >> 6) % 60) / 60) * 0.08
        return { lat, lng }
      })
    return json({ waypoints })
  }

  // Journal: Together or Each person
  if (/^\/trips\/[^/]+\/journal\/settings$/.test(path)) {
    if (method === 'PUT') {
      mockJournal.mode = (body as { mode?: string })?.mode === 'each' ? 'each' : 'together'
      localStorage.setItem('mock-journal-mode', mockJournal.mode)
    }
    return json(journalSettingsBody())
  }
  if (/^\/trips\/[^/]+\/journal\/privacy$/.test(path) && method === 'PUT') {
    mockJournal.private = !!(body as { private?: boolean })?.private
    mockJournal.private_users = mockJournal.private ? ['mock-user'] : []
    return json(journalSettingsBody())
  }
  // Prep: Together or Each person
  if (/^\/trips\/[^/]+\/prep\/settings$/.test(path)) {
    if (method === 'PUT') {
      mockPrep.mode = (body as { mode?: string })?.mode === 'each' ? 'each' : 'together'
      localStorage.setItem('mock-prep-mode', mockPrep.mode)
    }
    return json(mockPrep)
  }
  if (/^\/trips\/[^/]+\/prep\/privacy$/.test(path) && method === 'PUT') {
    mockPrep.private = !!(body as { private?: boolean })?.private
    mockPrep.private_users = mockPrep.private ? ['mock-user'] : []
    return json(mockPrep)
  }
  const others = path.match(/^\/trips\/[^/]+\/days\/([^/]+)\/journal\/others$/)
  if (others) return json(othersFor(others[1]))

  // /trips/:id/days/:date/journal/photos
  if (/\/trips\/[^/]+\/days\/[^/]+\/journal\/photos/.test(path)) {
    if (method === 'GET') return json([])
    return json({}, 200)
  }
  // /trips/:id/days/:date/journal
  if (/\/trips\/[^/]+\/days\/[^/]+\/journal$/.test(path)) {
    return json(journalEntry)
  }
  // /trips/:id/days/:date  (day fetch)
  const dayMatch = path.match(/^\/trips\/[^/]+\/days\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/)
  if (dayMatch) {
    const date = dayMatch[1]
    if (method === 'PATCH') {
      const title = String((body as { title?: string })?.title ?? '').trim()
      dayTitles.set(date, title)
      return json({ id: `day-${date}`, trip_id: MOCK_CURRENT_TRIP_ID, date, index: 0, title })
    }
    const offset = dayOffset(date)
    const day = offset === 3 ? richKyotoDay(date) : calmDay(date, offset)
    return json({ ...day, title: dayTitles.get(date) ?? '' })
  }
  // backlog
  if (/\/plan-items\/backlog$/.test(path)) return json({ items: [] })
  // plan-item create — echo the input back as the new item (id from the client
  // upsert id when given) so the backlog/day reflect it with its real fields.
  if (/\/plan-items$/.test(path) && method === 'POST') {
    const b = (body ?? {}) as Record<string, unknown>
    return json(
      {
        id: (b.id as string) ?? `pi-${Math.random().toString(36).slice(2, 9)}`,
        trip_id: MOCK_CURRENT_TRIP_ID,
        kind: 'activity',
        sort_order: 0,
        status: b.day_id ? 'planned' : 'idea',
        ...b,
      },
      201,
    )
  }
  // plan-item update — echo the patched fields back onto the item id in the path
  // so an edit (day or backlog) reflects its new values. Excludes the /backlog
  // list read and the /status, /promote, /demote sub-routes (extra path segment).
  const planItemPatch = path.match(/\/plan-items\/([^/]+)$/)
  if (planItemPatch && method === 'PATCH') {
    const b = (body ?? {}) as Record<string, unknown>
    return json({
      id: planItemPatch[1],
      trip_id: MOCK_CURRENT_TRIP_ID,
      kind: 'activity',
      sort_order: 0,
      status: b.day_id ? 'planned' : 'idea',
      ...b,
    })
  }
  // budget rollup
  if (/\/budget\/rollup$/.test(path)) return json(rollupWithPackages())
  // budget lines (writes)
  if (/\/budget-lines$/.test(path))
    return json({
      id: 'bl',
      trip_id: MOCK_CURRENT_TRIP_ID,
      day_id: null,
      category: 'food',
      planned_amount: 0,
      actual_amount: 0,
    })
  // Money: Together or Each person — a canned split for checking the screens.
  if (/^\/trips\/[^/]+\/money\/settings$/.test(path)) {
    if (method === 'PUT') {
      const b = body as { mode?: string; budget_for?: string; existing_for?: string }
      mockMoney.mode = b?.mode === 'each' ? 'each' : 'together'
      localStorage.setItem('mock-money-mode', mockMoney.mode)
      if (b?.budget_for !== undefined) {
        mockMoney.budgetFor = b.budget_for
        localStorage.setItem('mock-money-budget-for', b.budget_for)
      }
    }
    return json({
      mode: mockMoney.mode,
      private: false,
      private_users: [],
      budget_for: mockMoney.budgetFor,
    })
  }
  if (/^\/trips\/[^/]+\/money\/privacy$/.test(path) && method === 'PUT') {
    return json({
      mode: mockMoney.mode,
      private: !!(body as { private?: boolean })?.private,
      private_users: [],
    })
  }
  if (/^\/trips\/[^/]+\/money\/owners$/.test(path) && method === 'PUT') {
    const b = body as { kind: string; id: string; paid_by: string; for_user: string }
    mockMoney.owners[`${b.kind}/${b.id}`] = { paid_by: b.paid_by, for_user: b.for_user }
    return json(b)
  }
  if (/^\/trips\/[^/]+\/money\/settlements$/.test(path) && method === 'POST') {
    const b = body as { from: string; to: string; amount: number }
    const st = { id: 'st-' + (mockMoney.settlements.length + 1), created_at: nowIso(), ...b }
    mockMoney.settlements.push(st)
    return json(st, 201)
  }
  if (/^\/trips\/[^/]+\/money$/.test(path) && method === 'GET') return json(mockMoneySplit())

  // cost entries (ad-hoc expenses) — list, plus echo create/update (M12.2 S4).
  if (/\/cost-entries$/.test(path)) {
    if (method === 'GET')
      return json({
        entries: [
          {
            id: 'ce-1',
            trip_id: MOCK_CURRENT_TRIP_ID,
            day_id: '',
            plan_item_id: '',
            category: 'Food',
            amount: 6.5,
            note: 'Street takoyaki',
            created_at: new Date().toISOString(),
          },
          {
            id: 'ce-2',
            trip_id: MOCK_CURRENT_TRIP_ID,
            day_id: DAY4_ID,
            plan_item_id: '',
            category: 'Other',
            amount: 2,
            note: 'Bottle of water',
            created_at: new Date().toISOString(),
          },
        ],
      })
    if (method === 'POST') {
      const b = (body ?? {}) as Record<string, unknown>
      return json(
        {
          id: 'ce-new',
          trip_id: MOCK_CURRENT_TRIP_ID,
          plan_item_id: '',
          created_at: new Date().toISOString(),
          ...b,
        },
        201,
      )
    }
  }
  const costEntryMatch = path.match(/\/cost-entries\/([^/]+)$/)
  if (costEntryMatch && method === 'PATCH') {
    const b = (body ?? {}) as Record<string, unknown>
    return json({ id: costEntryMatch[1], trip_id: MOCK_CURRENT_TRIP_ID, plan_item_id: '', ...b })
  }

  // stays (create/update) — echo the request body so the paid toggle, cost, and
  // other edits reflect immediately in the preview (M12.2).
  const stayMatch = path.match(/\/stays(?:\/([^/]+))?$/)
  if (stayMatch && (method === 'POST' || method === 'PATCH')) {
    const b = (body ?? {}) as Record<string, unknown>
    return json(
      { id: stayMatch[1] ?? b.id ?? 'stay-new', trip_id: MOCK_CURRENT_TRIP_ID, ...b },
      method === 'POST' ? 201 : 200,
    )
  }
  // sharing
  if (/\/memberships$/.test(path)) return json(sharingMembers)
  if (/\/invitations$/.test(path)) return json(sharingInvites)
  if (/\/usage$/.test(path)) return json(usage)

  // admin backoffice (M08.5) — stats + list users/trips + (de/re)activate.
  if (path === '/readyz' && method === 'GET')
    return json({ status: 'ready', checks: { database: 'ok' } })
  if (path === '/admin/stats' && method === 'GET') return json(adminStats)
  if (path === '/admin/activity' && method === 'GET') return json({ events: adminActivity })
  if (path === '/admin/users' && method === 'GET') return json(adminUsers)
  if (path === '/admin/trips' && method === 'GET') return json(adminTrips)
  if (/\/admin\/users\/[^/]+\/deactivate$/.test(path)) return json({ status: 'deactivated' })
  if (/\/admin\/users\/[^/]+\/reactivate$/.test(path)) return json({ status: 'reactivated' })

  // Default: empty OK so writes don't error.
  return json({}, 200)
}

// People notes in local dev: a couple to look at, plus whatever is written in
// the guest screen (kept in memory; drawings as object URLs).
const mockPeople: Record<string, unknown>[] = [
  {
    id: 'mock-person-1',
    trip_id: MOCK_CURRENT_TRIP_ID,
    day_id: DAY4_ID,
    body: 'Come back in spring for the cherry blossoms on the Philosopher’s Path!',
    author_name: 'Aiko',
    author_from: 'Kyoto',
    drawing_url: '',
    created_at: '2026-04-04T10:00:00Z',
  },
  {
    id: 'mock-person-2',
    trip_id: MOCK_CURRENT_TRIP_ID,
    day_id: DAY4_ID,
    body: 'Best ramen of my life, thanks for the tip about Ichiran.',
    author_name: 'Tom',
    author_from: 'Bristol, UK',
    drawing_url: '',
    collected_by: 'maria',
    created_at: '2026-04-04T11:00:00Z',
  },
]

// resolvePeople handles the People routes, which take multipart form data.
function resolvePeople(path: string, method: string, body: BodyInit | null | undefined) {
  if (/^\/trips\/[^/]+\/people$/.test(path) && method === 'GET') return json(mockPeople)
  const create = path.match(/^\/trips\/([^/]+)\/days\/([^/]+)\/people$/)
  if (create && method === 'POST' && body instanceof FormData) {
    const id = String(body.get('id') ?? crypto.randomUUID())
    const existing = mockPeople.find((n) => n.id === id)
    if (existing) return json(existing)
    const drawing = body.get('drawing')
    const note = {
      id,
      trip_id: create[1],
      day_id: create[2],
      body: String(body.get('body') ?? ''),
      author_name: String(body.get('name') ?? ''),
      author_from: String(body.get('from') ?? ''),
      drawing_url: drawing instanceof Blob ? URL.createObjectURL(drawing) : '',
      created_at: new Date().toISOString(),
    }
    mockPeople.push(note)
    return json(note, 201)
  }
  const del = path.match(/^\/trips\/[^/]+\/people\/([^/]+)$/)
  if (del && method === 'DELETE') {
    const i = mockPeople.findIndex((n) => n.id === del[1])
    if (i < 0) return json({}, 404)
    mockPeople.splice(i, 1)
    return new Response(null, { status: 204 })
  }
  return null
}

export function installDevMock() {
  const realFetch = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    try {
      const u = new URL(url, window.location.origin)
      // Only intercept API calls (anything that isn't a same-origin asset).
      const isApi =
        u.pathname.startsWith('/me') ||
        u.pathname.startsWith('/trips') ||
        u.pathname.startsWith('/invitations') ||
        u.pathname.startsWith('/admin') ||
        u.pathname.startsWith('/readyz') ||
        u.pathname.startsWith('/packing') ||
        u.pathname.startsWith('/geo') ||
        u.pathname === '/translate'
      if (isApi) {
        let body: unknown = undefined
        if (typeof init?.body === 'string') {
          try {
            body = JSON.parse(init.body)
          } catch {
            body = undefined
          }
        }
        const people = resolvePeople(u.pathname, method, init?.body)
        if (people) return people
        const res = resolve(u.pathname, method, u.search, body)
        if (res) return res
        if (u.pathname === '/trips') return realFetch(input as RequestInfo, init)
        return json({}, 200)
      }
    } catch {
      // fall through to real fetch
    }
    return realFetch(input as RequestInfo, init)
  }
  console.info('[dev-mock] API mock installed (VITE_USE_MOCK_TRIPS=true)')
}
