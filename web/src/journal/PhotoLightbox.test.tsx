import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import type { Photo } from '../lib/api'
import { PhotoLightbox } from './PhotoGrid'

const photos: Photo[] = [1, 2, 3].map((i) => ({
  id: `p${i}`,
  journal_entry_id: 'e',
  storage_url: `https://x/${i}.jpg`,
  thumbnail_url: '',
  caption: `Photo ${i}`,
  size_bytes: 1,
  created_at: '',
}))

function Viewer({ start = 0 }: { start?: number }) {
  const [photo, setPhoto] = useState(photos[start])
  return (
    <PhotoLightbox
      key={photo.id}
      photo={photo}
      photos={photos}
      onNavigate={setPhoto}
      onClose={vi.fn()}
    />
  )
}

// jsdom has no PointerEvent, so pointer events would drop their coordinates.
class TestPointerEvent extends MouseEvent {
  pointerType: string
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerType = init.pointerType ?? 'mouse'
  }
}
vi.stubGlobal('PointerEvent', TestPointerEvent)

afterEach(cleanup)

describe('PhotoLightbox navigation', () => {
  it('moves with the next/previous buttons and shows the position', async () => {
    const user = userEvent.setup()
    render(<Viewer />)
    expect(screen.getByText('1 / 3')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Previous photo' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next photo' }))
    expect(screen.getByText('2 / 3')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Photo 2' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Previous photo' }))
    expect(screen.getByText('1 / 3')).toBeInTheDocument()
  })

  it('moves with the arrow keys and stops at the ends', () => {
    render(<Viewer start={2} />)
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('3 / 3')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(screen.getByText('2 / 3')).toBeInTheDocument()
  })

  it('moves on a swipe', () => {
    render(<Viewer />)
    const stage = screen.getByRole('img', { name: 'Photo 1' }).parentElement!
    fireEvent.pointerDown(stage, { clientX: 300, clientY: 400, pointerType: 'touch' })
    fireEvent.pointerMove(stage, { clientX: 200, clientY: 405, pointerType: 'touch' })
    fireEvent.pointerUp(stage, { clientX: 150, clientY: 405, pointerType: 'touch' })
    expect(screen.getByText('2 / 3')).toBeInTheDocument()
  })

  it('has no navigation for a single photo viewer', () => {
    render(<PhotoLightbox photo={photos[0]} onClose={vi.fn()} />)
    expect(screen.queryByText(/\/ 3/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next photo' })).not.toBeInTheDocument()
  })
})
