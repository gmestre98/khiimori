// A finger drawing: strokes of points in 0..1 coordinates (fractions of the
// pad's width and height), so it redraws the same at any size and exports at
// a fixed resolution.
export interface Stroke {
  color: string
  points: [number, number][]
}

export const INKS = [
  { color: '#16202a', label: 'Black ink' },
  { color: '#2a3a8f', label: 'Blue ink' },
  { color: '#b4542e', label: 'Earth ink' },
] as const

// Line width as a fraction of the pad's width.
const LINE = 0.011

export function paint(ctx: CanvasRenderingContext2D, w: number, h: number, strokes: Stroke[]) {
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, w, h)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = Math.max(2, w * LINE)
  for (const s of strokes) {
    if (s.points.length === 0) continue
    ctx.strokeStyle = s.color
    ctx.beginPath()
    const [x0, y0] = s.points[0]
    ctx.moveTo(x0 * w, y0 * h)
    if (s.points.length === 1) ctx.lineTo(x0 * w + 0.1, y0 * h)
    for (const [x, y] of s.points.slice(1)) ctx.lineTo(x * w, y * h)
    ctx.stroke()
  }
}

// drawingToPng renders strokes to a PNG (white background), `width` pixels wide
// with the given aspect ratio (height / width).
export async function drawingToPng(
  strokes: Stroke[],
  aspect: number,
  width = 800,
): Promise<Blob | null> {
  if (strokes.length === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = Math.round(width * aspect)
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  paint(ctx, canvas.width, canvas.height, strokes)
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'))
}
