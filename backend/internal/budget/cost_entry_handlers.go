package budget

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
)

// costEntryRequest is the wire shape for creating or updating a cost entry.
type costEntryRequest struct {
	Category   string  `json:"category"`
	Amount     float64 `json:"amount"`
	Note       string  `json:"note"`
	DayID      string  `json:"day_id,omitempty"`
	PlanItemID string  `json:"plan_item_id,omitempty"`
	// Who paid it and whom it was for ("" = split equally), with money kept
	// each. Omitted = unchanged.
	PaidBy  *string `json:"paid_by,omitempty"`
	ForUser *string `json:"for_user,omitempty"`
}

// costEntryResponse is the wire shape returned after a successful operation.
type costEntryResponse struct {
	ID         string  `json:"id"`
	TripID     string  `json:"trip_id"`
	DayID      string  `json:"day_id,omitempty"`
	PlanItemID string  `json:"plan_item_id,omitempty"`
	Category   string  `json:"category"`
	Amount     float64 `json:"amount"`
	Note       string  `json:"note"`
	CreatedAt  string  `json:"created_at"`
}

func entryToResponse(e CostEntry) costEntryResponse {
	return costEntryResponse{
		ID:         e.ID,
		TripID:     e.TripID,
		DayID:      e.DayID,
		PlanItemID: e.PlanItemID,
		Category:   string(e.Category),
		Amount:     e.Amount,
		Note:       e.Note,
		CreatedAt:  e.CreatedAt.UTC().Format("2006-01-02T15:04:05Z"),
	}
}

// handleListCostEntries handles GET /trips/{tripID}/cost-entries. It returns the
// trip's manually-logged cost entries (ad-hoc expenses) ordered by created_at so
// the budget UI can render and edit them; the roll-up already aggregates them.
func (m *Module) handleListCostEntries(w http.ResponseWriter, r *http.Request) {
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

	entries, err := m.store.ListCostEntries(r.Context(), tripID)
	if err != nil {
		platformlog.FromContext(r.Context()).Error("budget: list cost entries", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}

	out := make([]costEntryResponse, len(entries))
	for i, e := range entries {
		out[i] = entryToResponse(e)
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": out})
}

// handleCreateCostEntry handles POST /trips/{tripID}/cost-entries.
func (m *Module) handleCreateCostEntry(w http.ResponseWriter, r *http.Request) {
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

	var req costEntryRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", "invalid JSON"))
		return
	}

	input := CreateCostEntry{
		TripID:     tripID,
		DayID:      req.DayID,
		PlanItemID: req.PlanItemID,
		Category:   Category(req.Category),
		Amount:     req.Amount,
		Note:       req.Note,
	}
	if err := input.validate(); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "validation_error", err.Error()))
		return
	}

	entry, err := m.store.CreateCostEntry(r.Context(), input)
	if err != nil {
		platformlog.FromContext(r.Context()).Error("budget: create cost entry", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}
	if err := m.setExpenseOwner(r.Context(), tripID, entry.ID, req.PaidBy, req.ForUser); err != nil {
		m.ownerError(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, entryToResponse(entry))
}

// handleUpdateCostEntry handles PATCH /trips/{tripID}/cost-entries/{entryID}.
func (m *Module) handleUpdateCostEntry(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	entryID := r.PathValue("entryID")
	principal, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkWriteAccess(r.Context(), principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}

	var req costEntryRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", "invalid JSON"))
		return
	}

	input := UpdateCostEntry{
		ID:       entryID,
		TripID:   tripID,
		Category: Category(req.Category),
		Amount:   req.Amount,
		Note:     req.Note,
	}
	if err := input.validate(); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "validation_error", err.Error()))
		return
	}

	entry, err := m.store.UpdateCostEntry(r.Context(), input)
	if errors.Is(err, ErrCostEntryNotFound) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "cost_entry_not_found", "cost entry not found"))
		return
	}
	if err != nil {
		platformlog.FromContext(r.Context()).Error("budget: update cost entry", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}
	if err := m.setExpenseOwner(r.Context(), tripID, entry.ID, req.PaidBy, req.ForUser); err != nil {
		m.ownerError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, entryToResponse(entry))
}

// handleDeleteCostEntry handles DELETE /trips/{tripID}/cost-entries/{entryID}.
func (m *Module) handleDeleteCostEntry(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	entryID := r.PathValue("entryID")
	principal, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkWriteAccess(r.Context(), principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}

	if err := m.store.DeleteCostEntry(r.Context(), entryID, tripID); errors.Is(err, ErrCostEntryNotFound) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "cost_entry_not_found", "cost entry not found"))
		return
	} else if err != nil {
		platformlog.FromContext(r.Context()).Error("budget: delete cost entry", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
