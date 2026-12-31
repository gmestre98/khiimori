// Centralised API access for the web app. The one job of this module is to be
// the single place that knows where the API lives, so the base URL is set once
// (from the environment) rather than scattered across feature code.

// Local development default, used when VITE_API_BASE_URL is unset (e.g. a plain
// `npm run dev` with no .env). It points at the API's default local port
// (backend PORT=8080). Production never relies on this: the real URL is injected
// at build time via VITE_API_BASE_URL (see .env.example and the CI deploy job),
// so there is no hardcoded production URL anywhere in the source (epic AC4).
const LOCAL_DEFAULT_BASE_URL = 'http://localhost:8080'

// apiBaseURL is the resolved API base URL — read once from the build-time env
// var, falling back to the local default. `||` (not `??`) so an empty/unset
// value both fall back: an empty VITE_API_BASE_URL would otherwise leave a blank
// base and turn API calls into same-origin (Hosting) paths. Trailing slashes
// are trimmed so apiUrl can join paths without producing a double slash.
export const apiBaseURL: string = (
  import.meta.env.VITE_API_BASE_URL?.trim() || LOCAL_DEFAULT_BASE_URL
).replace(/\/+$/, '')

// apiUrl joins an API path onto the configured base URL. Pass a leading-slash
// path (e.g. "/healthz"); a missing leading slash is tolerated.
export function apiUrl(path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${apiBaseURL}${suffix}`
}

// healthPath is the API endpoint the browser probes. It is /readyz, NOT
// /healthz: Cloud Run does not route external traffic to the liveness-probe
// path (/healthz returns 404 from the edge before reaching the app), so a
// browser can only reach /readyz — which also pings the DB, making a 200 a
// stronger "the API + its database are live" signal. The deployed e2e smoke
// (e2e/smoke.sh) probes /readyz for the same reason.
const healthPath = '/readyz'

// HealthStatus is the parsed shape of the readiness response we care about
// (e.g. {"status":"ready","checks":{"database":"ok"}}). checks is optional —
// per-dependency detail the admin System tab surfaces.
export interface HealthStatus {
  status: string
  checks?: Record<string, string>
}

// fetchHealth calls GET /readyz through the configured base URL and returns the
// parsed status. It throws on a non-2xx response or any network/parse error, so
// the caller can render success vs failure off resolve/reject. An optional
// AbortSignal lets the caller cancel an in-flight check (e.g. on unmount).
export async function fetchHealth(signal?: AbortSignal): Promise<HealthStatus> {
  const res = await fetch(apiUrl(healthPath), { signal })
  if (!res.ok) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
  return (await res.json()) as HealthStatus
}

// healthUrl is the full URL the health probe hits — exported so the UI can show
// exactly which endpoint it called.
export const healthUrl = apiUrl(healthPath)

// --- Authenticated API access (M02.5) ---------------------------------------

// loginUrl starts the Google sign-in flow (Epic 01). Sign-in is a top-level
// browser navigation (the OAuth redirect dance), so the UI navigates the whole
// page here rather than fetching it.
export const loginUrl = apiUrl('/auth/login')

// UnauthorizedError marks a 401 from the API so callers can treat "not signed
// in" distinctly from network/other errors (the auth context maps it to the
// anonymous state; the central handler, S4, drives re-auth).
export class UnauthorizedError extends Error {
  constructor() {
    super('unauthorized')
    this.name = 'UnauthorizedError'
  }
}

// onUnauthorized is the single app-wide reaction to an expired/absent session.
let onUnauthorized: (() => void) | null = null

// setUnauthorizedHandler registers the one callback invoked whenever any
// authenticated API call returns 401 — i.e. the session expired or is missing.
// The auth provider registers a handler that flips the app to anonymous; the
// route gating (S3) then sends the user to sign-in, preserving their place via
// returnTo. Centralising it here means every call benefits without per-call 401
// checks. Pass null to clear (on unmount).
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  onUnauthorized = fn
}

// apiFetch is the single choke point for authenticated API calls. It always
// sends credentials so the httpOnly session cookie travels cross-origin to the
// API (and Set-Cookie is honoured), and it routes every 401 through the central
// unauthorized handler so an expired session triggers re-auth app-wide. The
// response is still returned so callers can handle it (e.g. fetchProfile throws
// UnauthorizedError); non-401 responses are untouched.
export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(apiUrl(path), { ...init, credentials: 'include' })
  if (res.status === 401) {
    onUnauthorized?.()
  }
  return res
}

// Profile is the wire shape of GET /me (Epic 04). default_currency is read-only
// (always EUR in v1); the rest are editable via updateProfile (S5).
export interface Profile {
  id: string
  name: string
  email: string
  avatar: string
  home_base: string
  theme: string
  default_currency: string
  is_admin: boolean
}

// fetchProfile loads the signed-in user's profile (GET /me). It throws
// UnauthorizedError on 401 (no/expired session) and a generic Error otherwise.
export async function fetchProfile(signal?: AbortSignal): Promise<Profile> {
  const res = await apiFetch('/me', { signal })
  if (res.status === 401) {
    throw new UnauthorizedError()
  }
  if (!res.ok) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
  return (await res.json()) as Profile
}

// ProfilePatch is the editable subset of the profile (PATCH /me). Omitted fields
// are left unchanged; default_currency is intentionally absent — it is read-only
// (always EUR) and the API ignores any attempt to change it.
export interface ProfilePatch {
  name?: string
  avatar?: string
  home_base?: string
  theme?: string
}

// ProfileValidationError carries the API's 400 message (e.g. an invalid theme or
// an over-long field) so the profile screen can show it to the user.
export class ProfileValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProfileValidationError'
  }
}

// updateProfile saves the editable profile fields (PATCH /me) and returns the
// updated profile. A 401 throws UnauthorizedError (the central handler drives
// re-auth); a 400 throws ProfileValidationError with the API's message.
export async function updateProfile(patch: ProfilePatch): Promise<Profile> {
  const res = await apiFetch('/me', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  if (res.status === 401) {
    throw new UnauthorizedError()
  }
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new ProfileValidationError(body?.error?.message ?? 'Invalid profile')
  }
  if (!res.ok) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
  return (await res.json()) as Profile
}

// --- Google Drive export integration (M13.1) --------------------------------

// DriveConnectionStatus is the wire shape of GET /integrations/google-drive. It
// carries no token material — only whether the user has connected Drive and,
// when connected, when and (once Epic 03 resolves it) the target folder id.
export interface DriveConnectionStatus {
  connected: boolean
  connected_at?: string
  folder_id?: string
}

// driveConnectUrl starts the Drive authorization flow (M13.1 S1). Like sign-in
// it is a top-level browser navigation (the OAuth redirect dance), so the UI
// navigates the whole page here rather than fetching it. On return the backend
// redirects to /profile?drive=connected or /profile?drive_error=<code>.
export const driveConnectUrl = apiUrl('/integrations/google-drive/connect')

// fetchDriveConnection reads the signed-in user's Drive connection status. A 401
// throws UnauthorizedError (central re-auth). When the integration isn't
// available (endpoint unconfigured/unregistered → non-2xx other than 401) it
// resolves to a disconnected status rather than throwing, so the UI degrades to
// "not connected" instead of erroring.
export async function fetchDriveConnection(signal?: AbortSignal): Promise<DriveConnectionStatus> {
  const res = await apiFetch('/integrations/google-drive', { signal })
  if (res.status === 401) {
    throw new UnauthorizedError()
  }
  if (!res.ok) {
    return { connected: false }
  }
  return (await res.json()) as DriveConnectionStatus
}

// disconnectDrive revokes and removes the user's Drive connection (POST
// /integrations/google-drive/disconnect). A 401 throws UnauthorizedError; any
// other non-2xx throws a generic Error so the UI can show a retry.
export async function disconnectDrive(): Promise<void> {
  const res = await apiFetch('/integrations/google-drive/disconnect', { method: 'POST' })
  if (res.status === 401) {
    throw new UnauthorizedError()
  }
  if (!res.ok) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
}

// ExportResult is the wire shape of a successful trip export (M13.4): links to
// the created/updated Google Doc and its folder, plus when it was exported.
export interface ExportResult {
  doc_url: string
  folder_url: string
  exported_at: string
}

// ExportOptions are the toggles sent with an export. Omitted fields default to
// on server-side; folderId (from the Google Picker) overrides the default folder.
export interface ExportOptions {
  includePhotos?: boolean
  includeBudget?: boolean
  folderId?: string
}

// DriveActionRequiredError marks a 409 from the export endpoint that needs the
// user to (re)connect Google Drive. code is 'drive_not_connected' (never
// connected) or 'drive_reconnect_required' (grant revoked); the UI shows a
// connect/reconnect action accordingly.
export class DriveActionRequiredError extends Error {
  code: string
  constructor(code: string) {
    super(code)
    this.name = 'DriveActionRequiredError'
    this.code = code
  }
}

// An export with many photos outlasts a single request, so the API answers 202
// while it is still running and the client asks again. Each answer is normally a
// long poll (the API holds it for up to ~40s); one that comes back sooner is
// followed by a pause, so nothing in between can turn this into a tight loop.
const EXPORT_GIVE_UP_MS = 6 * 60_000
const EXPORT_PAUSE_MS = 2_000
const EXPORT_MAX_FAILED_POLLS = 5

// requestExport starts an export and waits for it to end, returning the final
// response. While polling, a dropped connection (a phone that locked its screen,
// say) or a gateway error is retried a few times: the export carries on without
// us. It gives up only on an answer that the export is still running, so a phone
// that slept past the limit still asks once more and gets its document.
async function requestExport(path: string, opts: ExportOptions): Promise<Response> {
  const giveUpAt = Date.now() + EXPORT_GIVE_UP_MS
  const started = await apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  })
  if (started.status !== 202) return started

  const { since } = (await started.json()) as { since: string }
  const pollPath = `${path}?since=${encodeURIComponent(since)}`
  let failedPolls = 0
  for (;;) {
    const askedAt = Date.now()
    try {
      const res = await apiFetch(pollPath)
      if (res.status === 202) {
        if (askedAt >= giveUpAt) throw new ExportTimeoutError()
        failedPolls = 0
      } else if (res.status === 503 || res.status === 504) {
        // These come from the hosting layer; the API reports its own failures
        // with other statuses.
        if (++failedPolls >= EXPORT_MAX_FAILED_POLLS) return res
      } else {
        return res
      }
    } catch (err) {
      if (err instanceof ExportTimeoutError) throw err
      if (++failedPolls >= EXPORT_MAX_FAILED_POLLS) throw err
    }
    if (Date.now() - askedAt < EXPORT_PAUSE_MS) {
      await new Promise((resolve) => setTimeout(resolve, EXPORT_PAUSE_MS))
    }
  }
}

class ExportTimeoutError extends Error {
  constructor() {
    super('export timed out')
    this.name = 'ExportTimeoutError'
  }
}

// exportTripToGoogleDoc exports a trip to a Google Doc in the user's Drive
// (POST /trips/:id/export/google-doc). A 401 throws UnauthorizedError; a 409
// throws DriveActionRequiredError (connect/reconnect); any other non-2xx throws
// a generic Error so the UI can offer a retry.
export async function exportTripToGoogleDoc(
  tripId: string,
  opts: ExportOptions = {},
): Promise<ExportResult> {
  const res = await requestExport(`/trips/${tripId}/export/google-doc`, opts)
  if (res.status === 401) {
    throw new UnauthorizedError()
  }
  if (res.status === 409) {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
    throw new DriveActionRequiredError(body?.error?.code ?? 'drive_not_connected')
  }
  if (!res.ok) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
  return (await res.json()) as ExportResult
}

// NoTripsError marks the 422 the all-trips export returns when the user has no
// trips to export — the UI shows a friendly note rather than a generic failure.
export class NoTripsError extends Error {
  constructor() {
    super('no trips to export')
    this.name = 'NoTripsError'
  }
}

// exportAllTripsToGoogleDoc exports every trip the user can see into one combined
// Google Doc (POST /export/all/google-doc), with a cover, a contents list, and a
// per-trip section the Docs outline pane lists. Same error contract as the
// single-trip export, plus a 422 → NoTripsError when there are no trips.
export async function exportAllTripsToGoogleDoc(opts: ExportOptions = {}): Promise<ExportResult> {
  const res = await requestExport('/export/all/google-doc', opts)
  if (res.status === 401) {
    throw new UnauthorizedError()
  }
  if (res.status === 409) {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
    throw new DriveActionRequiredError(body?.error?.code ?? 'drive_not_connected')
  }
  if (res.status === 422) {
    throw new NoTripsError()
  }
  if (!res.ok) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
  return (await res.json()) as ExportResult
}

// --- Trips (M03.5 S1) -------------------------------------------------------

// Trip is the wire shape of a single trip returned by GET /trips.
export interface Trip {
  id: string
  owner_id: string
  name: string
  destinations: string[]
  start_date: string
  end_date: string
  base_currency: string
  // cover is the stored reference (a gs:// object key for an uploaded cover, or an
  // external URL). It is round-tripped unchanged on edit and is not directly
  // loadable — display uses cover_url instead.
  cover: string
  // cover_url is the browser-loadable image URL derived server-side from cover: a
  // short-lived signed URL for an uploaded cover, an external URL passed through,
  // or "" when there is no cover. Read-only; never sent back to the server.
  cover_url?: string
  // continent is the user-set continent tag, "" when unset. One of the fixed
  // continent slugs (see lib/continents); used to filter the Past-trips list.
  continent?: string
  status: string
  created_at: string
  updated_at: string
  is_current: boolean
}

// TripsResponse is the bucketed shape of GET /trips — trips grouped by the
// server into Current / Upcoming / Past (archived trips are excluded).
export interface TripsResponse {
  current: Trip[]
  upcoming: Trip[]
  past: Trip[]
}

// fetchTrips loads the signed-in user's trips from GET /trips. It throws
// UnauthorizedError on 401 and a generic Error on other failures.
// Set VITE_USE_MOCK_TRIPS=true in .env.local to return local mock data instead.
export async function fetchTrips(signal?: AbortSignal): Promise<TripsResponse> {
  if (import.meta.env.VITE_USE_MOCK_TRIPS === 'true') {
    const { mockTripsResponse } = await import('./mock-trips')
    return mockTripsResponse
  }
  const res = await apiFetch('/trips', { signal })
  if (res.status === 401) {
    throw new UnauthorizedError()
  }
  if (!res.ok) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
  return (await res.json()) as TripsResponse
}

// TripInput is the editable fields sent to POST /trips or PATCH /trips/:id.
export interface TripInput {
  name: string
  destinations: string[]
  start_date: string
  end_date: string
  cover: string
  continent: string
}

// TripValidationError carries the API's 400 message so the form can surface it.
export class TripValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TripValidationError'
  }
}

// TripShrinkConflictError is returned when a PATCH would remove days that hold
// data (409 days_have_data). count is how many days would be removed. Retry with
// forceShrink: true after user confirmation to proceed.
export class TripShrinkConflictError extends Error {
  count: number
  constructor(count: number) {
    super(`${count} day(s) hold data`)
    this.name = 'TripShrinkConflictError'
    this.count = count
  }
}

// createTrip calls POST /trips and returns the new trip. Throws TripValidationError
// on 400 and UnauthorizedError on 401.
export async function createTrip(input: TripInput): Promise<Trip> {
  const res = await apiFetch('/trips', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new TripValidationError(body?.error?.message ?? 'Invalid trip')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Trip
}

// updateTrip calls PATCH /trips/:id. Set forceShrink to true after user
// confirmation when TripShrinkConflictError is thrown.
export async function updateTrip(id: string, input: TripInput, forceShrink = false): Promise<Trip> {
  const res = await apiFetch(`/trips/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, force_shrink: forceShrink }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new TripValidationError(body?.error?.message ?? 'Invalid trip')
  }
  if (res.status === 409) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    const msg = body?.error?.message ?? ''
    const match = /^(\d+) day/.exec(msg)
    throw new TripShrinkConflictError(match ? parseInt(match[1], 10) : 1)
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Trip
}

