package journal

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
)

// A trip keeps its journal Together (one shared entry per day, anyone who can
// edit writes it — the original behaviour) or Each person (everyone writes
// their own day and collects their own People notes). Switching never moves
// or merges what was written: shared entries and personal ones are both kept
// and read side by side. Anyone may also keep their own journal private.
const (
	ModeTogether = "together"
	ModeEach     = "each"
)

// Manager is implemented by an Authorizer that can say who may change a trip's
// settings (the owner). It is optional so existing authorizers keep working;
// without it nobody may change the mode.
type Manager interface {
	CanManage(ctx context.Context, userID, tripID string) (bool, error)
}

// entryOwner is whose entry userID writes on the trip: their own in Each
// person mode, else the shared one ("").
func (m *Module) entryOwner(ctx context.Context, tripID, userID string) (string, error) {
	mode, err := m.store.TripMode(ctx, tripID)
	if err != nil {
		return "", err
	}
	if mode == ModeEach {
		return userID, nil
	}
	return "", nil
}

// ownEntry returns the day's entry userID edits (see entryOwner).
func (m *Module) ownEntry(ctx context.Context, tripID, dayID, userID string) (JournalEntry, error) {
	owner, err := m.entryOwner(ctx, tripID, userID)
	if err != nil {
		return JournalEntry{}, err
	}
	return m.store.GetEntry(ctx, dayID, owner)
}

// hiddenFrom returns the people whose journal userID may not read on the trip:
// everyone who keeps theirs private, except userID themselves.
func (m *Module) hiddenFrom(ctx context.Context, tripID, userID string) (map[string]bool, error) {
	private, err := m.store.PrivateUsers(ctx, tripID)
	if err != nil {
		return nil, err
	}
	hidden := map[string]bool{}
	for _, id := range private {
		if id != userID {
			hidden[id] = true
		}
	}
	return hidden, nil
}

type journalSettingsResponse struct {
	Mode string `json:"mode"`
	// Private is whether the caller keeps their own journal private.
	Private bool `json:"private"`
	// PrivateUsers lists everyone keeping their journal private on the trip.
	PrivateUsers []string `json:"private_users"`
	// HasOwnEntries is true when any day has a personal entry, so readers know
	// to ask for other people's days even while the trip is Together.
	HasOwnEntries bool `json:"has_own_entries"`
}

func (m *Module) settingsFor(ctx context.Context, tripID, userID string) (journalSettingsResponse, error) {
	mode, err := m.store.TripMode(ctx, tripID)
	if err != nil {
		return journalSettingsResponse{}, err
	}
	private, err := m.store.PrivateUsers(ctx, tripID)
	if err != nil {
		return journalSettingsResponse{}, err
	}
	has, err := m.store.HasOwnEntries(ctx, tripID)
	if err != nil {
		return journalSettingsResponse{}, err
	}
	return journalSettingsResponse{
		Mode:          mode,
		Private:       slices.Contains(private, userID),
		PrivateUsers:  private,
		HasOwnEntries: has,
	}, nil
}

func internalError(w http.ResponseWriter, r *http.Request, msg string, err error) {
	platformlog.FromContext(r.Context()).Error(msg, "err", err.Error())
	httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
}

// handleGetSettings handles GET /trips/{tripID}/journal/settings.
func (m *Module) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	principal, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkReadAccess(r.Context(), principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	out, err := m.settingsFor(r.Context(), tripID, principal.UserID)
	if err != nil {
		internalError(w, r, "journal: settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleSetMode handles PUT /trips/{tripID}/journal/settings {"mode": …}.
// Only the trip owner may change how the trip keeps its journal.
func (m *Module) handleSetMode(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	principal, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkReadAccess(r.Context(), principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	mgr, isManager := m.authz.(Manager)
	if !isManager {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusForbidden, "forbidden", "only the trip owner can change this"))
		return
	}
	allowed, err := mgr.CanManage(r.Context(), principal.UserID, tripID)
	if err != nil {
		internalError(w, r, "journal: can manage", err)
		return
	}
	if !allowed {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusForbidden, "forbidden", "only the trip owner can change this"))
		return
	}

	var req struct {
		Mode string `json:"mode"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", "invalid JSON"))
		return
	}
	if req.Mode != ModeTogether && req.Mode != ModeEach {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", `mode must be "together" or "each"`))
		return
	}
	if err := m.store.SetTripMode(r.Context(), tripID, req.Mode); err != nil {
		internalError(w, r, "journal: set mode", err)
		return
	}
	out, err := m.settingsFor(r.Context(), tripID, principal.UserID)
	if err != nil {
		internalError(w, r, "journal: settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleSetPrivacy handles PUT /trips/{tripID}/journal/privacy {"private": …}:
// whether the caller's own journal (their days, photos and the People notes
// they collected) can be read by the others on the trip.
func (m *Module) handleSetPrivacy(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	principal, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkWriteAccess(r.Context(), principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var req struct {
		Private *bool `json:"private"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil || req.Private == nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", `body must be {"private": true|false}`))
		return
	}
	if err := m.store.SetPrivate(r.Context(), tripID, principal.UserID, *req.Private); err != nil {
		internalError(w, r, "journal: set privacy", err)
		return
	}
	out, err := m.settingsFor(r.Context(), tripID, principal.UserID)
	if err != nil {
		internalError(w, r, "journal: settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// voiceResponse is one other entry of a day, for reading: the shared entry
// (owner_id "") or someone's own, with its photos.
type voiceResponse struct {
	journalEntryResponse
	Photos []photoResponse `json:"photos"`
}

// handleListOthers handles GET /trips/{tripID}/days/{dayID}/journal/others:
// every entry of the day the caller may read other than the one they edit
// (see ownEntry) — the shared entry and each person's own, leaving out the
// journals their writers keep private.
func (m *Module) handleListOthers(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	dayID := r.PathValue("dayID")
	ctx := r.Context()
	principal, ok := authn.FromContext(ctx)
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkReadAccess(ctx, principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	inTrip, err := m.store.DayInTrip(ctx, dayID, tripID)
	if err != nil {
		internalError(w, r, "journal: day in trip", err)
		return
	}
	if !inTrip {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "day_not_found", "day not found"))
		return
	}
	mine, err := m.entryOwner(ctx, tripID, principal.UserID)
	if err != nil {
		internalError(w, r, "journal: entry owner", err)
		return
	}
	hidden, err := m.hiddenFrom(ctx, tripID, principal.UserID)
	if err != nil {
		internalError(w, r, "journal: private users", err)
		return
	}
	entries, err := m.store.ListDayEntries(ctx, dayID)
	if err != nil {
		internalError(w, r, "journal: list day entries", err)
		return
	}
	out := []voiceResponse{}
	for _, e := range entries {
		if e.OwnerID == mine || hidden[e.OwnerID] {
			continue
		}
		photos, err := m.store.ListPhotos(ctx, e.ID)
		if err != nil {
			internalError(w, r, "journal: list photos", err)
			return
		}
		v := voiceResponse{journalEntryResponse: entryToResponse(e), Photos: make([]photoResponse, len(photos))}
		for i, p := range photos {
			v.Photos[i] = m.photoToResponse(ctx, p)
		}
		out = append(out, v)
	}
	writeJSON(w, http.StatusOK, map[string]any{"voices": out})
}
