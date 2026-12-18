import { JournalMark } from '../journal/JournalMark'
import type { PrepPeople } from './prepPeople'

// ForPicker chooses whose list something goes on: yours, Shared, or someone
// else's (they'll see it on their list).
export function ForPicker({
  pp,
  value,
  onChange,
  label,
}: {
  pp: PrepPeople
  value: string
  onChange: (owner: string) => void
  label: string
}) {
  const mine = pp.lists.filter((p) => p.isMe)
  const shared = pp.lists.filter((p) => p.id === '')
  const others = pp.lists.filter((p) => !p.isMe && p.id !== '')
  const id = `for-${label.replace(/\W+/g, '-').toLowerCase()}`
  return (
    <div className="prep-for">
      <span className="fg-label" id={id}>
        {label}
      </span>
      <div className="segmented" role="radiogroup" aria-labelledby={id}>
        {[...mine, ...shared, ...others].map((p) => (
          <button
            key={p.id || 'shared'}
            type="button"
            role="radio"
            aria-checked={value === p.id}
            className={value === p.id ? 'segmented-btn segmented-btn--active' : 'segmented-btn'}
            onClick={() => onChange(p.id)}
          >
            <JournalMark person={p} />
            {p.name}
          </button>
        ))}
      </div>
    </div>
  )
}
