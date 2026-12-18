import type { JournalPerson } from './journalPeople'

// JournalMark is a person's coloured initial: on their photos, People notes and
// the label of their part of a day.
export function JournalMark({
  person,
  className = '',
}: {
  person: JournalPerson
  className?: string
}) {
  return (
    <span
      className={`jp-avatar ${className}`}
      style={{ background: person.color }}
      aria-hidden="true"
    >
      {person.initial}
    </span>
  )
}
