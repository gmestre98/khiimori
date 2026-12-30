// How long a screen waits for the network before it uses the copy on the phone.
export const SAVED_AFTER_MS = 5000

// freshOrSaved gives the fresh value when it arrives soon; on a weak connection
// it settles for the saved copy instead. With nothing saved it keeps waiting. A
// failed fetch rejects as usual, so callers keep their own error handling.
export function freshOrSaved<T>(
  fresh: Promise<T>,
  readSaved: () => Promise<T | undefined>,
  waitMs = SAVED_AFTER_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      readSaved().then(
        (saved) => {
          if (saved !== undefined) resolve(saved)
        },
        () => {
          // unreadable copy: keep waiting for the network
        },
      )
    }, waitMs)
    fresh.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}
