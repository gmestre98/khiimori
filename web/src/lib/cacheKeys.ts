// Stable cache keys for the on-device read cache (M11.1 S2).
//
// One place that maps a read to its resourceCache key so the screen that reads a
// resource and any code that refreshes it after a mutation always agree on the
// key. Keys mirror the API path they cache (e.g. `GET /trips/<id>/days/<date>`)
// so they are stable and human-auditable in devtools.

export const cacheKeys = {
  profile: () => 'GET /me',
  trips: () => 'GET /trips',
  day: (tripId: string, date: string) => `GET /trips/${tripId}/days/${date}`,
  backlog: (tripId: string) => `GET /trips/${tripId}/plan-items/backlog`,
  budgetRollup: (tripId: string) => `GET /trips/${tripId}/budget/rollup`,
  costEntries: (tripId: string) => `GET /trips/${tripId}/cost-entries`,
  journal: (tripId: string, dayId: string) => `GET /trips/${tripId}/days/${dayId}/journal`,
  photos: (tripId: string, dayId: string) => `GET /trips/${tripId}/days/${dayId}/journal/photos`,
  journalOthers: (tripId: string, dayId: string) =>
    `GET /trips/${tripId}/days/${dayId}/journal/others`,
  journalSettings: (tripId: string) => `GET /trips/${tripId}/journal/settings`,
  prepSettings: (tripId: string) => `GET /trips/${tripId}/prep/settings`,
  moneySettings: (tripId: string) => `GET /trips/${tripId}/money/settings`,
  money: (tripId: string) => `GET /trips/${tripId}/money`,
  people: (tripId: string) => `GET /trips/${tripId}/people`,
  packing: (tripId: string) => `GET /trips/${tripId}/packing`,
  todos: (tripId: string) => `GET /trips/${tripId}/todos`,
  packages: (tripId: string) => `GET /trips/${tripId}/packages`,
  packingTemplates: () => 'GET /packing/templates',
  // Geocoded map waypoints for a day. Derived from a POST (/geo/day-route), which
  // the service worker can't cache, so the map's pins are cached app-side here
  // keyed by trip+date. Stored with the locations that produced them so a stale
  // cache from different locations is ignored (see dayRouteCache).
  dayRoute: (tripId: string, date: string) => `POST /geo/day-route ${tripId}/${date}`,
  // A single free-text location's geocode result (coords, or a recorded "not a
  // place"), keyed by the normalized query, so the location field can validate
  // known places offline (see geocodeCache). `norm` is already normalized.
  geocode: (norm: string) => `GET /geo/geocode ${norm}`,
  // The index of place strings we've successfully geocoded, powering offline
  // autocomplete when the Places proxy is unreachable (see geocodeCache).
  geocodeIndex: () => 'geocode-index',
  // Named POIs downloaded (from OSM/Overpass) around the user's trips, so a
  // never-seen place typed near a trip can still validate + autocomplete offline
  // (see regionPlaces). One merged, deduped, capped index across all trips.
  regionPlaces: () => 'region-places',
} as const
