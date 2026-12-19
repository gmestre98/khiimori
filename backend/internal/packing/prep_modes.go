package packing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"

	"github.com/jackc/pgx/v5"

	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
)

// A trip keeps its prep Together (one list of to-dos and one of things to
// pack, for everyone — the original behaviour) or Each person: everyone has
// their own to-dos and their own bag, and what's for everyone stays Shared
// (no owner). Switching never moves anything — what was there stays Shared.
// Anyone may keep their own to-dos and bag private.
const (
	ModeTogether = "together"
	ModeEach     = "each"
)

// Manager is implemented by an Authorizer that can say who may change a trip's
// settings (the owner). Optional, so existing authorizers keep working;
// without it nobody may change the mode.
type Manager interface {
	CanManage(ctx context.Context, userID, tripID string) (bool, error)
}

// --- store ---

// PrepMode returns the trip's prep mode; a trip with no setting is ModeTogether.
func (s *pgxPackingStore) PrepMode(ctx context.Context, tripID string) (string, error) {
	var mode string
	err := s.pool.QueryRow(ctx,
		`SELECT mode FROM packing.trip_settings WHERE trip_id = $1::uuid`, tripID).Scan(&mode)
	if errors.Is(err, pgx.ErrNoRows) {
		return ModeTogether, nil
	}
	if err != nil {
		return "", fmt.Errorf("packing: prep mode: %w", err)
	}
	return mode, nil
}

// SetPrepMode stores the trip's prep mode.
func (s *pgxPackingStore) SetPrepMode(ctx context.Context, tripID, mode string) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO packing.trip_settings (trip_id, mode) VALUES ($1::uuid, $2)
		ON CONFLICT (trip_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()`,
		tripID, mode)
	if err != nil {
		return fmt.Errorf("packing: set prep mode: %w", err)
	}
	return nil
}

// PrivateUsers returns who keeps their prep private on the trip.
func (s *pgxPackingStore) PrivateUsers(ctx context.Context, tripID string) ([]string, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT user_id::text FROM packing.private_lists WHERE trip_id = $1::uuid ORDER BY user_id`, tripID)
	if err != nil {
		return nil, fmt.Errorf("packing: private users: %w", err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("packing: scan private user: %w", err)
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// SetPrivate marks userID's prep on the trip private, or readable again.
func (s *pgxPackingStore) SetPrivate(ctx context.Context, tripID, userID string, private bool) error {
	var err error
	if private {
		_, err = s.pool.Exec(ctx, `
			INSERT INTO packing.private_lists (trip_id, user_id) VALUES ($1::uuid, $2::uuid)
			ON CONFLICT DO NOTHING`, tripID, userID)
	} else {
		_, err = s.pool.Exec(ctx,
			`DELETE FROM packing.private_lists WHERE trip_id = $1::uuid AND user_id = $2::uuid`,
			tripID, userID)
	}
	if err != nil {
		return fmt.Errorf("packing: set private: %w", err)
	}
	return nil
}

// --- rules ---

// hiddenFrom returns whose to-dos and bag userID may not see: with a list
// each, everyone who keeps theirs private except userID. Together, nobody.
func (m *Module) hiddenFrom(ctx context.Context, tripID, userID string) (map[string]bool, error) {
	hidden := map[string]bool{}
	mode, err := m.store.PrepMode(ctx, tripID)
	if err != nil || mode != ModeEach {
		return hidden, err
	}
	private, err := m.store.PrivateUsers(ctx, tripID)
	if err != nil {
		return nil, err
	}
	for _, id := range private {
		if id != userID {
			hidden[id] = true
		}
	}
	return hidden, nil
}

// errOwnerNotMember is returned when a to-do or item is given to someone who
// isn't on the trip.
var errOwnerNotMember = errors.New("packing: owner_id must be someone on this trip")

// checkOwner checks that owner ("" = Shared) is someone on the trip.
func (m *Module) checkOwner(ctx context.Context, owner, tripID string) error {
	if owner == "" {
		return nil
	}
	if !uuidRe.MatchString(owner) {
		return errOwnerNotMember
	}
	ok, err := m.authz.CanRead(ctx, owner, tripID)
	if err != nil {
		return err
	}
	if !ok {
		return errOwnerNotMember
	}
	return nil
}

// --- handlers ---

type prepSettingsResponse struct {
	Mode         string   `json:"mode"`
	Private      bool     `json:"private"`
	PrivateUsers []string `json:"private_users"`
}

func (m *Module) prepSettings(ctx context.Context, tripID, userID string) (prepSettingsResponse, error) {
	mode, err := m.store.PrepMode(ctx, tripID)
	if err != nil {
		return prepSettingsResponse{}, err
	}
	private, err := m.store.PrivateUsers(ctx, tripID)
	if err != nil {
		return prepSettingsResponse{}, err
	}
	return prepSettingsResponse{Mode: mode, Private: slices.Contains(private, userID), PrivateUsers: private}, nil
}

// handleGetPrepSettings handles GET /trips/{tripID}/prep/settings.
func (m *Module) handleGetPrepSettings(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkReadAccess(r.Context(), p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	out, err := m.prepSettings(r.Context(), tripID, p.UserID)
	if err != nil {
		internalError(w, r, "packing: prep settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleSetPrepMode handles PUT /trips/{tripID}/prep/settings {"mode": …}.
// Only the trip owner may change it.
func (m *Module) handleSetPrepMode(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkReadAccess(r.Context(), p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	forbidden := httpx.NewAPIError(http.StatusForbidden, "forbidden", "only the trip owner can change this")
	mgr, isManager := m.authz.(Manager)
	if !isManager {
		httpx.WriteError(w, r, forbidden)
		return
	}
	allowed, err := mgr.CanManage(r.Context(), p.UserID, tripID)
	if err != nil {
		internalError(w, r, "packing: can manage", err)
		return
	}
	if !allowed {
		httpx.WriteError(w, r, forbidden)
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
	if err := m.store.SetPrepMode(r.Context(), tripID, req.Mode); err != nil {
		internalError(w, r, "packing: set prep mode", err)
		return
	}
	out, err := m.prepSettings(r.Context(), tripID, p.UserID)
	if err != nil {
		internalError(w, r, "packing: prep settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleSetPrepPrivacy handles PUT /trips/{tripID}/prep/privacy {"private": …}:
// whether the others on the trip can see the caller's own to-dos and bag.
func (m *Module) handleSetPrepPrivacy(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkWriteAccess(r.Context(), p.UserID, tripID); err != nil {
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
	if err := m.store.SetPrivate(r.Context(), tripID, p.UserID, *req.Private); err != nil {
		internalError(w, r, "packing: set privacy", err)
		return
	}
	out, err := m.prepSettings(r.Context(), tripID, p.UserID)
	if err != nil {
		internalError(w, r, "packing: prep settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// ownerError answers a bad owner_id with 422, anything else with 500.
func ownerError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, errOwnerNotMember) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", err.Error()))
		return
	}
	internalError(w, r, "packing: check owner", err)
}
