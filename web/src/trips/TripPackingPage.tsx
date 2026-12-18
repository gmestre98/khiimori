import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  applyPackingTemplate,
  createPackingItem,
  createPackingTemplate,
  deletePackingItem,
  deletePackingTemplate,
  fetchPackingItems,
  fetchPackingTemplates,
  updatePackingItem,
  UnauthorizedError,
  type PackingItem,
  type PackingItemInput,
  type PackingTemplate,
} from '../lib/api'
import { Button, Input, ProgressBar, Sheet } from '../components/ui'
import { ConfirmModal } from '../components/ConfirmModal'
import { cacheKeys } from '../lib/cacheKeys'
import { readCache, writeCache } from '../lib/resourceCache'
import { isNetworkFailure, writeOrQueue } from '../lib/offlineWrite'
import { hasPending, type MutationKind } from '../lib/mutationQueue'
import { SYNCED_EVENT } from '../lib/replayQueue'
import type { PrepPeople } from '../prep/prepPeople'
import { ForPicker } from '../prep/ForPicker'
import { JournalMark } from '../journal/JournalMark'

const PACKING_KINDS: MutationKind[] = [
  'createPackingItem',
  'updatePackingItem',
  'deletePackingItem',
]

const UNCATEGORISED = 'Other'

// groupByCategory buckets items by their category (blank → "Other"), preserving
// each item's position order within a group and listing "Other" last.
function groupByCategory(items: PackingItem[]): { category: string; items: PackingItem[] }[] {
  const groups = new Map<string, PackingItem[]>()
  for (const it of items) {
    const key = it.category.trim() || UNCATEGORISED
    const bucket = groups.get(key)
    if (bucket) bucket.push(it)
    else groups.set(key, [it])
  }
  const names = [...groups.keys()].sort((a, b) => {
    if (a === UNCATEGORISED) return 1
    if (b === UNCATEGORISED) return -1
    return a.localeCompare(b)
  })
  return names.map((category) => ({ category, items: groups.get(category)! }))
}

