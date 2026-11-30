import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { PreviewImage } from './PreviewImage'

afterEach(cleanup)

const props = {
  alt: 'Photo',
  previewClassName: 'pv',
  imgClassName: 'img',
  loadedClassName: 'img--loaded',
}

describe('PreviewImage', () => {
  it('fades in the first time, then draws at once — even with a re-signed link', () => {
    const first = render(<PreviewImage {...props} src="https://s/b/trips/t/p1?sig=1" />)
    const img = first.container.querySelector('img')!
    expect(img.className).toBe('img')
    fireEvent.load(img)
    expect(img.className).toBe('img img--loaded')
    cleanup()
    const again = render(<PreviewImage {...props} src="https://s/b/trips/t/p1?sig=2" />)
    expect(again.container.querySelector('img')!.className).toBe('img img--loaded')
  })
})
