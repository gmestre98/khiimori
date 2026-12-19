import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode } from 'react'
import { IDBFactory } from 'fake-indexeddb'
import { MoneyEach } from './MoneyEach'
import { useMoneyPeople, useTripMoney } from './moneyPeople'
import { KeepItCard } from '../journal/KeepItCard'
import { AuthContext, type AuthContextValue } from '../auth/AuthContext'
import * as api from '../lib/api'
import type { TripMoney } from '../lib/api'

// Money kept each between you (me) and Maria.

vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof api>()
  return {
    ...orig,
    fetchMoneySettings: vi.fn(),
    setMoneyMode: vi.fn(),
    setMoneyPrivate: vi.fn(),
    fetchTripMoney: vi.fn(),
    setCostOwner: vi.fn(),
    addSettlement: vi.fn(),
    fetchSharingData: vi.fn(),
    fetchJournalSettings: vi.fn(),
    fetchPrepSettings: vi.fn(),
  }
})

const EACH = { mode: 'each' as const, private: false, private_users: [], budget_for: '' }

const MONEY: TripMoney = {
  ...EACH,
  writers: ['me', 'maria'],
  items: [
    {
      kind: 'expense',
      id: 'e1',
      label: 'Ryokan dinner',
      category: 'Food',
      day_id: '',
      amount: 86,
      happened: true,
      paid_by: 'me',
      for_user: '',
    },
    {
      kind: 'stay',
      id: 's1',
      label: 'Kyoto ryokan',
      category: 'Stays',
      day_id: '',
      amount: 320,
      happened: false,
      paid_by: '',
      for_user: '',
    },
  ],
  people: [
    {
      user_id: 'me',
      share: 203,
      paid: 86,
      budget: 900,
      share_by_category: { Food: 43, Stays: 160 },
      budget_by_category: {},
    },
    {
      user_id: 'maria',
      share: 203,
      paid: 0,
      budget: 900,
      share_by_category: { Food: 43, Stays: 160 },
      budget_by_category: {},
    },
  ],
  balances: [{ from: 'maria', to: 'me', amount: 43 }],
  settlements: [],
}

function signedIn(children: ReactNode, role: api.TripRole = 'owner') {
  vi.mocked(api.fetchSharingData).mockResolvedValue({
    members: [
      { id: 'm1', trip_id: 'trip-1', user_id: 'me', role, name: 'Gonçalo M' },
      { id: 'm2', trip_id: 'trip-1', user_id: 'maria', role: 'editor', name: 'Maria Silva' },
    ],
    invitations: [],
  })
  const auth = { user: { id: 'me', name: 'Gonçalo M' } } as unknown as AuthContextValue
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>
}

function Page() {
  const mp = useMoneyPeople('trip-1')
  const money = useTripMoney('trip-1', mp.each)
  const [who, setWho] = useState<string | null>(null)
  return (
    <MoneyEach
      tripId="trip-1"
      mp={mp}
      money={money}
      budgetTotal={1800}
      budgetForCategory={(c) => (c === 'Food' ? 200 : c === 'Stays' ? 700 : 0)}
      who={who}
      onWho={setWho}
    />
  )
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  vi.clearAllMocks()
  vi.mocked(api.fetchMoneySettings).mockResolvedValue(EACH)
  vi.mocked(api.fetchTripMoney).mockResolvedValue(MONEY)
  vi.mocked(api.fetchJournalSettings).mockResolvedValue(api.DEFAULT_JOURNAL_SETTINGS)
  vi.mocked(api.fetchPrepSettings).mockResolvedValue(api.DEFAULT_PREP_SETTINGS)
})
afterEach(cleanup)

