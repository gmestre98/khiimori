import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { useRevealOnScroll } from './useRevealOnScroll'

// A stand-in IntersectionObserver the test triggers by hand.
let trigger: (() => void) | null = null
class FakeIO {
  private cb: IntersectionObserverCallback
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb
  }
  observe() {
    trigger = () => this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
  }
  disconnect() {
    trigger = null
  }
}

function List({ total }: { total: number }) {
  const { shown, more, sentinelRef, revealAll } = useRevealOnScroll(total, 4)
  return (
    <div>
      <span>shown {shown}</span>
      {more && <p ref={sentinelRef}>more</p>}
      <button onClick={revealAll}>all</button>
    </div>
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('useRevealOnScroll', () => {
  it('shows a few, then more each time the end comes into view', () => {
    vi.stubGlobal('IntersectionObserver', FakeIO)
    render(<List total={10} />)
    expect(screen.getByText('shown 4')).toBeInTheDocument()
    act(() => trigger?.())
    expect(screen.getByText('shown 8')).toBeInTheDocument()
    act(() => trigger?.())
    expect(screen.getByText('shown 10')).toBeInTheDocument()
    expect(screen.queryByText('more')).not.toBeInTheDocument()
  })

  it('can show everything at once', () => {
    vi.stubGlobal('IntersectionObserver', FakeIO)
    render(<List total={10} />)
    act(() => screen.getByText('all').click())
    expect(screen.getByText('shown 10')).toBeInTheDocument()
  })

  it('shows everything where the browser can’t watch scrolling', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    render(<List total={10} />)
    expect(screen.getByText('shown 10')).toBeInTheDocument()
  })
})
