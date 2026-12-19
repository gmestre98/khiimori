import { useState } from 'react'
import {
  addSettlement,
  setCostOwner,
  BUDGET_CATEGORIES,
  type BalanceOwed,
  type MoneyItem,
  type TripMoney,
} from '../lib/api'
import { Sheet } from '../components/ui/Sheet'
import { JournalMark } from '../journal/JournalMark'
import { euro, euroWhole } from '../lib/format'
import { moneyChanged, type MoneyPeople } from './moneyPeople'
import { forChoices, paidByChoices, splitLabel, type Choice } from './moneyChoices'
import '../journal/journalPeople.css'
import './money.css'

// The Money tab with money kept each: chips pick everyone or one person.
// Everyone shows who owes whom (with Settle up), each person's share against
// their budget, and who paid each cost; a person shows their share, what they
// paid and their budget by category. The app only keeps the count — it never
// moves money.

// Choices is a row of radio buttons with a person's mark on each.
export function Choices({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: Choice[]
  value: string
  onChange: (id: string) => void
}) {
  const id = `choice-${label.replace(/\W+/g, '-').toLowerCase()}`
  return (
    <div className="prep-for">
      <span className="fg-label" id={id}>
        {label}
      </span>
      <div className="segmented" role="radiogroup" aria-labelledby={id}>
        {options.map((o) => (
          <button
            key={o.id || 'none'}
            type="button"
            role="radio"
            aria-checked={value === o.id}
            className={value === o.id ? 'segmented-btn segmented-btn--active' : 'segmented-btn'}
            onClick={() => onChange(o.id)}
          >
            {o.person && <JournalMark person={o.person} />}
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}

export function MoneyEach({
  tripId,
  mp,
  money,
  budgetTotal,
  budgetForCategory,
  who,
  onWho,
  summary,
}: {
  tripId: string
  // The trip's Booked / Spent / Budget, shown under the chips for everyone.
  summary?: React.ReactNode
  mp: MoneyPeople
  money: TripMoney | null
  // The trip's budget: each person's is a part of it (mp.budgetPart).
  budgetTotal: number
  budgetForCategory: (cat: string) => number
  who: string | null
  onWho: (who: string | null) => void
}) {
  const [settle, setSettle] = useState<BalanceOwed | null>(null)
  const [owner, setOwner] = useState<MoneyItem | null>(null)
  const people = money?.people ?? []
  const balances = money?.balances ?? []
  const items = money?.items ?? []

  return (
    <section className="money-each" aria-label="Money by person">
      {mp.visible.length > 1 && (
        <div className="jp-chips" role="group" aria-label="Whose money">
          <button
            type="button"
            className="jp-chip"
            aria-pressed={who === null}
            onClick={() => onWho(null)}
          >
            Everyone
          </button>
          {mp.visible.map((p) => (
            <button
              key={p.id}
              type="button"
              className="jp-chip jp-chip--person"
              aria-pressed={who === p.id}
              onClick={() => onWho(p.id)}
            >
              <JournalMark person={p} />
              {p.name}
            </button>
          ))}
        </div>
      )}

      {who === null ? (
        <>
          {summary}
          <section className="card money-card" aria-label="Who owes whom">
            <h2 className="eyebrow">Who owes whom</h2>
            {balances.length === 0 ? (
              <p className="money-even">
                {money ? 'All even — nobody owes anything.' : 'Working it out…'}
              </p>
            ) : (
              balances.map((b) => (
                <div key={`${b.from}-${b.to}`} className="money-owe">
                  <span className="money-owe-people" aria-hidden="true">
                    <JournalMark person={mp.person(b.from)} />→
                    <JournalMark person={mp.person(b.to)} />
                  </span>
                  <span className="money-owe-text">{oweText(mp, b)}</span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => setSettle(b)}
                  >
                    Settle up
                  </button>
                </div>
              ))
            )}
          </section>

          <section className="card money-card" aria-label="Each share">
            <h2 className="eyebrow">Each share · spent / budget</h2>
            {people.map((pm) => {
              const p = mp.person(pm.user_id)
              const budget = budgetTotal * mp.budgetPart(pm.user_id)
              const pct = budget > 0 ? Math.min(100, (pm.share / budget) * 100) : 0
              return (
                <div key={pm.user_id} className="money-share">
                  <div className="money-share-head">
                    <JournalMark person={p} />
                    <span className="money-share-name">
                      {p.isMe ? 'Your share' : `${p.name}’s share`}
                    </span>
                    <span className="money-share-fig">
                      {euroWhole(pm.share)} / {budget > 0 ? euroWhole(budget) : 'no budget'}
                    </span>
                  </div>
                  <div
                    className="fg-bar"
                    role="progressbar"
                    aria-label={`${p.isMe ? 'Your' : `${p.name}’s`} share: ${euroWhole(pm.share)}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(pct)}
                    style={{ '--jp-color': p.color } as React.CSSProperties}
                  >
                    <span style={{ width: `${pct}%`, background: p.color }} />
                  </div>
                </div>
              )
            })}
          </section>

          <WhoPaid items={items} mp={mp} onPick={setOwner} />
        </>
      ) : (
        <PersonMoneyView
          mp={mp}
          who={who}
          money={money}
          budgetTotal={budgetTotal}
          budgetForCategory={budgetForCategory}
        />
      )}

      <SettleSheet tripId={tripId} mp={mp} balance={settle} onClose={() => setSettle(null)} />
      <OwnerSheet tripId={tripId} mp={mp} item={owner} onClose={() => setOwner(null)} />
    </section>
  )
}

function oweText(mp: MoneyPeople, b: BalanceOwed): string {
  const from = mp.person(b.from)
  const to = mp.person(b.to)
  const amount = euro(b.amount)
  if (from.isMe) return `You owe ${to.name} ${amount}`
  if (to.isMe) return `${from.name} owes you ${amount}`
  return `${from.name} owes ${to.name} ${amount}`
}

function WhoPaid({
  items,
  mp,
  onPick,
}: {
  items: MoneyItem[]
  mp: MoneyPeople
  onPick: (it: MoneyItem) => void
}) {
  const [all, setAll] = useState(false)
  if (items.length === 0) return null
  // Not known yet first: those are the ones to fill in.
  const sorted = [...items].sort((a, b) => Number(!!a.paid_by) - Number(!!b.paid_by))
  const shown = all ? sorted : sorted.slice(0, 6)
  return (
    <section className="card money-card" aria-label="Who paid">
      <h2 className="eyebrow">Who paid</h2>
      <ul className="money-paid-list" role="list">
        {shown.map((it) => {
          const payer = it.paid_by ? mp.person(it.paid_by) : null
          return (
            <li key={`${it.kind}-${it.id}`}>
              <button
                type="button"
                className="money-paid"
                onClick={() => onPick(it)}
                aria-label={`${it.label}, ${euro(it.amount)}: ${payer ? `paid by ${payer.name}` : 'who paid?'}, ${splitLabel(mp, it.for_user)}`}
              >
                {payer ? (
                  <JournalMark person={payer} />
                ) : (
                  <span className="money-paid-unknown" aria-hidden="true">
                    ?
                  </span>
                )}
                <span className="money-paid-text">
                  <span className="money-paid-label">{it.label}</span>
                  <span className="money-paid-meta">
                    {it.category} · {payer ? `paid by ${payer.name}` : 'who paid?'} ·{' '}
                    {splitLabel(mp, it.for_user)}
                  </span>
                </span>
                <span className="money-paid-amount">{euro(it.amount)}</span>
              </button>
            </li>
          )
        })}
      </ul>
      {sorted.length > 6 && (
        <button type="button" className="jp-other-more" onClick={() => setAll((a) => !a)}>
          {all ? 'Show fewer' : `Show all ${sorted.length}`}
        </button>
      )}
    </section>
  )
}

function PersonMoneyView({
  mp,
  who,
  money,
  budgetTotal,
  budgetForCategory,
}: {
  mp: MoneyPeople
  who: string
  money: TripMoney | null
  budgetTotal: number
  budgetForCategory: (cat: string) => number
}) {
  const p = mp.person(who)
  const pm = money?.people.find((x) => x.user_id === who)
  const share = pm?.share ?? 0
  const paid = pm?.paid ?? 0
  const part = mp.budgetPart(who)
  const budget = budgetTotal * part
  const mine = p.isMe
  return (
    <>
      <div className="fg-stats money-stats" aria-label={mine ? 'Your money' : `${p.name}’s money`}>
        <div className="fg-stat">
          <span className="fg-stat-label">{mine ? 'Your share' : 'Share'}</span>
          <span className="fg-stat-value money-figure">{euroWhole(share)}</span>
        </div>
        <div className="fg-stat">
          <span className="fg-stat-label">{mine ? 'You paid' : 'Paid'}</span>
          <span className="fg-stat-value money-figure">{euroWhole(paid)}</span>
        </div>
        <div className={budget > 0 && share > budget ? 'fg-stat fg-stat--warn' : 'fg-stat'}>
          <span className="fg-stat-label">{mine ? 'Your budget' : 'Budget'}</span>
          <span className="fg-stat-value money-figure">{budget > 0 ? euroWhole(budget) : '—'}</span>
        </div>
      </div>
      <p className="money-rule">
        <b>{mine ? 'Your share' : 'Share'}</b> is what’s {mine ? 'yours' : `${p.name}’s`}: own costs
        plus a part of the shared ones. <b>{mine ? 'You paid' : 'Paid'}</b> is what left{' '}
        {mine ? 'your' : 'their'} wallet.{' '}
        {mp.budgetFor
          ? mp.budgetFor === who
            ? `The whole trip budget is ${mine ? 'yours' : `${p.name}’s`}.`
            : `The trip budget is all ${mp.person(mp.budgetFor).isMe ? 'yours' : `${mp.person(mp.budgetFor).name}’s`}.`
          : 'The budget is the trip’s, split evenly.'}
      </p>
      <section className="money-cats" aria-label="By category">
        <h2 className="fg-label fg-section-label">
          By category · {mine ? 'your' : `${p.name}’s`} share vs budget
        </h2>
        <ul className="money-cat-list">
          {BUDGET_CATEGORIES.map((cat) => {
            const s = pm?.share_by_category[cat] ?? 0
            const b = budgetForCategory(cat) * part
            if (s === 0 && b === 0) return null
            const pct = b > 0 ? Math.min(100, (s / b) * 100) : s > 0 ? 100 : 0
            const over = s > b && s > 0
            return (
              <li key={cat} className="money-cat">
                <div className="money-cat-head">
                  <span className="money-cat-name">{cat}</span>
                  <span className={over ? 'money-cat-fig money-cat-fig--over' : 'money-cat-fig'}>
                    {euroWhole(s)} / {b > 0 ? euroWhole(b) : 'no budget'}
                  </span>
                </div>
                <div
                  className={over ? 'fg-bar fg-bar--over' : 'fg-bar'}
                  role="progressbar"
                  aria-label={`${cat}: ${euroWhole(s)} of ${b > 0 ? euroWhole(b) : 'no budget'}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(pct)}
                >
                  <span style={{ width: `${pct}%` }} />
                </div>
              </li>
            )
          })}
        </ul>
      </section>
    </>
  )
}

function SettleSheet({
  tripId,
  mp,
  balance,
  onClose,
}: {
  tripId: string
  mp: MoneyPeople
  balance: BalanceOwed | null
  onClose: () => void
}) {
  const [amount, setAmount] = useState<{ key: string; value: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const key = balance ? `${balance.from}-${balance.to}-${balance.amount}` : ''
  const value = amount && amount.key === key ? amount.value : (balance?.amount.toFixed(2) ?? '')

  async function save() {
    if (!balance) return
    const v = parseFloat(value)
    if (!(v > 0)) {
      setError('Enter an amount above zero.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await addSettlement(tripId, { from: balance.from, to: balance.to, amount: v })
      moneyChanged(tripId)
      onClose()
    } catch {
      setError('Couldn’t save that. Paying back needs a connection.')
    } finally {
      setBusy(false)
    }
  }

  const from = balance ? mp.person(balance.from) : null
  const to = balance ? mp.person(balance.to) : null
  return (
    <Sheet open={balance !== null} onClose={onClose} title="Settle up">
      {balance && from && to && (
        <div className="keep-it-sheet">
          <h2 className="sheet-title">Settle up</h2>
          <div className="money-settle-hero">
            <JournalMark person={from} className="money-settle-mark" />
            <span className="money-settle-fig">
              <span className="money-figure">{euro(balance.amount)}</span>
              <span className="money-paid-meta">
                {from.name} → {to.name}
              </span>
            </span>
            <JournalMark person={to} className="money-settle-mark" />
          </div>
          <p>
            Paid each other back in cash or by transfer? Mark it here and the balance goes down. The
            app never moves money.
          </p>
          <label className="fg-label" htmlFor="settle-amount">
            Amount (EUR)
          </label>
          <input
            id="settle-amount"
            className="form-input"
            type="number"
            min="0"
            step="0.01"
            value={value}
            onChange={(e) => setAmount({ key, value: e.target.value })}
          />
          {error && (
            <p role="alert" className="fg-error">
              {error}
            </p>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Mark as paid back'}
          </button>
        </div>
      )}
    </Sheet>
  )
}

function OwnerSheet({
  tripId,
  mp,
  item,
  onClose,
}: {
  tripId: string
  mp: MoneyPeople
  item: MoneyItem | null
  onClose: () => void
}) {
  const [picked, setPicked] = useState<{ key: string; paid: string; forUser: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const key = item ? `${item.kind}-${item.id}` : ''
  const paid = picked && picked.key === key ? picked.paid : (item?.paid_by ?? '')
  const forUser = picked && picked.key === key ? picked.forUser : (item?.for_user ?? '')

  async function save() {
    if (!item) return
    setBusy(true)
    setError(null)
    try {
      await setCostOwner(tripId, { kind: item.kind, id: item.id, paid_by: paid, for_user: forUser })
      moneyChanged(tripId)
      onClose()
    } catch {
      setError('Couldn’t save that. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet open={item !== null} onClose={onClose} title="Who paid">
      {item && (
        <div className="keep-it-sheet">
          <h2 className="sheet-title">{item.label}</h2>
          <p className="money-paid-meta">
            {item.category} · {euro(item.amount)} · {item.happened ? 'spent' : 'booked'}
          </p>
          <Choices
            label="Paid by"
            options={paidByChoices(mp, true)}
            value={paid}
            onChange={(v) => setPicked({ key, paid: v, forUser })}
          />
          <Choices
            label="For"
            options={forChoices(mp)}
            value={forUser}
            onChange={(v) => setPicked({ key, paid, forUser: v })}
          />
          {error && (
            <p role="alert" className="fg-error">
              {error}
            </p>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      )}
    </Sheet>
  )
}
