import { useCallback, useEffect, useState } from 'react'

// useRevealOnScroll shows a long list a few items at a time: `count` starts at
// `step` and grows by `step` whenever the sentinel element (placed after the
// shown items) comes within `margin` of the screen. Items further down — and
// their photos — aren't rendered, so aren't loaded, until you scroll near them.
// Without IntersectionObserver (old browsers, tests) everything shows at once.
export function useRevealOnScroll(total: number, step: number, margin = '800px') {
  const supported = typeof IntersectionObserver !== 'undefined'
  const [count, setCount] = useState(step)
  const [sentinel, setSentinel] = useState<Element | null>(null)
  const shown = supported ? Math.min(count, total) : total

  useEffect(() => {
    if (!supported || !sentinel || shown >= total) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setCount((c) => c + step)
      },
      { rootMargin: margin },
    )
    io.observe(sentinel)
    return () => io.disconnect()
  }, [supported, sentinel, shown, total, step, margin])

  const revealAll = useCallback(() => setCount(Number.MAX_SAFE_INTEGER), [])
  return { shown, more: shown < total, sentinelRef: setSentinel, revealAll }
}