// embedded: rendered inside the Prep page, which owns the page title — the
// packing list then shows its own heading as a quiet row with Templates.
export function TripPackingPage({
  embedded = false,
  pp,
  who = null,
  onPickWho,
}: {
  embedded?: boolean
  // With a bag each: the people, whose bag is shown (null = everyone's at a
  // glance, '' = Shared), and how to open one.
  pp?: PrepPeople
  who?: string | null
  onPickWho?: (who: string) => void
} = {}) {
  const { tripId } = useParams<{ tripId: string }>()

  // Local working copy so toggles/edits reflect instantly (optimistic). Seeded
  // from cache for an instant first paint, then revalidated from the server; a
  // failed write re-syncs by reloading. null = not loaded yet.
  const [items, setItems] = useState<PackingItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [templatesOpen, setTemplatesOpen] = useState(false)

  // Mirror the latest items into a ref so the load error handler can tell
  // "nothing shown yet" (surface an error) from "already showing data" (keep it).
  const itemsRef = useRef<PackingItem[] | null>(items)
  useEffect(() => {
    itemsRef.current = items
  })

  // Persist the working copy to the same cache key the loader reads, so a reopen
  // renders the up-to-date list instantly.
  const persist = useCallback(
    (next: PackingItem[]) => {
      if (tripId) void writeCache(cacheKeys.packing(tripId), next)
    },
    [tripId],
  )

  const load = useCallback(
    (signal?: AbortSignal) => {
      if (!tripId) return
      fetchPackingItems(tripId, signal)
        .then(async (list) => {
          // Queued changes aren't on the server yet: keep the local copy.
          if (itemsRef.current && (await hasPending(PACKING_KINDS, tripId).catch(() => false))) {
            return
          }
          setItems(list)
          void writeCache(cacheKeys.packing(tripId), list)
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === 'AbortError') return
          if (err instanceof UnauthorizedError) return
          if (!itemsRef.current) setError('Could not load the packing list.')
        })
    },
    [tripId],
  )

  // Instant-render: seed from cache, then revalidate. setState only ever runs
  // inside the promise callbacks, never synchronously in the effect body.
  useEffect(() => {
    if (!tripId) return
    const controller = new AbortController()
    let done = false
    void readCache<PackingItem[]>(cacheKeys.packing(tripId)).then((cached) => {
      if (done) return
      if (cached) setItems(cached.data)
      load(controller.signal)
    })
    return () => {
      done = true
      controller.abort()
    }
  }, [tripId, load])

  // After queued changes sync, show the server's version.
  useEffect(() => {
    const onSynced = () => load()
    window.addEventListener(SYNCED_EVENT, onSynced)
    return () => window.removeEventListener(SYNCED_EVENT, onSynced)
  }, [load])

  const list = useMemo(() => items ?? [], [items])
  const categories = useMemo(
    () => [...new Set(list.map((it) => it.category.trim()).filter(Boolean))].sort(),
    [list],
  )

  // With a bag each, the list shown is one bag (plus Shared under your own or
  // someone's); everyone's view shows each bag at a glance instead.
  const ownerOf = (it: PackingItem) => it.owner_id ?? ''
  const bag = useMemo(
    () => (pp && who !== null ? list.filter((it) => ownerOf(it) === who) : list),
    [list, pp, who],
  )
  const sharedBox = pp && who !== null && who !== '' ? list.filter((it) => ownerOf(it) === '') : []
  const packedCount = bag.filter((it) => it.packed).length
  const total = bag.length
  const groups = useMemo(() => groupByCategory(bag), [bag])
  const overview = !!pp && who === null && list.length > 0

  const handleError = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof UnauthorizedError) return
      setError(err instanceof Error && err.message ? err.message : fallback)
      // Re-sync from the server so the optimistic state doesn't drift after a failure.
      load()
    },
    [load],
  )

  // update applies a change to the list and keeps the cached copy in step.
  function update(fn: (base: PackingItem[]) => PackingItem[]) {
    setItems((prev) => {
      const next = fn(prev ?? [])
      persist(next)
      return next
    })
  }

  async function handleAdd(input: PackingItemInput) {
    if (!tripId) return
    setError(null)
    const now = new Date().toISOString()
    const withId: PackingItemInput = { ...input, id: crypto.randomUUID() }
    const local: PackingItem = {
      id: withId.id!,
      trip_id: tripId,
      category: input.category?.trim() ?? '',
      label: input.label.trim(),
      quantity: input.quantity && input.quantity > 0 ? input.quantity : 1,
      note: input.note?.trim() ?? '',
      packed: false,
      owner_id: input.owner_id ?? '',
      position: Math.max(0, ...(items ?? []).map((it) => it.position)) + 1,
      created_at: now,
      updated_at: now,
    }
    update((base) => [...base, local])
    try {
      const created = await writeOrQueue('createPackingItem', { tripId, input: withId }, () =>
        createPackingItem(tripId, withId),
      )
      if (created) update((base) => base.map((it) => (it.id === local.id ? created : it)))
    } catch (err) {
      handleError(err, 'Could not add item.')
    }
  }

  async function handleToggle(item: PackingItem) {
    if (!tripId) return
    // Optimistic flip.
    setItems((prev) => {
      const base = prev ?? []
      const next = base.map((it) =>
        it.id === item.id
          ? { ...it, packed: !it.packed, packed_by: it.packed ? '' : (pp?.me ?? '') }
          : it,
      )
      persist(next)
      return next
    })
    const patch = { packed: !item.packed }
    try {
      await writeOrQueue('updatePackingItem', { tripId, itemId: item.id, patch }, () =>
        updatePackingItem(tripId, item.id, patch),
      )
    } catch (err) {
      handleError(err, 'Could not update item.')
    }
  }

  async function handleEdit(item: PackingItem, patch: PackingItemInput) {
    if (!tripId) return
    setError(null)
    const full = {
      label: patch.label,
      category: patch.category ?? '',
      quantity: patch.quantity ?? 1,
      note: patch.note ?? '',
      ...(patch.owner_id !== undefined ? { owner_id: patch.owner_id } : {}),
    }
    update((base) =>
      base.map((it) =>
        it.id === item.id
          ? {
              ...it,
              label: full.label.trim(),
              category: full.category.trim(),
              quantity: full.quantity > 0 ? full.quantity : 1,
              note: full.note.trim(),
              ...(full.owner_id !== undefined ? { owner_id: full.owner_id } : {}),
            }
          : it,
      ),
    )
    try {
      const updated = await writeOrQueue(
        'updatePackingItem',
        { tripId, itemId: item.id, patch: full },
        () => updatePackingItem(tripId, item.id, full),
      )
      if (updated) update((base) => base.map((it) => (it.id === item.id ? updated : it)))
    } catch (err) {
      handleError(err, 'Could not save changes.')
    }
  }

  async function handleDelete(item: PackingItem) {
    if (!tripId) return
    setItems((prev) => {
      const base = prev ?? []
      const next = base.filter((it) => it.id !== item.id)
      persist(next)
      return next
    })
    try {
      await writeOrQueue('deletePackingItem', { tripId, itemId: item.id }, () =>
        deletePackingItem(tripId, item.id),
      )
    } catch (err) {
      handleError(err, 'Could not remove item.')
    }
  }

  async function handleApplyTemplate(templateId: string) {
    if (!tripId) return
    setError(null)
    try {
      const created = await applyPackingTemplate(tripId, templateId)
      setItems((prev) => {
        const base = prev ?? []
        const next = [...base, ...created]
        persist(next)
        return next
      })
      setTemplatesOpen(false)
    } catch (err) {
      // Templates add many items on the server; they need a connection.
      if (isNetworkFailure(err) || !navigator.onLine) {
        setError('Adding a template needs a connection. Your list is unchanged.')
        return
      }
      handleError(err, 'Could not apply template.')
    }
  }

  if (!tripId) return null

  const loading = items === null

  return (
    <article
      className={embedded ? 'trip-packing-page trip-packing-page--embedded' : 'trip-packing-page'}
    >
      <div className={embedded ? 'trip-packing-body' : 'screen-content narrow trip-packing-body'}>
        <div className="trip-packing-head">
          {embedded ? (
            <h2 className="fg-label trip-packing-subtitle">Packing list</h2>
          ) : (
            <h1 className="h1">Packing</h1>
          )}
          <Button variant="secondary" size="sm" onClick={() => setTemplatesOpen(true)}>
            Templates
          </Button>
        </div>

        {total > 0 && !overview && (
          <ProgressBar
            value={total === 0 ? 0 : packedCount / total}
            variant={packedCount === total ? 'default' : 'warning'}
            label="Packing progress"
            caption={
              pp && who !== null
                ? `${who === '' ? 'Shared' : who === pp.me ? 'Your bag' : `${pp.person(who).name}’s bag`} · ${packedCount} of ${total} packed`
                : `${packedCount} of ${total} packed`
            }
          />
        )}

        {error && (
          <p role="alert" className="trip-packing-error">
            {error}
          </p>
        )}

        <AddItemForm
          categories={categories}
          onAdd={handleAdd}
          pp={pp}
          defaultOwner={pp ? (who ?? pp.me) : ''}
        />

        {loading ? (
          <p className="trip-packing-empty" aria-busy="true">
            Loading packing list…
          </p>
        ) : overview && pp ? (
          <BagOverview items={list} pp={pp} onPick={(id) => onPickWho?.(id)} />
        ) : total === 0 && sharedBox.length === 0 ? (
          <p className="trip-packing-empty">
            Nothing packed yet. Add what you need to bring — group items by category (e.g.{' '}
            <em>Safety gear</em>) and check them off as you pack.
          </p>
        ) : (
          <div className="packing-groups">
            {groups.map((group) => (
              <section key={group.category} className="packing-group">
                <h2 className="packing-group-title">
                  {group.category}
                  <span className="packing-group-count">
                    {group.items.filter((it) => it.packed).length}/{group.items.length}
                  </span>
                </h2>
                <ul className="packing-list" role="list">
                  {group.items.map((item) => (
                    <PackingItemRow
                      key={item.id}
                      item={item}
                      categories={categories}
                      pp={pp}
                      onToggle={() => handleToggle(item)}
                      onEdit={(patch) => handleEdit(item, patch)}
                      onDelete={() => handleDelete(item)}
                    />
                  ))}
                </ul>
              </section>
            ))}
            {sharedBox.length > 0 && (
              <section className="packing-group prep-shared-box" aria-label="Shared">
                <h2 className="packing-group-title">
                  Shared · for everyone
                  <span className="packing-group-count">
                    {sharedBox.filter((it) => it.packed).length}/{sharedBox.length}
                  </span>
                </h2>
                <ul className="packing-list" role="list">
                  {sharedBox.map((item) => (
                    <PackingItemRow
                      key={item.id}
                      item={item}
                      categories={categories}
                      pp={pp}
                      onToggle={() => handleToggle(item)}
                      onEdit={(patch) => handleEdit(item, patch)}
                      onDelete={() => handleDelete(item)}
                    />
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>

      <TemplatesSheet
        open={templatesOpen}
        onClose={() => setTemplatesOpen(false)}
        tripId={tripId}
        hasItems={total > 0}
        onApply={handleApplyTemplate}
        onError={(msg) => setError(msg)}
      />
    </article>
  )
}

// --- Add form ---------------------------------------------------------------

function AddItemForm({
  categories,
  onAdd,
  pp,
  defaultOwner,
}: {
  categories: string[]
  onAdd: (input: PackingItemInput) => void | Promise<void>
  pp?: PrepPeople
  defaultOwner: string
}) {
  const [label, setLabel] = useState('')
  // Whose bag: follows the list being looked at until picked here.
  const [picked, setPicked] = useState<{ base: string; owner: string } | null>(null)
  const owner = picked && picked.base === defaultOwner ? picked.owner : defaultOwner
  const [category, setCategory] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [note, setNote] = useState('')

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = label.trim()
    if (!trimmed) return
    const qty = Math.max(1, Math.round(Number(quantity) || 1))
    void onAdd({
      label: trimmed,
      category: category.trim(),
      quantity: qty,
      note: note.trim(),
      ...(pp ? { owner_id: owner } : {}),
    })
    setLabel('')
    setNote('')
    setQuantity('1')
    // Keep the category so several items can be added to the same group in a row.
  }

  return (
    <form className="packing-add" onSubmit={submit} aria-label="Add packing item">
      <div className="packing-add-main">
        <Input
          className="packing-add-label"
          placeholder="Add an item to pack…"
          aria-label="Item"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <Button type="submit" size="sm" disabled={!label.trim()}>
          Add
        </Button>
      </div>
      <div className="packing-add-meta">
        <Input
          className="packing-add-category"
          list="packing-categories"
          placeholder="Category (optional)"
          aria-label="Category"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        />
        <Input
          className="packing-add-qty"
          type="number"
          min={1}
          aria-label="Quantity"
          value={quantity}
          onChange={(e) => setQuantity(e.target.value)}
        />
        <Input
          className="packing-add-note"
          placeholder="Note (optional)"
          aria-label="Note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
      {pp && (
        <ForPicker
          pp={pp}
          label="For"
          value={owner}
          onChange={(o) => setPicked({ base: defaultOwner, owner: o })}
        />
      )}
      <datalist id="packing-categories">
        {categories.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
    </form>
  )
}

// --- Bags at a glance (a bag each, Everyone) --------------------------------

function BagOverview({
  items,
  pp,
  onPick,
}: {
  items: PackingItem[]
  pp: PrepPeople
  onPick: (who: string) => void
}) {
  return (
    <div className="prep-bags">
      {pp.lists.map((p) => {
        const mine = items.filter((it) => (it.owner_id ?? '') === p.id)
        const done = mine.filter((it) => it.packed).length
        const left = mine.filter((it) => !it.packed).map((it) => it.label)
        const name = p.id === '' ? 'Shared' : p.isMe ? 'Your bag' : `${p.name}’s bag`
        return (
          <button
            key={p.id || 'shared'}
            type="button"
            className="prep-bag"
            style={{ '--prep-color': p.color } as React.CSSProperties}
            onClick={() => onPick(p.id)}
            aria-label={`${name}: ${done} of ${mine.length} packed`}
          >
            <span className="prep-bag-head">
              <JournalMark person={p} />
              <span className="prep-bag-name">{name}</span>
              <span className="prep-bag-count">
                {done}/{mine.length}
              </span>
            </span>
            <span className="prep-bag-bar">
              <span style={{ width: `${mine.length ? (done * 100) / mine.length : 0}%` }} />
            </span>
            <span className="prep-bag-next">
              {mine.length === 0
                ? 'Nothing here yet.'
                : left.length === 0
                  ? 'All packed.'
                  : `Still to pack: ${left.slice(0, 3).join(', ')}${left.length > 3 ? '…' : ''}`}
            </span>
          </button>
        )
      })}
    </div>
  )
}

// --- Item row (view + inline edit) ------------------------------------------

function PackingItemRow({
  item,
  categories,
  pp,
  onToggle,
  onEdit,
  onDelete,
}: {
  item: PackingItem
  categories: string[]
  pp?: PrepPeople
  onToggle: () => void
  onEdit: (patch: PackingItemInput) => void
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [label, setLabel] = useState(item.label)
  const [category, setCategory] = useState(item.category)
  const [quantity, setQuantity] = useState(String(item.quantity))
  const [note, setNote] = useState(item.note)
  const [owner, setOwner] = useState(item.owner_id ?? '')

  function startEdit() {
    setOwner(item.owner_id ?? '')
    setLabel(item.label)
    setCategory(item.category)
    setQuantity(String(item.quantity))
    setNote(item.note)
    setEditing(true)
  }

  function save(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = label.trim()
    if (!trimmed) return
    onEdit({
      label: trimmed,
      category: category.trim(),
      quantity: Math.max(1, Math.round(Number(quantity) || 1)),
      note: note.trim(),
      ...(pp && owner !== (item.owner_id ?? '') ? { owner_id: owner } : {}),
    })
    setEditing(false)
  }

  if (editing) {
    return (
      <li className="packing-item packing-item--editing">
        <form className="packing-edit" onSubmit={save} aria-label={`Edit ${item.label}`}>
          <div className="packing-edit-row">
            <Input
              aria-label="Item"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              autoFocus
            />
            <Input
              className="packing-add-qty"
              type="number"
              min={1}
              aria-label="Quantity"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </div>
          <div className="packing-edit-row">
            <Input
              list="packing-categories"
              placeholder="Category"
              aria-label="Category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            />
            <Input
              placeholder="Note"
              aria-label="Note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <datalist id="packing-categories">
            {categories.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          {pp && <ForPicker pp={pp} label="In whose bag" value={owner} onChange={setOwner} />}
          <div className="packing-edit-actions">
            <Button type="submit" size="sm" disabled={!label.trim()}>
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      </li>
    )
  }

  return (
    <li
      className={['packing-item', item.packed ? 'packing-item--packed' : '']
        .filter(Boolean)
        .join(' ')}
    >
      <label className="packing-check">
        <input
          type="checkbox"
          checked={item.packed}
          onChange={onToggle}
          aria-label={`Mark ${item.label} as ${item.packed ? 'not packed' : 'packed'}`}
        />
        <span className="packing-item-text">
          <span className="packing-item-label">
            {item.label}
            {item.quantity > 1 && <span className="packing-item-qty">×{item.quantity}</span>}
          </span>
          {item.note && <span className="packing-item-note">{item.note}</span>}
        </span>
      </label>
      {pp && item.packed && (item.owner_id ?? '') === '' && item.packed_by && (
        <span className="prep-who">
          <JournalMark person={pp.person(item.packed_by)} />
          packed
        </span>
      )}
      <div className="packing-item-actions">
        <button
          type="button"
          className="packing-icon-btn"
          onClick={startEdit}
          aria-label={`Edit ${item.label}`}
        >
          Edit
        </button>
        <button
          type="button"
          className="packing-icon-btn packing-icon-btn--danger"
          onClick={() => setConfirmDelete(true)}
          aria-label={`Remove ${item.label}`}
        >
          Remove
        </button>
      </div>
      {confirmDelete && (
        <ConfirmModal
          title="Remove item"
          message={`Remove "${item.label}" from the packing list?`}
          confirmLabel="Remove"
          danger
          onConfirm={() => {
            setConfirmDelete(false)
            onDelete()
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </li>
  )
}

// --- Templates sheet --------------------------------------------------------

function TemplatesSheet({
  open,
  onClose,
  tripId,
  hasItems,
  onApply,
  onError,
}: {
  open: boolean
  onClose: () => void
  tripId: string
  hasItems: boolean
  onApply: (templateId: string) => void
  onError: (msg: string) => void
}) {
  const [templates, setTemplates] = useState<PackingTemplate[] | null>(null)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const loadedFor = useRef(false)

  const load = useCallback(() => {
    fetchPackingTemplates()
      .then(setTemplates)
      .catch((err: unknown) => {
        if (err instanceof UnauthorizedError) return
        onError('Could not load templates.')
      })
  }, [onError])

  useEffect(() => {
    if (open && !loadedFor.current) {
      loadedFor.current = true
      load()
    }
    if (!open) loadedFor.current = false
  }, [open, load])

  async function save(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return
    setSaving(true)
    try {
      const created = await createPackingTemplate(trimmed, tripId)
      setTemplates((prev) => [created, ...(prev ?? [])])
      setName('')
    } catch (err) {
      onError(err instanceof Error && err.message ? err.message : 'Could not save template.')
    } finally {
      setSaving(false)
    }
  }

  async function remove(id: string) {
    setConfirmDeleteId(null)
    setTemplates((prev) => (prev ?? []).filter((t) => t.id !== id))
    try {
      await deletePackingTemplate(id)
    } catch {
      onError('Could not delete template.')
      load()
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title="Packing templates">
      <h2 className="sheet-title">Packing templates</h2>
      <p className="packing-sheet-intro">
        Save this trip's list as a reusable template, or copy a saved one into this trip.
      </p>

      <form className="packing-template-save" onSubmit={save}>
        <Input
          placeholder="Save current list as…"
          aria-label="New template name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={!hasItems}
        />
        <Button type="submit" size="sm" disabled={!name.trim() || !hasItems || saving}>
          Save
        </Button>
      </form>
      {!hasItems && (
        <p className="packing-sheet-hint">Add some items first to save them as a template.</p>
      )}

      <div className="packing-template-list">
        {templates === null ? (
          <p className="packing-sheet-hint">Loading…</p>
        ) : templates.length === 0 ? (
          <p className="packing-sheet-hint">No saved templates yet.</p>
        ) : (
          <ul role="list" className="packing-template-ul">
            {templates.map((t) => (
              <li key={t.id} className="packing-template-item">
                <div className="packing-template-info">
                  <span className="packing-template-name">{t.name}</span>
                  <span className="packing-template-count">
                    {t.item_count} {t.item_count === 1 ? 'item' : 'items'}
                  </span>
                </div>
                <div className="packing-template-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onApply(t.id)}
                    disabled={t.item_count === 0}
                  >
                    Add to trip
                  </Button>
                  <button
                    type="button"
                    className="packing-icon-btn packing-icon-btn--danger"
                    onClick={() => setConfirmDeleteId(t.id)}
                    aria-label={`Delete template ${t.name}`}
                  >
                    Delete
                  </button>
                </div>
                {confirmDeleteId === t.id && (
                  <ConfirmModal
                    title="Delete template"
                    message={`Delete the template "${t.name}"? This does not change any trip's list.`}
                    confirmLabel="Delete"
                    danger
                    onConfirm={() => remove(t.id)}
                    onCancel={() => setConfirmDeleteId(null)}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Sheet>
  )
}
