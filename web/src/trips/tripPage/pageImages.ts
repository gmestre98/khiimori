import { apiUrl } from '../../lib/api'
import { photoCacheKey, PHOTO_CACHE } from '../../lib/photoCache'

// Reading photos and getting them ready to be written inside an exported page.

// A phone-sized photo: enough for a full screen on a sharp phone display.
const PHONE_MAX_DIM = 1440
const PHONE_QUALITY = 0.8

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']

// fetchImage returns an image's bytes: the copy kept on the phone if there is
// one, otherwise from its link.
export async function fetchImage(url: string, signal: AbortSignal): Promise<Blob> {
  const key = photoCacheKey(url)
  if (key && typeof caches !== 'undefined') {
    const kept = await caches
      .open(PHOTO_CACHE)
      .then((c) => c.match(key, { ignoreVary: true }))
      .catch(() => undefined)
    // A copy stored from an <img> is unreadable here (opaque): download instead.
    if (kept && kept.ok) return kept.blob()
  }
  // Photos come from signed links; covers from our own API, which needs the
  // session.
  const credentials = url.startsWith(apiUrl('/')) ? 'include' : 'omit'
  const res = await fetch(url, { mode: 'cors', credentials, signal })
  if (!res.ok) throw new Error(`image returned HTTP ${res.status}`)
  const image = await res.blob()
  // Hosting answers an unknown address with the app's own page, status 200.
  if (image.type.startsWith('text/')) throw new Error('not an image')
  return image
}

// shrinkForPhone scales a photo down to phone size as a JPEG, the right way up.
// The photo is returned as it is when it can't be read or wouldn't get smaller.
export async function shrinkForPhone(photo: Blob): Promise<Blob> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(photo)
  } catch {
    return photo
  }
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(1, PHONE_MAX_DIM / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return photo
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const small = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', PHONE_QUALITY),
    )
    return small && small.size > 0 && small.size < photo.size ? small : photo
  } finally {
    bitmap.close()
    // Phones are slow to give a canvas's memory back; an empty one frees it now.
    canvas.width = 0
    canvas.height = 0
  }
}

// toDataUri encodes bytes as a data: URI, held in a Blob so the browser can
// keep hundreds of them out of memory.
export function toDataUri(data: Blob, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Blob([reader.result as string]))
    reader.onerror = () => reject(reader.error ?? new Error('could not read image'))
    reader.readAsDataURL(new Blob([data], { type }))
  })
}

export function imageToDataUri(image: Blob): Promise<Blob> {
  return toDataUri(image, IMAGE_TYPES.includes(image.type) ? image.type : 'image/jpeg')
}