describe('Money kept each', () => {
  it('shows who owes whom and settles up', async () => {
    const user = userEvent.setup()
    vi.mocked(api.addSettlement).mockResolvedValue({
      id: 'st1',
      from: 'maria',
      to: 'me',
      amount: 43,
      created_at: '',
    })
    render(signedIn(<Page />))
    const owes = await screen.findByRole('region', { name: 'Who owes whom' })
    expect(await within(owes).findByText(/Maria owes you/)).toBeInTheDocument()
    expect(screen.getByText('Your share')).toBeInTheDocument()
    expect(screen.getByText('Maria’s share')).toBeInTheDocument()

    await user.click(within(owes).getByRole('button', { name: 'Settle up' }))
    const sheet = screen.getByRole('dialog')
    expect(within(sheet).getByLabelText('Amount (EUR)')).toHaveValue(43)
    vi.mocked(api.fetchTripMoney).mockResolvedValue({ ...MONEY, balances: [] })
    await user.click(within(sheet).getByRole('button', { name: 'Mark as paid back' }))
    expect(api.addSettlement).toHaveBeenCalledWith('trip-1', {
      from: 'maria',
      to: 'me',
      amount: 43,
    })
    await waitFor(() => expect(screen.getByText(/All even/)).toBeInTheDocument())
  })

  it('says who paid a cost and whom it was for', async () => {
    const user = userEvent.setup()
    vi.mocked(api.setCostOwner).mockResolvedValue({})
    render(signedIn(<Page />))
    await user.click(await screen.findByRole('button', { name: /Kyoto ryokan.*who paid\?/ }))
    const sheet = screen.getByRole('dialog')
    await user.click(within(sheet).getByRole('radio', { name: 'Maria' }))
    await user.click(within(sheet).getByRole('radio', { name: /Just me/ }))
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    expect(api.setCostOwner).toHaveBeenCalledWith('trip-1', {
      kind: 'stay',
      id: 's1',
      paid_by: 'maria',
      for_user: 'me',
    })
  })

  it('shows one person’s share, what they paid and their budget', async () => {
    const user = userEvent.setup()
    render(signedIn(<Page />))
    const chips = await screen.findByRole('group', { name: 'Whose money' })
    await waitFor(() =>
      expect(within(chips).getByRole('button', { name: /You/ })).toBeInTheDocument(),
    )
    await user.click(within(chips).getByRole('button', { name: /You/ }))
    const stats = screen.getByLabelText('Your money')
    expect(stats).toHaveTextContent('Your share€203')
    expect(stats).toHaveTextContent('You paid€86')
    expect(stats).toHaveTextContent('Your budget€900')
    expect(screen.getByRole('progressbar', { name: 'Food: €43 of €100' })).toBeInTheDocument()
  })
})

describe('How you keep it: Money', () => {
  it('lets the owner keep money each, and anyone keep their spending private', async () => {
    const user = userEvent.setup()
    vi.mocked(api.fetchMoneySettings).mockResolvedValue({ ...EACH, mode: 'together' })
    vi.mocked(api.setMoneyMode).mockResolvedValue(EACH)
    vi.mocked(api.setMoneyPrivate).mockResolvedValue({ ...EACH, private: true })
    render(signedIn(<KeepItCard tripId="trip-1" />))
    const money = await screen.findByRole('radiogroup', { name: 'Money' })
    const each = within(money).getByRole('radio', { name: 'Each person' })
    await waitFor(() => expect(each).toBeEnabled())
    await user.click(each)
    const sheet = screen.getByRole('dialog')
    // Whose what's so far is, and whose the budget is.
    const soFar = within(sheet).getByRole('radiogroup', { name: 'What’s booked and spent so far' })
    expect(within(soFar).getByRole('radio', { name: 'Split equally' })).toBeChecked()
    await user.click(within(soFar).getByRole('radio', { name: 'All mine' }))
    const budget = within(sheet).getByRole('radiogroup', { name: 'The budget' })
    expect(within(budget).getByRole('radio', { name: 'Split evenly' })).toBeChecked()
    vi.mocked(api.fetchMoneySettings).mockResolvedValue(EACH)
    await user.click(within(sheet).getByRole('button', { name: 'Switch to each person' }))
    expect(api.setMoneyMode).toHaveBeenCalledWith('trip-1', 'each', {
      existing_for: 'me',
      budget_for: '',
    })
    const toggle = await screen.findByRole('switch', { name: 'Others can see my spending' })
    vi.mocked(api.fetchMoneySettings).mockResolvedValue({ ...EACH, private: true })
    await user.click(toggle)
    expect(api.setMoneyPrivate).toHaveBeenCalledWith('trip-1', true)

    // The budget can go all to one person later too.
    const later = await screen.findByRole('radiogroup', { name: 'Budget' })
    vi.mocked(api.setMoneyMode).mockResolvedValue({ ...EACH, budget_for: 'maria' })
    vi.mocked(api.fetchMoneySettings).mockResolvedValue({ ...EACH, budget_for: 'maria' })
    await user.click(within(later).getByRole('radio', { name: /All Maria/ }))
    expect(api.setMoneyMode).toHaveBeenLastCalledWith('trip-1', 'each', { budget_for: 'maria' })
    await waitFor(() =>
      expect(within(later).getByRole('radio', { name: /All Maria/ })).toBeChecked(),
    )
  })
})
