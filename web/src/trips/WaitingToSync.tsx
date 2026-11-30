import { useEffect, useMemo, useState } from 'react'
import { Button, Sheet } from '../components/ui'
import { remove } from '../lib/mutationQueue'
import { replayQueue } from '../lib/replayQueue'
import { describeQueued, keptAgo, type QueuedLine } from './syncQueue'
import type { QueuedMutation } from '../lib/mutationQueue'

// WaitingToSync lists every change to this trip still kept on the phone (diary
// text, photos, plan edits…), oldest first. They upload on their own when the
// connection works; "Sync now" tries straight away, and a stuck change can be
// discarded (asked first).
export function WaitingToSync({
  open,
  onClose,
  items,
  onChanged,
  dayLabel,
}: {
  open: boolean
  onClose: () => void
  items: QueuedMutation[]
  onChanged: () => void
  dayLabel: (dayId: string) => string | null
}) {
  const [syncing, setSyncing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const lines = useMemo(() => items.map((m) => describeQueued(m, dayLabel)), [items, dayLabel])

  async function syncNow() {
    setSyncing(true)
    setMessage(null)
    try {
      await replayQueue()
      setMessage('Synced.')
    } catch {
      setMessage('Couldn’t reach the server. The app keeps trying on its own.')
    } finally {
      setSyncing(false)
      onChanged()
    }
  }

  async function discard(id: string) {
    await remove(id)
    setConfirmId(null)
    onChanged()
  }

  return (
    <Sheet open={open} onClose={onClose} title="Waiting to sync">
      <div className="sync-list">
        <h2 className="sync-list-title">Waiting to sync</h2>
        {lines.length === 0 ? (
          <p className="sync-list-empty">Everything is synced. Nothing is waiting on this phone.</p>
        ) : (
          <>
            <p className="sync-list-intro">
              {lines.length} {lines.length === 1 ? 'change is' : 'changes are'} kept on this phone.
              They upload on their own once there’s a connection.
            </p>
            <div className="sync-list-actions">
              <Button
                variant="primary"
                onClick={() => void syncNow()}
                disabled={syncing || !navigator.onLine}
              >
                {syncing ? 'Syncing…' : 'Sync now'}
              </Button>
              {!navigator.onLine && <span className="sync-list-offline">You’re offline</span>}
            </div>
            <ul className="sync-list-items" aria-label="Changes waiting to sync">
              {lines.map((l) => (
                <SyncRow
                  key={l.id}
                  line={l}
                  confirming={confirmId === l.id}
                  onAskDiscard={() => setConfirmId(l.id)}
                  onCancel={() => setConfirmId(null)}
                  onDiscard={() => void discard(l.id)}
                />
              ))}
            </ul>
          </>
        )}
        {message && (
          <p role="status" className="sync-list-message">
            {message}
          </p>
        )}
      </div>
    </Sheet>
  )
}

function SyncRow({
  line,
  confirming,
  onAskDiscard,
  onCancel,
  onDiscard,
}: {
  line: QueuedLine
  confirming: boolean
  onAskDiscard: () => void
  onCancel: () => void
  onDiscard: () => void
}) {
  const thumb = useMemo(
    () =>
      line.file && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(line.file)
        : null,
    [line.file],
  )
  useEffect(
    () => () => {
      if (thumb) URL.revokeObjectURL(thumb)
    },
    [thumb],
  )

  return (
    <li className="sync-row">
      {thumb ? (
        <img src={thumb} alt="" className="sync-row-thumb" />
      ) : (
        <span className="sync-row-area">{line.area}</span>
      )}
      <div className="sync-row-main">
        <div className="sync-row-text">
          {thumb && <span className="sync-row-area sync-row-area--inline">{line.area}</span>}
          {line.text}
        </div>
        {line.detail && <div className="sync-row-detail">{line.detail}</div>}
        <div className="sync-row-when">Kept {keptAgo(line.enqueuedAt)}</div>
        {confirming && (
          <div className="sync-row-confirm" role="group" aria-label="Discard this change?">
            <span>Discard this change? It won’t reach the server.</span>
            <button type="button" className="sync-row-btn sync-row-btn--danger" onClick={onDiscard}>
              Discard
            </button>
            <button type="button" className="sync-row-btn" onClick={onCancel}>
              Keep
            </button>
          </div>
        )}
      </div>
      {!confirming && (
        <button
          type="button"
          className="sync-row-discard"
          aria-label={`Discard: ${line.area} ${line.text}`}
          onClick={onAskDiscard}
        >
          ✕
        </button>
      )}
    </li>
  )
}
