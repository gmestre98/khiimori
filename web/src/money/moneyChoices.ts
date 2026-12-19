import type { JournalPerson } from '../journal/journalPeople'
import type { MoneyPeople } from './moneyPeople'

export interface Choice {
  id: string
  label: string
  person?: JournalPerson
}

// paidByChoices / forChoices: the options for who paid a cost and whom for.
export function paidByChoices(mp: MoneyPeople, withNotYet: boolean): Choice[] {
  return [
    ...mp.writers.map((p) => ({ id: p.id, label: p.name, person: p })),
    ...(withNotYet ? [{ id: '', label: 'Not yet' }] : []),
  ]
}
export function forChoices(mp: MoneyPeople): Choice[] {
  return [
    { id: '', label: 'Split equally', person: mp.person('') },
    ...mp.writers.map((p) => ({
      id: p.id,
      label: p.isMe ? 'Just me' : `Just ${p.name}`,
      person: p,
    })),
  ]
}

// wholeChoices: split equally, or all one person's ("All mine", "All Maria's").
export function wholeChoices(mp: MoneyPeople, split: string): Choice[] {
  return [
    { id: '', label: split, person: mp.person('') },
    ...mp.writers.map((p) => ({
      id: p.id,
      label: p.isMe ? 'All mine' : `All ${p.name}’s`,
      person: p,
    })),
  ]
}

// splitLabel says whom a cost was for.
export function splitLabel(mp: MoneyPeople, forUser: string): string {
  if (!forUser) return 'split equally'
  const p = mp.person(forUser)
  return p.isMe ? 'just you' : `just ${p.name}`
}