// uploadTripCover uploads an image as the trip's cover (POST /trips/:id/cover,
// multipart/form-data, field "cover") and returns the updated trip carrying a
// fresh, browser-loadable cover_url. Throws TripValidationError on a rejected
// file (413 too large / 422 unsupported type) and UnauthorizedError on 401.
export async function uploadTripCover(id: string, file: File): Promise<Trip> {
  const form = new FormData()
  form.append('cover', file)
  const res = await apiFetch(`/trips/${id}/cover`, { method: 'POST', body: form })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 413) throw new TripValidationError('That image is too large (max 10 MB).')
  if (res.status === 422) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new TripValidationError(body?.error?.message ?? 'That file is not a supported image.')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Trip
}

// deleteTripCover removes the trip's cover (DELETE /trips/:id/cover) and returns
// the updated trip.
export async function deleteTripCover(id: string): Promise<Trip> {
  const res = await apiFetch(`/trips/${id}/cover`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Trip
}

// archiveTrip calls POST /trips/:id/archive. The trip stays in the database but
// is excluded from active buckets. Only the owner may archive (server enforced).
export async function archiveTrip(id: string): Promise<Trip> {
  const res = await apiFetch(`/trips/${id}/archive`, { method: 'POST' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Trip
}

// deleteTrip calls DELETE /trips/:id, which cascades to days and owned data.
// Only the owner may delete (server enforced).
export async function deleteTrip(id: string): Promise<void> {
  const res = await apiFetch(`/trips/${id}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// signOut ends the session server-side (clears the cookie, Epic 03). It resolves
// regardless of the response so the UI can always drop local auth state.
export async function signOut(): Promise<void> {
  try {
    await apiFetch('/auth/logout', { method: 'POST' })
  } catch {
    // Network failure on logout still clears client state — best effort.
  }
}

// --- Days (M03.5 S5, M04.5 S1) ----------------------------------------------

// Stay is the wire shape of a stay embedded in the day response.
export interface Stay {
  id: string
  trip_id: string
  name: string
  location?: string
  check_in?: string
  check_out?: string
  cost?: number
  link?: string
  // paid marks the stay as actually paid for; its cost only counts as spent in
  // the budget when paid, otherwise it's an upcoming estimate (M12.2). Optional
  // so cached day data written before the field existed still parses (treat
  // missing as false).
  paid?: boolean
  // booking_status is none | to_book | booked | paid (paid mirrors it).
  // Optional for cached days written before it existed (see bookingOfStay).
  booking_status?: string
}

// StayInput is the editable payload for creating or updating a stay. Only name
// is required. `id` (optional) is a client-generated UUID for upsert idempotency
// (offline replay). Dates are YYYY-MM-DD; send null to clear an optional field.
export interface StayInput {
  id?: string
  name: string
  location?: string | null
  check_in?: string | null
  check_out?: string | null
  cost?: number | null
  link?: string | null
  paid?: boolean
  booking_status?: string
}

// StayValidationError carries the API's 400 message so the form can show it.
export class StayValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StayValidationError'
  }
}

// StayOverlapError is thrown on 409 — the stay shares a night with an existing
// stay (one accommodation per night, M12.1 S3). The UI messages this distinctly.
export class StayOverlapError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StayOverlapError'
  }
}

// createStay calls POST /trips/:id/stays and returns the new stay. Throws
// StayValidationError on 400, StayOverlapError on 409, UnauthorizedError on 401.
export async function createStay(tripId: string, input: StayInput): Promise<Stay> {
  const res = await apiFetch(`/trips/${tripId}/stays`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 409) throw new StayOverlapError('Another stay already covers those nights')
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new StayValidationError(body?.error?.message ?? 'Invalid stay')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Stay
}

// updateStay calls PATCH /trips/:id/stays/:stayId and returns the updated stay.
// Throws StayValidationError on 400, StayOverlapError on 409, UnauthorizedError
// on 401.
export async function updateStay(tripId: string, stayId: string, input: StayInput): Promise<Stay> {
  const res = await apiFetch(`/trips/${tripId}/stays/${stayId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 409) throw new StayOverlapError('Another stay already covers those nights')
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new StayValidationError(body?.error?.message ?? 'Invalid stay')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Stay
}

// deleteStay calls DELETE /trips/:id/stays/:stayId. Idempotent (204 even if the
// stay is already gone). Throws UnauthorizedError on 401.
export async function deleteStay(tripId: string, stayId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/stays/${stayId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok && res.status !== 204) throw new Error(`API returned HTTP ${res.status}`)
}

// PlanItemKind is the behaviour of a plan item while planning — an activity, a
// leg of transport, a meal, or a plain note/reminder. It is independent of the
// item's budget category (the `type` field) and drives the item's icon, fields,
// and how it sorts on the timeline. 'activity' is the default. (M12.1)
export type PlanItemKind = 'activity' | 'transport' | 'food' | 'note'

// PlanItem is the wire shape of a plan item embedded in the day response.
export interface PlanItem {
  id: string
  trip_id: string
  day_id?: string
  title: string
  // kind is always sent by a current backend, but is optional here because the
  // instant-render cache (IndexedDB) can hold day payloads written before this
  // field shipped. Consumers normalise a missing kind to 'activity'. (M12.1)
  kind?: PlanItemKind
  type?: string
  start_time?: string
  duration?: string
  location?: string
  booking_status?: string
  cost?: number
  link?: string
  // Transport legs (kind === 'transport') carry a from→to and an arrival time;
  // departure is start_time. Optional; unused by other kinds. (M12.1 S2)
  origin?: string
  destination?: string
  arrive_time?: string
  // note is optional free-text context, surfaced on "what happened" items (a
  // thing you actually did, often logged after the fact). Independent of type
  // (budget category) and booking_status. Optional here for the same
  // instant-render cache reason as kind — payloads predating the column omit it.
  note?: string
  // unplanned is true for an item logged after the fact ("log something you
  // did") rather than planned ahead. Lets the Day tab keep the intended plan
  // apart from what happened. Optional/absent → treated as planned (false).
  unplanned?: boolean
  // spontaneous marks an item added on the go that wasn't in the plan; unlike
  // unplanned it stays in the plan list, tagged. Absent on cached payloads.
  spontaneous?: boolean
  sort_order: number
  // actual_order positions the item in the "what happened" list, independent of
  // sort_order (the planned-timeline position) — reordering one leaves the other
  // untouched. Optional here for the instant-render cache reason as above:
  // payloads written before this column shipped omit it; consumers fall back to
  // sort_order when it's absent. (00031)
  actual_order?: number
  status: string
}

// Day is the wire shape of GET /trips/:id/days/:date.
export interface Day {
  id: string
  trip_id: string
  date: string
  index: number
  notes: string
  // title is the traveller's own name for the day; "" (or absent in cached
  // payloads written before it existed) means "use the place name".
  title?: string
  stays: Stay[]
  plan_items: PlanItem[]
}

// setDayTitle sets a day's title (PATCH /trips/:id/days/:date); "" clears it so
// the day goes back to being named after its place. Returns the saved title.
export async function setDayTitle(tripId: string, date: string, title: string): Promise<string> {
  const res = await apiFetch(`/trips/${tripId}/days/${date}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? 'Invalid title')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return ((await res.json()) as { title: string }).title
}

// fetchDay loads a single day by trip ID and YYYY-MM-DD date. Throws
// UnauthorizedError on 401 and a generic Error on other failures.
export async function fetchDay(tripId: string, date: string, signal?: AbortSignal): Promise<Day> {
  const res = await apiFetch(`/trips/${tripId}/days/${date}`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 404) throw new Error('day_not_found')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Day
}

// fetchBacklog loads the ideas backlog (plan items with no day assigned) for a
// trip. Throws UnauthorizedError on 401 and a generic Error on other failures.
export async function fetchBacklog(tripId: string, signal?: AbortSignal): Promise<PlanItem[]> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/backlog`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  const body = (await res.json()) as { items: PlanItem[] }
  return body.items ?? []
}

// PlanItemInput is the editable payload for creating or updating a plan item.
// Only title is required; all other fields are optional. Omit day_id to create
// a backlog item (no day assigned).
export interface PlanItemInput {
  // id is an optional client-generated UUID used as the row id (upsert), so a
  // multi-step create (e.g. "log a done item" = create then set-status) can
  // reference the same item id online and offline. Omit it for a plain add.
  id?: string
  title: string
  day_id?: string | null
  kind?: PlanItemKind | null
  type?: string | null
  start_time?: string | null
  duration?: string | null
  location?: string | null
  booking_status?: string | null
  cost?: number | null
  link?: string | null
  origin?: string | null
  destination?: string | null
  arrive_time?: string | null
  note?: string | null
  unplanned?: boolean
}

// PlanItemValidationError carries the API's 400 message so the form can show it.
export class PlanItemValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanItemValidationError'
  }
}

// createPlanItem calls POST /trips/:id/plan-items and returns the new item.
// Throws PlanItemValidationError on 400 and UnauthorizedError on 401.
export async function createPlanItem(tripId: string, input: PlanItemInput): Promise<PlanItem> {
  const res = await apiFetch(`/trips/${tripId}/plan-items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new PlanItemValidationError(body?.error?.message ?? 'Invalid plan item')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PlanItem
}

// updatePlanItem calls PATCH /trips/:id/plan-items/:itemId and returns the
// updated item. Throws PlanItemValidationError on 400 and UnauthorizedError on 401.
export async function updatePlanItem(
  tripId: string,
  itemId: string,
  input: PlanItemInput,
): Promise<PlanItem> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/${itemId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new PlanItemValidationError(body?.error?.message ?? 'Invalid plan item')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PlanItem
}

// reorderPlanItems sends the new sort order for all plan items in a day.
// item_ids must include every item assigned to that day in the desired order.
export async function reorderPlanItems(
  tripId: string,
  dayId: string,
  itemIds: string[],
): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/reorder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_id: dayId, item_ids: itemIds }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// reorderPlanItemsActual sends the new "what happened" order (actual_order) for
// a day's done/logged items, leaving the planned order (sort_order) untouched.
// item_ids is the "what happened" subset in the desired sequence.
export async function reorderPlanItemsActual(
  tripId: string,
  dayId: string,
  itemIds: string[],
): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/reorder-actual`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day_id: dayId, item_ids: itemIds }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// movePlanItem moves a plan item to a different day in the same trip.
export async function movePlanItem(
  tripId: string,
  itemId: string,
  dayId: string,
  startTime?: string,
): Promise<PlanItem> {
  const body: Record<string, string> = { day_id: dayId }
  if (startTime) body.start_time = startTime
  const res = await apiFetch(`/trips/${tripId}/plan-items/${itemId}/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PlanItem
}

// promotePlanItem moves a backlog item to a specific day.
export async function promotePlanItem(
  tripId: string,
  itemId: string,
  dayId: string,
  startTime?: string,
): Promise<PlanItem> {
  const body: Record<string, string> = { day_id: dayId }
  if (startTime) body.start_time = startTime
  const res = await apiFetch(`/trips/${tripId}/plan-items/${itemId}/promote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PlanItem
}

// deletePlanItem permanently removes a plan item (DELETE /trips/:id/plan-items/
// :itemId). Idempotent server-side (204 even if already gone), so a double
// click or a stale row is harmless.
export async function deletePlanItem(tripId: string, itemId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/${itemId}`, {
    method: 'DELETE',
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok && res.status !== 204) throw new Error(`API returned HTTP ${res.status}`)
}

// demotePlanItem moves a plan item back to the backlog (no day assigned).
export async function demotePlanItem(tripId: string, itemId: string): Promise<PlanItem> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/${itemId}/demote`, {
    method: 'POST',
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PlanItem
}

// setPlanItemStatus sets the status of a plan item to one of: planned, done,
// skipped, cancelled. Toggling the same status is idempotent (server-enforced).
// setPlanItemSpontaneous marks a plan item as spontaneous (not part of the
// plan) or not. Only that flag changes.
export async function setPlanItemSpontaneous(
  tripId: string,
  itemId: string,
  spontaneous: boolean,
): Promise<PlanItem> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/${itemId}/spontaneous`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ spontaneous }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PlanItem
}

export async function setPlanItemStatus(
  tripId: string,
  itemId: string,
  status: string,
): Promise<PlanItem> {
  const res = await apiFetch(`/trips/${tripId}/plan-items/${itemId}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PlanItem
}

// --- Budget lines (M05.3 S1) -------------------------------------------------

export const BUDGET_CATEGORIES = ['Stays', 'Transport', 'Food', 'Activities', 'Other'] as const
export type BudgetCategory = (typeof BUDGET_CATEGORIES)[number]

// BudgetScope is how a budget line applies: a whole-trip lump ('trip'), a
// per-day allowance applied to every day ('daily'), or an extra on one day
// ('day'). Optional on cached shapes predating the column → treated as 'trip'.
export type BudgetScope = 'trip' | 'daily' | 'day'

export interface BudgetLine {
  id: string
  trip_id: string
  day_id: string | null
  category: BudgetCategory
  scope?: BudgetScope
  planned_amount: number
  actual_amount: number
}

export interface SetBudgetLineInput {
  category: BudgetCategory
  // scope is optional on the trip endpoint: omitted/'trip' sets the whole-trip
  // lump, 'daily' sets the per-day allowance. Ignored on the day endpoint.
  scope?: BudgetScope
  planned_amount: number
}

// setTripBudgetLine upserts a trip-level budget line (no day scope).
export async function setTripBudgetLine(
  tripId: string,
  input: SetBudgetLineInput,
): Promise<BudgetLine> {
  const res = await apiFetch(`/trips/${tripId}/budget-lines`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error('Failed to set trip budget line')
  return (await res.json()) as BudgetLine
}

// setDayBudgetLine upserts a per-day budget line.
export async function setDayBudgetLine(
  tripId: string,
  dayId: string,
  input: SetBudgetLineInput,
): Promise<BudgetLine> {
  const res = await apiFetch(`/trips/${tripId}/days/${dayId}/budget-lines`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error('Failed to set day budget line')
  return (await res.json()) as BudgetLine
}

// --- Cost entries (M05.3 S2) -------------------------------------------------

export interface CostEntry {
  id: string
  trip_id: string
  day_id: string
  plan_item_id: string
  category: BudgetCategory
  amount: number
  note: string
  created_at: string
}

export interface CreateCostEntryInput {
  day_id?: string
  plan_item_id?: string
  category: BudgetCategory
  amount: number
  note?: string
  // With money kept each: who paid it, and whom it was for ('' = split equally).
  paid_by?: string
  for_user?: string
}

export interface UpdateCostEntryInput {
  category: BudgetCategory
  amount: number
  note?: string
  paid_by?: string
  for_user?: string
}

// --- Money: Together or Each person -----------------------------------------
//
// Like the journal and prep: one budget and one pot (Together), or everyone
// with their own budget (the trip's, split evenly) while the app keeps track
// of who paid what, whom it was for, and who owes whom (Each person).

export interface MoneySettings extends PrepSettings {
  // Whose the whole budget is, kept each ('' = the trip's split evenly).
  budget_for: string
}

export async function fetchMoneySettings(
  tripId: string,
  signal?: AbortSignal,
): Promise<MoneySettings> {
  const res = await apiFetch(`/trips/${tripId}/money/settings`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return { ...DEFAULT_MONEY_SETTINGS, ...((await res.json()) as Partial<MoneySettings>) }
}

async function moneyWrite<T>(
  tripId: string,
  path: string,
  method: string,
  body?: object,
): Promise<T> {
  const res = await apiFetch(`/trips/${tripId}/money/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (res.status === 204 ? undefined : await res.json()) as T
}

// setMoneyMode switches the trip between Together and Each person (owner
// only). Switching to each: existing_for makes everything booked and spent so
// far one person's ('' or left out = split equally); budget_for makes the
// whole budget one person's ('' = split evenly; left out = unchanged).
export async function setMoneyMode(
  tripId: string,
  mode: JournalMode,
  opts: { existing_for?: string; budget_for?: string } = {},
): Promise<MoneySettings> {
  return {
    ...DEFAULT_MONEY_SETTINGS,
    ...(await moneyWrite<MoneySettings>(tripId, 'settings', 'PUT', { mode, ...opts })),
  }
}

// setMoneyPrivate keeps your own spending to yourself, or shows it again.
export async function setMoneyPrivate(tripId: string, isPrivate: boolean): Promise<MoneySettings> {
  return {
    ...DEFAULT_MONEY_SETTINGS,
    ...(await moneyWrite<MoneySettings>(tripId, 'privacy', 'PUT', { private: isPrivate })),
  }
}

export type CostKind = 'expense' | 'plan_item' | 'stay' | 'package'

// MoneyItem is one cost of the trip with who paid it ('' = not known / not
// paid yet) and whom it was for ('' = split equally).
export interface MoneyItem {
  kind: CostKind
  id: string
  label: string
  category: string
  day_id: string
  amount: number
  happened: boolean
  paid_by: string
  for_user: string
}

export interface PersonMoney {
  user_id: string
  share: number // what's theirs: own costs + their part of shared ones
  paid: number // what left their wallet
  budget: number
  share_by_category: Record<string, number>
  budget_by_category: Record<string, number>
}

export interface BalanceOwed {
  from: string
  to: string
  amount: number
}

export interface MoneySettlement {
  id: string
  from: string
  to: string
  amount: number
  created_at: string
}

export interface TripMoney extends MoneySettings {
  writers: string[]
  items: MoneyItem[]
  people: PersonMoney[]
  balances: BalanceOwed[]
  settlements: MoneySettlement[]
}

// fetchTripMoney loads the trip's money split by person (GET /money).
export async function fetchTripMoney(tripId: string, signal?: AbortSignal): Promise<TripMoney> {
  const res = await apiFetch(`/trips/${tripId}/money`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as TripMoney
}

// setCostOwner says who paid one cost and whom it was for.
export function setCostOwner(
  tripId: string,
  owner: { kind: CostKind; id: string; paid_by: string; for_user: string },
): Promise<unknown> {
  return moneyWrite(tripId, 'owners', 'PUT', owner)
}

// addSettlement records from paying to back (the app never moves money).
export function addSettlement(
  tripId: string,
  s: { from: string; to: string; amount: number },
): Promise<MoneySettlement> {
  return moneyWrite<MoneySettlement>(tripId, 'settlements', 'POST', s)
}

// deleteSettlement removes a paying-back record.
export function deleteSettlement(tripId: string, id: string): Promise<void> {
  return moneyWrite<void>(tripId, `settlements/${id}`, 'DELETE')
}

// listCostEntries calls GET /trips/:id/cost-entries and returns the trip's
// manually-logged expenses (ad-hoc costs, optionally pinned to a day).
export async function listCostEntries(tripId: string, signal?: AbortSignal): Promise<CostEntry[]> {
  const res = await apiFetch(`/trips/${tripId}/cost-entries`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  const body = (await res.json()) as { entries?: CostEntry[] }
  return body.entries ?? []
}

// createCostEntry calls POST /trips/:id/cost-entries.
export async function createCostEntry(
  tripId: string,
  input: CreateCostEntryInput,
): Promise<CostEntry> {
  const res = await apiFetch(`/trips/${tripId}/cost-entries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error('Failed to create cost entry')
  return (await res.json()) as CostEntry
}

// updateCostEntry calls PATCH /trips/:id/cost-entries/:entryId.
export async function updateCostEntry(
  tripId: string,
  entryId: string,
  input: UpdateCostEntryInput,
): Promise<CostEntry> {
  const res = await apiFetch(`/trips/${tripId}/cost-entries/${entryId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error('Failed to update cost entry')
  return (await res.json()) as CostEntry
}

// deleteCostEntry calls DELETE /trips/:id/cost-entries/:entryId.
export async function deleteCostEntry(tripId: string, entryId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/cost-entries/${entryId}`, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to delete cost entry')
}

// --- Roll-up (M05.3 display) -------------------------------------------------

export interface BudgetRollup {
  trip_total: number
  by_category: Record<string, number>
  by_day: Record<string, number>
  by_day_category: Record<string, Record<string, number>>
  // Estimated (upcoming) amounts: not-yet-happened costs — idea/planned items
  // and unpaid stays. Optional so a rollup cached before M12.2 still parses.
  estimated_trip_total?: number
  estimated_by_category?: Record<string, number>
  estimated_by_day?: Record<string, number>
  // Raw per-scope planned amounts. The client composes effective budgets from
  // these (day = daily + day extra; trip = lump + daily×days + extras).
  // planned_by_category / planned_trip_total are the whole-trip lumps.
  planned_trip_total: number
  planned_by_category: Record<string, number>
  // planned_by_day / planned_by_day_category are the single-day extras.
  planned_by_day: Record<string, number>
  planned_by_day_category?: Record<string, Record<string, number>>
  // daily_by_category is the per-day allowance per category (applies every day).
  daily_by_category?: Record<string, number>
  // Packages (one price covering several days) counted once: what's paid is
  // already in trip_total, the unpaid rest in estimated_trip_total. Optional so
  // a rollup cached before packages existed still parses.
  package_spent?: number
  package_estimated?: number
}

// --- Packages (one price covering several days, e.g. a tour) -----------------

// PackageInclude is something a package says it covers.
export type PackageInclude =
  | 'beds'
  | 'transport'
  | 'meals'
  | 'guide'
  | 'fees'
  | 'activities'
  | 'flights'

// TripPackage is the wire shape of a package. Its total is counted once in the
// money totals; the stays and plan items it covers (stay_ids / plan_item_ids)
// show "Included", and their own cost is an extra on top.
export interface TripPackage {
  id: string
  trip_id: string
  name: string
  provider: string
  link: string
  // The budget category it counts toward (default Other).
  category: BudgetCategory
  total_cost: number
  paid_amount: number
  balance_due: string | null
  start_date: string
  end_date: string
  includes: PackageInclude[]
  stay_ids: string[]
  plan_item_ids: string[]
  created_at: string
  updated_at: string
}

// PackageInput creates a package (name, total_cost, start_date, end_date
// required) or, with every field optional, partially updates one. stay_ids /
// plan_item_ids replace the links of that kind; balance_due: null clears it.
export interface PackageInput {
  name?: string
  provider?: string
  link?: string
  category?: BudgetCategory
  total_cost?: number
  paid_amount?: number
  balance_due?: string | null
  start_date?: string
  end_date?: string
  includes?: PackageInclude[]
  stay_ids?: string[]
  plan_item_ids?: string[]
}

async function packageError(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
  return new Error(body?.error?.message ?? `API returned HTTP ${res.status}`)
}

// fetchPackages loads a trip's packages (GET /trips/:id/packages).
export async function fetchPackages(tripId: string, signal?: AbortSignal): Promise<TripPackage[]> {
  const res = await apiFetch(`/trips/${tripId}/packages`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as TripPackage[]
}

// createPackage adds a package (POST /trips/:id/packages).
export async function createPackage(tripId: string, input: PackageInput): Promise<TripPackage> {
  const res = await apiFetch(`/trips/${tripId}/packages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw await packageError(res)
  return (await res.json()) as TripPackage
}

// updatePackage partially updates a package (PATCH /trips/:id/packages/:pid).
export async function updatePackage(
  tripId: string,
  packageId: string,
  input: PackageInput,
): Promise<TripPackage> {
  const res = await apiFetch(`/trips/${tripId}/packages/${packageId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw await packageError(res)
  return (await res.json()) as TripPackage
}

// deletePackage removes a package (DELETE /trips/:id/packages/:pid). Its items
// go back to being priced on their own. A 404 (already gone) counts as success.
export async function deletePackage(tripId: string, packageId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/packages/${packageId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok && res.status !== 404) throw await packageError(res)
}

// fetchBudgetRollup calls GET /trips/:id/budget/rollup.
export async function fetchBudgetRollup(
  tripId: string,
  signal?: AbortSignal,
): Promise<BudgetRollup> {
  const res = await apiFetch(`/trips/${tripId}/budget/rollup`, { signal })
  if (!res.ok) throw new Error('Failed to fetch budget rollup')
  return (await res.json()) as BudgetRollup
}

// --- Journal entries (M06.4 S1) ------------------------------------------------

// JournalEntry is the wire shape of a single day's journal entry.
export interface JournalEntry {
  id: string
  day_id: string
  author_id: string
  // Whose entry this is: '' for the trip's shared (Together) entry, else the
  // person keeping it as their own (a journal each). Absent in older caches.
  owner_id?: string
  body: string // plain text; stored server-side as {"text":"..."} JSONB
  created_at: string
  updated_at: string
}

// JournalEntryInput is the editable payload for upserting a day's entry.
export interface JournalEntryInput {
  body?: string
}

// JournalEntryNotFoundError is returned by fetchJournalEntry when the day has
// no entry yet (404 entry_not_found).
export class JournalEntryNotFoundError extends Error {
  constructor() {
    super('journal entry not found')
    this.name = 'JournalEntryNotFoundError'
  }
}

// RawJournalEntry is the shape the server sends; body is a JSONB envelope.
type RawJournalEntry = {
  id: string
  day_id: string
  author_id: string
  owner_id?: string
  body: { text?: string } | string
  created_at: string
  updated_at: string
}

// parseJournalEntry normalises the server's raw response into the client-facing
// JournalEntry shape. Centralised here so fetchJournalEntry and
// upsertJournalEntry don't duplicate the body-envelope logic.
function parseJournalEntry(raw: RawJournalEntry): JournalEntry {
  return {
    id: raw.id,
    day_id: raw.day_id,
    author_id: raw.author_id,
    owner_id: raw.owner_id ?? '',
    body: typeof raw.body === 'string' ? raw.body : (raw.body?.text ?? ''),
    created_at: raw.created_at,
    updated_at: raw.updated_at,
  }
}

// fetchJournalEntry loads the journal entry for a day. Throws
// JournalEntryNotFoundError when none exists yet (404), UnauthorizedError on
// 401, and a generic Error otherwise.
export async function fetchJournalEntry(
  tripId: string,
  dayId: string,
  signal?: AbortSignal,
): Promise<JournalEntry> {
  const res = await apiFetch(`/trips/${tripId}/days/${dayId}/journal`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 404) throw new JournalEntryNotFoundError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return parseJournalEntry((await res.json()) as RawJournalEntry)
}

// upsertJournalEntry idempotently creates or updates the day's journal entry.
// Returns the saved entry. Throws UnauthorizedError on 401. The request is
// dropped after 15 s (when callers give up waiting and keep the text for
// later), so it can't still arrive after a newer text.
export async function upsertJournalEntry(
  tripId: string,
  dayId: string,
  input: JournalEntryInput,
): Promise<JournalEntry> {
  const body = {
    body: { text: input.body ?? '' },
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await apiFetch(`/trips/${tripId}/days/${dayId}/journal`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (res.status === 401) throw new UnauthorizedError()
    if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
    return parseJournalEntry((await res.json()) as RawJournalEntry)
  } finally {
    clearTimeout(timer)
  }
}

// --- Journal: Together or Each person ----------------------------------------
//
// A trip keeps its journal Together (one shared entry per day) or Each person
// (everyone writes their own days and collects their own People notes). The
// journal endpoints above always read and write the entry you edit; the others
// of a day are read with listOtherEntries. Anyone can keep their own private.

export type JournalMode = 'together' | 'each'

export interface JournalSettings {
  mode: JournalMode
  // Whether your own journal is private (only you see it).
  private: boolean
  // Everyone keeping their journal private on the trip.
  private_users: string[]
  // A day has someone's own entry (also after switching back to Together), so
  // there are other people's days to read.
  has_own_entries: boolean
}

export const DEFAULT_JOURNAL_SETTINGS: JournalSettings = {
  mode: 'together',
  private: false,
  private_users: [],
  has_own_entries: false,
}

// fetchJournalSettings loads how the trip keeps its journal.
export async function fetchJournalSettings(
  tripId: string,
  signal?: AbortSignal,
): Promise<JournalSettings> {
  const res = await apiFetch(`/trips/${tripId}/journal/settings`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return { ...DEFAULT_JOURNAL_SETTINGS, ...((await res.json()) as Partial<JournalSettings>) }
}

async function putJournalSetting(
  tripId: string,
  path: string,
  body: object,
): Promise<JournalSettings> {
  const res = await apiFetch(`/trips/${tripId}/journal/${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return { ...DEFAULT_JOURNAL_SETTINGS, ...((await res.json()) as Partial<JournalSettings>) }
}

// setJournalMode switches the trip between Together and Each person (owner only).
export function setJournalMode(tripId: string, mode: JournalMode): Promise<JournalSettings> {
  return putJournalSetting(tripId, 'settings', { mode })
}

// setJournalPrivate makes your own journal private, or readable by the trip again.
export function setJournalPrivate(tripId: string, isPrivate: boolean): Promise<JournalSettings> {
  return putJournalSetting(tripId, 'privacy', { private: isPrivate })
}

// JournalVoice is one other entry of a day to read: the shared entry (owner_id
// '') or someone's own, with its photos.
export interface JournalVoice {
  id: string
  owner_id: string
  author_id: string
  body: string
  updated_at: string
  photos: Photo[]
}

// listOtherEntries returns the day's entries other than the one you edit that
// you may read (GET …/journal/others).
export async function listOtherEntries(
  tripId: string,
  dayId: string,
  signal?: AbortSignal,
): Promise<JournalVoice[]> {
  const res = await apiFetch(`/trips/${tripId}/days/${dayId}/journal/others`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  const raw = (await res.json()) as {
    voices: (RawJournalEntry & { photos?: Photo[] })[]
  }
  return (raw.voices ?? []).map((v) => {
    const e = parseJournalEntry(v)
    return {
      id: e.id,
      owner_id: e.owner_id ?? '',
      author_id: e.author_id,
      body: e.body,
      updated_at: e.updated_at,
      photos: v.photos ?? [],
    }
  })
}

// --- Photos (M06.4 S2) ---------------------------------------------------------

// Photo is the wire shape of a single attached photo.
export interface Photo {
  id: string
  journal_entry_id: string
  storage_url: string
  /** Left out by the server when there isn't one, as are preview and caption. */
  thumbnail_url?: string
  /** Tiny inline base64 data URI (LQIP) shown blurred as an instant placeholder. */
  preview?: string
  caption?: string
  size_bytes: number
  created_at: string
}

// PhotoCapExceededError is thrown when the server rejects an upload because the
// trip's 1 GB photo quota has been reached (413 quota_exceeded).
export class PhotoCapExceededError extends Error {
  serverMessage: string
  constructor(serverMessage: string) {
    super(serverMessage)
    this.name = 'PhotoCapExceededError'
    this.serverMessage = serverMessage
  }
}

// listPhotos loads all photos attached to a day's journal entry (GET …/photos).
// Returns an empty array when the day has no entry yet (404 entry_not_found).
export async function listPhotos(
  tripId: string,
  dayId: string,
  signal?: AbortSignal,
): Promise<Photo[]> {
  const res = await apiFetch(`/trips/${tripId}/days/${dayId}/journal/photos`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 404) return [] // no entry yet — no photos
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Photo[]
}

// uploadPhoto posts a photo file (multipart/form-data) and returns the new Photo.
// Throws PhotoCapExceededError when the trip's 1 GB quota is exceeded (413).
export async function uploadPhoto(
  tripId: string,
  dayId: string,
  file: File,
  caption?: string,
): Promise<Photo> {
  const form = new FormData()
  form.append('photo', file)
  if (caption) form.append('caption', caption)
  const res = await apiFetch(`/trips/${tripId}/days/${dayId}/journal/photos`, {
    method: 'POST',
    body: form,
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 413 || res.status === 422) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    const msg = body?.error?.message ?? 'Upload failed'
    if (res.status === 413) throw new PhotoCapExceededError(msg)
    throw new Error(msg)
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as Photo
}

// deletePhoto removes a photo from the day's entry (DELETE …/photos/:photoId).
export async function deletePhoto(tripId: string, dayId: string, photoId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/days/${dayId}/journal/photos/${photoId}`, {
    method: 'DELETE',
  })
  if (res.status === 401) throw new UnauthorizedError()
  // Already gone (e.g. a queued delete replayed twice): that's what we wanted.
  if (res.status === 404) return
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// --- People notes ----------------------------------------------------------------
//
// Notes (and an optional finger drawing) left in the trip's journal by people the
// traveller met, written on this phone in the locked guest screen.

export interface PeopleNote {
  id: string
  trip_id: string
  day_id: string
  body: string
  author_name: string
  author_from: string
  // Signed link to the PNG drawing; empty when there isn't one.
  drawing_url: string
  // The traveller on whose phone it was written — whose journal it's in when
  // the trip keeps a journal each. Absent in older caches.
  collected_by?: string
  created_at: string
}

// NewPeopleNote is what the guest screen produces. id is generated on the phone
// so a note saved offline can be retried without creating a duplicate.
export interface NewPeopleNote {
  id: string
  body: string
  name: string
  from: string
  drawing?: Blob
}

// listPeople returns every note of the trip, oldest first (GET /trips/:id/people).
export async function listPeople(tripId: string, signal?: AbortSignal): Promise<PeopleNote[]> {
  const res = await apiFetch(`/trips/${tripId}/people`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PeopleNote[]
}

// createPeopleNote saves a note on a day (POST /trips/:id/days/:dayId/people).
// Saving the same id again returns the note already saved.
export async function createPeopleNote(
  tripId: string,
  dayId: string,
  note: NewPeopleNote,
): Promise<PeopleNote> {
  const form = new FormData()
  form.append('id', note.id)
  form.append('body', note.body)
  form.append('name', note.name)
  form.append('from', note.from)
  if (note.drawing) form.append('drawing', note.drawing, 'drawing.png')
  const res = await apiFetch(`/trips/${tripId}/days/${dayId}/people`, {
    method: 'POST',
    body: form,
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 422) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? 'Could not save the note')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PeopleNote
}

// deletePeopleNote removes a note (DELETE /trips/:id/people/:noteId).
export async function deletePeopleNote(tripId: string, noteId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/people/${noteId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  // Already gone (e.g. a queued delete replayed twice): that's what we wanted.
  if (res.status === 404) return
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// --- Translation ---------------------------------------------------------------

export interface Translation {
  text: string
  // The language the text was detected in (e.g. "pt"); "" for an empty text.
  source: string
}

// TranslationUnavailableError: the server can't translate right now (not set
// up, or over today's limit) — distinct from being offline.
export class TranslationUnavailableError extends Error {
  constructor(message = 'Translation is not available right now') {
    super(message)
    this.name = 'TranslationUnavailableError'
  }
}

// translateTexts translates texts into target (POST /translate), one result per
// text, in order.
export async function translateTexts(
  texts: string[],
  target: string,
  signal?: AbortSignal,
): Promise<Translation[]> {
  const res = await apiFetch('/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ texts, target }),
    signal,
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 503 || res.status === 429) throw new TranslationUnavailableError()
  if (!res.ok) throw new Error(`translate failed: HTTP ${res.status}`)
  return ((await res.json()) as { translations: Translation[] }).translations
}

// --- Trip photo usage (M06.4 S3) -----------------------------------------------

// TripUsage is the wire shape of GET /trips/:id/usage.
export interface TripUsage {
  used_bytes: number
  cap_bytes: number
  near_cap: boolean
  used_pct: number
}

// fetchTripUsage loads the per-trip photo storage usage from GET /trips/:id/usage.
// Throws UnauthorizedError on 401 and a generic Error otherwise.
export async function fetchTripUsage(tripId: string, signal?: AbortSignal): Promise<TripUsage> {
  const res = await apiFetch(`/trips/${tripId}/usage`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as TripUsage
}

// --- Sharing (M08.4) --------------------------------------------------------

// TripRole is the role a member holds on a trip.
export type TripRole = 'owner' | 'editor' | 'viewer'

// TripMember is a single membership returned by GET /trips/:id/memberships.
// email/name/avatar are the member's display identity (resolved server-side from
// their profile); optional so older cached responses and tests stay valid.
export interface TripMember {
  id: string
  trip_id: string
  user_id: string
  role: TripRole
  email?: string
  name?: string
  avatar?: string
}

// TripInvitation is a single invitation returned by GET /trips/:id/invitations.
export interface TripInvitation {
  id: string
  trip_id: string
  email: string
  role: TripRole
  status: 'sent' | 'accepted' | 'revoked'
}

// SharingData bundles the members and invitations for the sharing surface.
export interface SharingData {
  members: TripMember[]
  invitations: TripInvitation[]
}

// fetchSharingData loads the members and invitations for a trip. Throws
// UnauthorizedError on 401; non-owners get an empty invitations array (403).
export async function fetchSharingData(tripId: string, signal?: AbortSignal): Promise<SharingData> {
  const [membersRes, invitationsRes] = await Promise.all([
    apiFetch(`/trips/${tripId}/memberships`, { signal }),
    apiFetch(`/trips/${tripId}/invitations`, { signal }),
  ])
  if (membersRes.status === 401) throw new UnauthorizedError()
  if (!membersRes.ok) throw new Error(`API returned HTTP ${membersRes.status}`)

  const membersBody = (await membersRes.json()) as { members: TripMember[] }

  if (invitationsRes.status === 401) throw new UnauthorizedError()
  // Non-owners get 403 on invitations — return empty list gracefully.
  let invitations: TripInvitation[] = []
  if (invitationsRes.ok) {
    const invBody = (await invitationsRes.json()) as { invitations: TripInvitation[] }
    invitations = invBody.invitations ?? []
  }

  return {
    members: membersBody.members ?? [],
    invitations,
  }
}

// PendingInvitation is a still-pending invitation waiting for the signed-in
// user, returned by GET /invitations (the in-app inbox).
export interface PendingInvitation {
  id: string
  trip_id: string
  trip_name: string
  role: TripRole
}

// fetchMyInvitations loads the invitations addressed to the signed-in user's
// email that they haven't accepted yet (GET /invitations). This is how an
// invited person discovers a shared trip in-app without relying on the email.
export async function fetchMyInvitations(signal?: AbortSignal): Promise<PendingInvitation[]> {
  const res = await apiFetch('/invitations', { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  const body = (await res.json()) as { invitations: PendingInvitation[] }
  return body.invitations ?? []
}

// acceptInvitation accepts one of the caller's pending invitations by id
// (POST /invitations/:id/accept), joining the trip. Throws UnauthorizedError on
// 401 and a message-bearing Error on other failures.
export async function acceptInvitation(invitationId: string): Promise<void> {
  const res = await apiFetch(`/invitations/${invitationId}/accept`, { method: 'POST' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `API returned HTTP ${res.status}`)
  }
}

// declineInvitation declines one of the caller's pending invitations by id
// (POST /invitations/:id/decline). This removes the invite from the caller's
// inbox and from the trip owner's pending-invites list. Throws UnauthorizedError
// on 401 and a message-bearing Error on other failures.
export async function declineInvitation(invitationId: string): Promise<void> {
  const res = await apiFetch(`/invitations/${invitationId}/decline`, { method: 'POST' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `API returned HTTP ${res.status}`)
  }
}

// sendInvitation calls POST /trips/:id/invitations. Throws UnauthorizedError on
// 401 and a generic Error on other failures.
export async function sendInvitation(
  tripId: string,
  email: string,
  role: 'editor' | 'viewer',
): Promise<TripInvitation> {
  const res = await apiFetch(`/trips/${tripId}/invitations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, role }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `API returned HTTP ${res.status}`)
  }
  return (await res.json()) as TripInvitation
}

// revokeInvitation calls DELETE /trips/:id/invitations/:invitationId.
export async function revokeInvitation(tripId: string, invitationId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/invitations/${invitationId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// changeMemberRole calls PATCH /trips/:id/memberships/:userId.
export async function changeMemberRole(
  tripId: string,
  userId: string,
  role: 'editor' | 'viewer',
): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/memberships/${userId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// revokeMember calls DELETE /trips/:id/memberships/:userId.
export async function revokeMember(tripId: string, userId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/memberships/${userId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// datesInRange returns YYYY-MM-DD strings for every calendar date in [start, end],
// derived client-side from the trip's start_date and end_date strings. Matches the
// server's day generation so the shell can navigate without an extra API call.
// Dates are parsed as UTC noon to avoid DST/timezone boundary drift.
export function datesInRange(startDate: string, endDate: string): string[] {
  const dates: string[] = []
  // Parse as UTC noon so toISOString().slice(0,10) always returns the input date
  // regardless of the client's local timezone offset.
  const toMs = (s: string) => new Date(s + 'T12:00:00Z').getTime()
  const endMs = toMs(endDate)
  for (let ms = toMs(startDate); ms <= endMs; ms += 86_400_000) {
    dates.push(new Date(ms).toISOString().slice(0, 10))
  }
  return dates
}

// --- Geo proxy (M07.3) -------------------------------------------------------

// LatLng is a geographic coordinate pair returned by the geo proxy.
export interface LatLng {
  lat: number
  lng: number
}

// DayRouteResponse is the wire shape of POST /geo/day-route. `waypoints` is the
// same length as the requested locations and in the same order; an entry is null
// when its location was empty or couldn't be geocoded, so waypoints[i] always
// pairs with locations[i] (a middle stop that fails to resolve leaves a null hole
// rather than shifting every later coordinate onto the wrong stop).
export interface DayRouteResponse {
  waypoints: (LatLng | null)[]
}

// fetchDayRoute posts an ordered list of location strings to the geo proxy and
// returns geocoded waypoints, one per input location in order. Locations without
// a resolvable address come back as null (never dropped), so callers can pair
// waypoints[i] with their i-th stop. Throws UnauthorizedError on 401.
export async function fetchDayRoute(
  locations: string[],
  signal?: AbortSignal,
): Promise<DayRouteResponse> {
  const res = await apiFetch('/geo/day-route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locations }),
    signal,
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`day-route failed: HTTP ${res.status}`)
  return (await res.json()) as DayRouteResponse
}

// geocodeLocation resolves a single free-text location to coordinates via the
// geo proxy (GET /geo/geocode). Returns the LatLng when the address resolves,
// or null when the location cannot be found (HTTP 404) — this is the "not a real
// place" signal the location field uses for live feedback. Throws
// UnauthorizedError on 401 and a generic Error on other failures so callers can
// distinguish "not found" (expected) from "couldn't check" (transient).
export async function geocodeLocation(
  location: string,
  signal?: AbortSignal,
): Promise<LatLng | null> {
  const res = await apiFetch(`/geo/geocode?location=${encodeURIComponent(location)}`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`geocode failed: HTTP ${res.status}`)
  return (await res.json()) as LatLng
}

// Suggestion is a single place-autocomplete prediction from GET /geo/autocomplete.
// description is the human-readable label shown in the dropdown; place_id is
// Google's stable identifier (kept for future use — details lookups etc.).
export interface Suggestion {
  description: string
  place_id: string
}

// fetchAutocomplete returns place predictions for a partial location string,
// powering the plan form's location suggestions. Returns an empty array when
// there are no matches. Throws UnauthorizedError on 401.
export async function fetchAutocomplete(
  input: string,
  signal?: AbortSignal,
): Promise<Suggestion[]> {
  const res = await apiFetch(`/geo/autocomplete?input=${encodeURIComponent(input)}`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`autocomplete failed: HTTP ${res.status}`)
  const data = (await res.json()) as { suggestions?: Suggestion[] }
  return data.suggestions ?? []
}

// MARKER_COLOR is the accent colour used for itinerary pins (PRD §5.10 restrained
// accent). Must be a Google Static Maps colour literal (name or 0xRRGGBB).
const MARKER_COLOR = '0x4F7942'

// ROUTE_COLOR / PATH_WEIGHT style the indicative route polyline — softer than
// the pins for visual hierarchy. The alpha suffix (80) adds transparency.
const ROUTE_COLOR = '0x4F794280'
const PATH_WEIGHT = 3

// staticMapUrl builds the URL for the GET /geo/static-map endpoint. The server
// proxies the request to Google Static Maps and embeds the API key — no key is
// ever sent to the client. Returns null when there are no waypoints to display.
export function staticMapUrl(
  waypoints: LatLng[],
  opts?: { size?: string; scale?: 1 | 2 },
): string | null {
  if (waypoints.length === 0) return null
  const params = new URLSearchParams()
  if (opts?.size) params.set('size', opts.size)
  if (opts?.scale === 2) params.set('scale', '2')
  for (const wp of waypoints) {
    // Prefix with size and color style so all pins share the accent colour.
    params.append('markers', `size:mid|color:${MARKER_COLOR}|${wp.lat},${wp.lng}`)
  }
  if (waypoints.length > 1) {
    // The first path entry carries the style prefix; subsequent entries are
    // plain coordinates. All connected items produce the indicative route.
    const [first, ...rest] = waypoints
    params.append('path', `weight:${PATH_WEIGHT}|color:${ROUTE_COLOR}|${first.lat},${first.lng}`)
    for (const wp of rest) {
      params.append('path', `${wp.lat},${wp.lng}`)
    }
  }
  return apiUrl(`/geo/static-map?${params.toString()}`)
}

// --- Admin backoffice (M08.5) -----------------------------------------------

// AdminUser is the wire shape of a user row in the admin list. joined +
// trip_count are optional so an older API (pre-enrichment) still decodes.
export interface AdminUser {
  id: string
  email: string
  name: string
  is_admin: boolean
  active: boolean
  joined?: string
  trip_count?: number
}

// AdminTrip is the wire shape of a trip row in the admin list. member_count is
// optional so an older API (pre-enrichment) still decodes.
export interface AdminTrip {
  id: string
  name: string
  owner_id: string
  owner_email: string
  start_date: string
  end_date: string
  status: string
  member_count?: number
}

// AdminMonthPoint is one "YYYY-MM" → cumulative-count point on a growth line.
export interface AdminMonthPoint {
  month: string
  count: number
}

// AdminStats is the aggregate snapshot behind the Overview dashboard.
export interface AdminStats {
  users: { total: number; active: number; admins: number }
  trips: { total: number; active: number; archived: number }
  user_growth: AdminMonthPoint[]
  trip_growth: AdminMonthPoint[]
}

// fetchAdminStats returns the aggregate counts + growth for the Overview dashboard.
export async function fetchAdminStats(): Promise<AdminStats> {
  const res = await apiFetch('/admin/stats')
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as AdminStats
}

// AdminActivityEvent is one entry in the recent-activity feed. kind is one of
// 'signup' | 'trip_created' | 'trip_shared'; actor is the acting user's email;
// target is the trip name (empty for a sign-up).
export interface AdminActivityEvent {
  kind: string
  at: string
  actor: string
  target: string
}

// fetchAdminActivity returns the recent cross-user activity feed.
export async function fetchAdminActivity(): Promise<AdminActivityEvent[]> {
  const res = await apiFetch('/admin/activity')
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  const body = (await res.json()) as { events?: AdminActivityEvent[] }
  return body.events ?? []
}

// fetchAdminUsers lists all users from the admin backoffice endpoint.
export async function fetchAdminUsers(): Promise<AdminUser[]> {
  const res = await apiFetch('/admin/users')
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as AdminUser[]
}

// fetchAdminTrips lists all trips from the admin backoffice endpoint.
export async function fetchAdminTrips(): Promise<AdminTrip[]> {
  const res = await apiFetch('/admin/trips')
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as AdminTrip[]
}

// deactivateUser deactivates a user via the admin endpoint.
export async function deactivateUser(userID: string): Promise<void> {
  const res = await apiFetch(`/admin/users/${userID}/deactivate`, { method: 'POST' })
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// reactivateUser restores a deactivated user's sign-in via the admin endpoint.
export async function reactivateUser(userID: string): Promise<void> {
  const res = await apiFetch(`/admin/users/${userID}/reactivate`, { method: 'POST' })
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// adminGrantAccess grants a user access to a trip via the admin endpoint.
export async function adminGrantAccess(
  tripID: string,
  userID: string,
  role: string,
): Promise<void> {
  const res = await apiFetch(`/admin/trips/${tripID}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: userID, role }),
  })
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// adminRevokeAccess revokes a user's access to a trip via the admin endpoint.
export async function adminRevokeAccess(tripID: string, userID: string): Promise<void> {
  const res = await apiFetch(`/admin/trips/${tripID}/members/${userID}`, { method: 'DELETE' })
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// adminChangeRole changes a member's role via the admin endpoint.
export async function adminChangeRole(tripID: string, userID: string, role: string): Promise<void> {
  const res = await apiFetch(`/admin/trips/${tripID}/members/${userID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role }),
  })
  if (res.status === 403) throw new Error('forbidden')
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
}

// --- Packing list (per-trip) ------------------------------------------------

// PackingItem is the wire shape of a single packing-list entry. Items are grouped
// in the UI by `category` (empty reads as "Uncategorised") and checked off via
// `packed`. `quantity` is at least 1; `note` is an optional qualifier.
export interface PackingItem {
  id: string
  trip_id: string
  category: string
  label: string
  quantity: number
  note: string
  packed: boolean
  // Whose bag it's in: '' for Shared (a list each), else that person. Absent
  // in older caches.
  owner_id?: string
  // Who ticked it as packed ('' when not packed).
  packed_by?: string
  position: number
  created_at: string
  updated_at: string
}

// PackingItemInput is the payload for creating an item (POST). Only label is
// required; quantity defaults to 1 server-side when 0/omitted.
export interface PackingItemInput {
  // id is made by the app so an offline create replays without duplicating.
  id?: string
  category?: string
  label: string
  quantity?: number
  note?: string
  owner_id?: string // whose bag; '' = Shared
}

// PackingItemPatch is a partial update (PATCH): omitted fields are left unchanged,
// so toggling `packed` alone never clears the label.
export interface PackingItemPatch {
  category?: string
  label?: string
  quantity?: number
  note?: string
  packed?: boolean
  owner_id?: string // move to someone's bag; '' = Shared
}

// PackingValidationError carries the API's 400 message so the form can show it.
export class PackingValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PackingValidationError'
  }
}

// fetchPackingItems loads a trip's packing list (GET /trips/:id/packing).
export async function fetchPackingItems(
  tripId: string,
  signal?: AbortSignal,
): Promise<PackingItem[]> {
  const res = await apiFetch(`/trips/${tripId}/packing`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PackingItem[]
}

// createPackingItem adds an item (POST /trips/:id/packing).
export async function createPackingItem(
  tripId: string,
  input: PackingItemInput,
): Promise<PackingItem> {
  const res = await apiFetch(`/trips/${tripId}/packing`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new PackingValidationError(body?.error?.message ?? 'Invalid item')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PackingItem
}

// updatePackingItem applies a partial update (PATCH /trips/:id/packing/:itemId).
export async function updatePackingItem(
  tripId: string,
  itemId: string,
  patch: PackingItemPatch,
): Promise<PackingItem> {
  const res = await apiFetch(`/trips/${tripId}/packing/${itemId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new PackingValidationError(body?.error?.message ?? 'Invalid item')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PackingItem
}

// deletePackingItem removes an item (DELETE /trips/:id/packing/:itemId).
// Idempotent from the UI's view: a 404 (already gone) is treated as success.
export async function deletePackingItem(tripId: string, itemId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/packing/${itemId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
}

// --- Trip to-dos (Prep tab) ------------------------------------------------

// TripTodo is the wire shape of a trip to-do. due_date is YYYY-MM-DD, or null
// for a to-do with no deadline. The server returns them soonest deadline first,
// undated last.
export interface TripTodo {
  id: string
  trip_id: string
  title: string
  note: string
  due_date: string | null
  done: boolean
  // Who does it: '' for Shared (a list each), else that person.
  owner_id?: string
  // Who ticked it done ('' when not done).
  done_by?: string
  position: number
  created_at: string
  updated_at: string
}

// TodoInput is the payload for creating a to-do (POST). Only title is required.
export interface TodoInput {
  // id is made by the app (see PackingItemInput.id).
  id?: string
  title: string
  note?: string
  due_date?: string | null
  owner_id?: string // who does it; '' = Shared
}

// TodoPatch is a partial update (PATCH): omitted fields are left unchanged;
// due_date: null removes the deadline.
export interface TodoPatch {
  title?: string
  note?: string
  due_date?: string | null
  done?: boolean
  owner_id?: string // give it to someone; '' = Shared
}

// --- Prep: Together or Each person --------------------------------------------
//
// Like the journal: a trip keeps one set of to-dos and one packing list
// (Together), or everyone has their own to-dos and bag plus a Shared list for
// what's for everyone (Each person). Anyone can keep their own private.

export interface PrepSettings {
  mode: JournalMode
  private: boolean
  private_users: string[]
}

export const DEFAULT_PREP_SETTINGS: PrepSettings = {
  mode: 'together',
  private: false,
  private_users: [],
}

export const DEFAULT_MONEY_SETTINGS: MoneySettings = { ...DEFAULT_PREP_SETTINGS, budget_for: '' }

// fetchPrepSettings loads how the trip keeps its prep.
export async function fetchPrepSettings(
  tripId: string,
  signal?: AbortSignal,
): Promise<PrepSettings> {
  const res = await apiFetch(`/trips/${tripId}/prep/settings`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return { ...DEFAULT_PREP_SETTINGS, ...((await res.json()) as Partial<PrepSettings>) }
}

async function putPrepSetting(tripId: string, path: string, body: object): Promise<PrepSettings> {
  const res = await apiFetch(`/trips/${tripId}/prep/${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return { ...DEFAULT_PREP_SETTINGS, ...((await res.json()) as Partial<PrepSettings>) }
}

// setPrepMode switches the trip between Together and Each person (owner only).
export function setPrepMode(tripId: string, mode: JournalMode): Promise<PrepSettings> {
  return putPrepSetting(tripId, 'settings', { mode })
}

// setPrepPrivate keeps your own to-dos and bag to yourself, or shows them again.
export function setPrepPrivate(tripId: string, isPrivate: boolean): Promise<PrepSettings> {
  return putPrepSetting(tripId, 'privacy', { private: isPrivate })
}

async function todoValidationError(res: Response): Promise<PackingValidationError> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
  return new PackingValidationError(body?.error?.message ?? 'Invalid to-do')
}

// fetchTodos loads a trip's to-dos (GET /trips/:id/todos).
export async function fetchTodos(tripId: string, signal?: AbortSignal): Promise<TripTodo[]> {
  const res = await apiFetch(`/trips/${tripId}/todos`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as TripTodo[]
}

// createTodo adds a to-do (POST /trips/:id/todos).
export async function createTodo(tripId: string, input: TodoInput): Promise<TripTodo> {
  const res = await apiFetch(`/trips/${tripId}/todos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) throw await todoValidationError(res)
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as TripTodo
}

// updateTodo applies a partial update (PATCH /trips/:id/todos/:todoId).
export async function updateTodo(
  tripId: string,
  todoId: string,
  patch: TodoPatch,
): Promise<TripTodo> {
  const res = await apiFetch(`/trips/${tripId}/todos/${todoId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) throw await todoValidationError(res)
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as TripTodo
}

// deleteTodo removes a to-do (DELETE /trips/:id/todos/:todoId). A 404 (already
// gone) counts as success.
export async function deleteTodo(tripId: string, todoId: string): Promise<void> {
  const res = await apiFetch(`/trips/${tripId}/todos/${todoId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
}

// PackingTemplate is a saved, reusable list (metadata only). item_count is how
// many items it holds.
export interface PackingTemplate {
  id: string
  name: string
  item_count: number
  created_at: string
  updated_at: string
}

// PackingTemplateItem is one entry of a template (no packed state).
export interface PackingTemplateItem {
  id: string
  category: string
  label: string
  quantity: number
  note: string
  position: number
}

// PackingTemplateDetail is a template together with its items.
export interface PackingTemplateDetail extends PackingTemplate {
  items: PackingTemplateItem[]
}

// fetchPackingTemplates lists the current user's saved templates.
export async function fetchPackingTemplates(signal?: AbortSignal): Promise<PackingTemplate[]> {
  const res = await apiFetch('/packing/templates', { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PackingTemplate[]
}

// fetchPackingTemplate loads one template with its items.
export async function fetchPackingTemplate(
  templateId: string,
  signal?: AbortSignal,
): Promise<PackingTemplateDetail> {
  const res = await apiFetch(`/packing/templates/${templateId}`, { signal })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PackingTemplateDetail
}

// createPackingTemplate saves a template. When fromTripId is given, the trip's
// current items are snapshotted into the new template.
export async function createPackingTemplate(
  name: string,
  fromTripId?: string,
): Promise<PackingTemplate> {
  const res = await apiFetch('/packing/templates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, from_trip_id: fromTripId ?? '' }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new PackingValidationError(body?.error?.message ?? 'Invalid template')
  }
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PackingTemplate
}

// deletePackingTemplate removes a saved template (its items cascade).
export async function deletePackingTemplate(templateId: string): Promise<void> {
  const res = await apiFetch(`/packing/templates/${templateId}`, { method: 'DELETE' })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    throw new Error(`API returned HTTP ${res.status}`)
  }
}

// applyPackingTemplate copies a template's items into a trip's list and returns
// the newly created items.
export async function applyPackingTemplate(
  tripId: string,
  templateId: string,
): Promise<PackingItem[]> {
  const res = await apiFetch(`/trips/${tripId}/packing/apply-template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ template_id: templateId }),
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`API returned HTTP ${res.status}`)
  return (await res.json()) as PackingItem[]
}
