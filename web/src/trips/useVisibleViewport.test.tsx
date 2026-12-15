import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { useKeepFocusedVisible } from './useVisibleViewport'

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 300,
    width: 300,
    x: 0,
    y: top,
    toJSON() {},
  }
}

function Sheet() {
  const ref = useRef<HTMLDivElement>(null)
  useKeepFocusedVisible(ref, { top: 0, height: 400 })
  return (
    <div ref={ref} data-testid="sheet" style={{ overflowY: 'auto' }}>
      <input aria-label="Title" />
      <textarea aria-label="Note" />
    </div>
  )
}

afterEach(cleanup)

const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)))

describe('useKeepFocusedVisible', () => {
  it('scrolls the sheet so the field you type in is on screen', async () => {
    const { getByTestId, getByLabelText } = render(<Sheet />)
    const sheet = getByTestId('sheet')
    sheet.getBoundingClientRect = () => rect(100, 300) // visible part of the sheet: 100–400
    const note = getByLabelText('Note')
    note.getBoundingClientRect = () => rect(500 - sheet.scrollTop, 80) // below the fold
    note.focus()
    await frame()
    expect(sheet.scrollTop).toBe(192) // 580 - (400 - 12)

    const title = getByLabelText('Title')
    title.getBoundingClientRect = () => rect(40, 48) // above the top
    title.focus()
    await frame()
    expect(sheet.scrollTop).toBe(120) // 192 - (112 - 40)
  })
})
