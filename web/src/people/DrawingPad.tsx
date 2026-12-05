import { useCallback, useEffect, useRef, useState } from 'react'
import { INKS, paint, type Stroke } from './drawing'

// DrawingPad is the drawing surface plus ink, undo and clear controls. The
// strokes live with the parent (so a drawing survives going back to the note).
export function DrawingPad({
  strokes,
  onChange,
  onAspect,
}: {
  strokes: Stroke[]
  onChange: (strokes: Stroke[]) => void
  // Reports the pad's aspect ratio (height / width) for export.
  onAspect?: (aspect: number) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [ink, setInk] = useState<string>(INKS[0].color)
  // The stroke being drawn lives in a ref so moves don't re-render.
  const live = useRef<Stroke | null>(null)
  const strokesRef = useRef(strokes)

  const redraw = useCallback(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const extra = live.current ? [live.current] : []
    paint(ctx, canvas.width, canvas.height, [...strokesRef.current, ...extra])
  }, [])

  // Size the canvas to its box (sharp on high-density screens) and redraw.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const fit = () => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.round(rect.width * dpr)
      canvas.height = Math.round(rect.height * dpr)
      onAspect?.(rect.height / rect.width)
      redraw()
    }
    fit()
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
    ro?.observe(canvas)
    return () => ro?.disconnect()
  }, [redraw, onAspect])

  useEffect(() => {
    strokesRef.current = strokes
    redraw()
  }, [strokes, redraw])

  function point(e: React.PointerEvent<HTMLCanvasElement>): [number, number] {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - rect.left) / rect.width
    const y = (e.clientY - rect.top) / rect.height
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))]
  }

  function onDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture?.(e.pointerId)
    live.current = { color: ink, points: [point(e)] }
    redraw()
  }
  function onMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!live.current) return
    live.current.points.push(point(e))
    redraw()
  }
  function onUp() {
    const s = live.current
    live.current = null
    if (s) onChange([...strokesRef.current, s])
  }

  return (
    <div className="drawing-pad">
      <canvas
        ref={canvasRef}
        className="drawing-pad-canvas"
        role="img"
        aria-label="Drawing area — draw with your finger"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      />
      <div className="drawing-pad-tools">
        <div className="drawing-pad-inks" role="group" aria-label="Ink">
          {INKS.map((i) => (
            <button
              key={i.color}
              type="button"
              className="drawing-pad-ink"
              style={{
                background: i.color,
                boxShadow: ink === i.color ? `0 0 0 2px ${i.color}` : undefined,
              }}
              aria-label={i.label}
              aria-pressed={ink === i.color}
              onClick={() => setInk(i.color)}
            />
          ))}
        </div>
        <div className="drawing-pad-actions">
          <button
            type="button"
            className="guest-btn-quiet"
            disabled={strokes.length === 0}
            onClick={() => onChange(strokes.slice(0, -1))}
          >
            Undo
          </button>
          <button
            type="button"
            className="guest-btn-quiet guest-btn-quiet--danger"
            disabled={strokes.length === 0}
            onClick={() => onChange([])}
          >
            Clear
          </button>
        </div>
      </div>
    </div>
  )
}
