import { useEffect, useState, type RefObject } from 'react'

// useVisibleViewport follows the part of the screen the on-screen keyboard
// leaves visible, so a bottom sheet sits above the keyboard (with its buttons
// reachable) instead of behind it. Null where the browser can't tell.
export function useVisibleViewport(active: boolean): { top: number; height: number } | null {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null)
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!active || !vv) return
    const update = () => setBox({ top: vv.offsetTop, height: vv.height })
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
      setBox(null)
    }
  }, [active])
  return box
}

// useKeepFocusedVisible keeps the field you're typing in on screen inside a
// scrolling sheet: when a field gets focus, and when the keyboard opens or
// resizes, the sheet scrolls just enough to show it.
export function useKeepFocusedVisible(
  containerRef: RefObject<HTMLElement | null>,
  box: { top: number; height: number } | null,
) {
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const reveal = () => {
      const el = document.activeElement
      if (!(el instanceof HTMLElement) || !container.contains(el) || !isTextField(el)) return
      const scroller = scrollParent(el, container)
      const margin = 12
      const s = scroller.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      if (r.top < s.top + margin) {
        scroller.scrollTop -= s.top + margin - r.top
      } else if (r.bottom > s.bottom - margin) {
        // Show the bottom of the field, but never push its top out of view.
        const down = Math.min(r.bottom - (s.bottom - margin), r.top - (s.top + margin))
        scroller.scrollTop += Math.max(0, down)
      }
    }
    // Wait a frame so the sheet has its new size first.
    const soon = () => requestAnimationFrame(reveal)
    container.addEventListener('focusin', soon)
    soon()
    return () => container.removeEventListener('focusin', soon)
  }, [containerRef, box?.height, box?.top])
}

// scrollParent is the nearest box between el and container that scrolls.
function scrollParent(el: HTMLElement, container: HTMLElement): HTMLElement {
  for (let n = el.parentElement; n && n !== container; n = n.parentElement) {
    const { overflowY } = getComputedStyle(n)
    if ((overflowY === 'auto' || overflowY === 'scroll') && n.scrollHeight > n.clientHeight)
      return n
  }
  return container
}

function isTextField(el: HTMLElement): boolean {
  if (el instanceof HTMLTextAreaElement || el.isContentEditable) return true
  return (
    el instanceof HTMLInputElement &&
    !['checkbox', 'radio', 'button', 'submit', 'range', 'color', 'file'].includes(el.type)
  )
}
