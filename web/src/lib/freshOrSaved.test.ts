import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freshOrSaved, SAVED_AFTER_MS } from './freshOrSaved'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))

describe('freshOrSaved', () => {
  it('uses the fresh value when it arrives in time', async () => {
    const result = freshOrSaved(after(SAVED_AFTER_MS - 1, 'fresh'), async () => 'saved')
    await vi.advanceTimersByTimeAsync(SAVED_AFTER_MS)
    expect(await result).toBe('fresh')
  })

  it('uses the saved copy when the network is too slow', async () => {
    const result = freshOrSaved(new Promise<string>(() => {}), async () => 'saved')
    await vi.advanceTimersByTimeAsync(SAVED_AFTER_MS)
    expect(await result).toBe('saved')
  })

  it('keeps waiting when nothing is saved', async () => {
    const result = freshOrSaved(after(SAVED_AFTER_MS * 5, 'fresh'), async () => undefined)
    await vi.advanceTimersByTimeAsync(SAVED_AFTER_MS * 5)
    expect(await result).toBe('fresh')
  })

  it('rejects when the fetch fails', async () => {
    await expect(freshOrSaved(Promise.reject(new Error('x')), async () => 's')).rejects.toThrow('x')
  })
})
