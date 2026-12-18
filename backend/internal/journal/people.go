package journal

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
)

// People notes are short notes — and optionally a finger drawing — that people
// the traveller met leave in the trip's journal. They are written on the
// owner's (or an editor's) phone, so creating one needs write access; anyone who
// can read the trip can read them.

const (
	maxPeopleBodyRunes  = 2000
	maxPeopleNameRunes  = 80
	maxPeopleFromRunes  = 80
	maxPeopleDrawingLen = 1 << 20 // 1 MB PNG — a phone-sized line drawing is far smaller
)

var (
	// ErrPeopleNoteNotFound is returned when a note doesn't exist or isn't in the trip.
	ErrPeopleNoteNotFound = errors.New("journal: people note not found")
	// ErrPeopleNoteConflict is returned when a client id is already used by
	// another trip's note.
	ErrPeopleNoteConflict = errors.New("journal: people note id already used")

	uuidRe   = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	pngMagic = []byte("\x89PNG\r\n\x1a\n")
)

// PeopleNote is one note left by someone the traveller met.
type PeopleNote struct {
	ID          string
	TripID      string
	DayID       string
	Body        string
	AuthorName  string
	AuthorFrom  string
	DrawingURL  string // gs:// object; empty without a drawing
	DrawingSize int64
	CreatedBy   string
	CreatedAt   time.Time
}

type peopleNoteResponse struct {
	ID         string `json:"id"`
	TripID     string `json:"trip_id"`
	DayID      string `json:"day_id"`
	Body       string `json:"body"`
	AuthorName string `json:"author_name"`
	AuthorFrom string `json:"author_from"`
	DrawingURL string `json:"drawing_url"`
	// CollectedBy is the traveller on whose phone the note was written — whose
	// journal it belongs to when the trip keeps a journal each.
	CollectedBy string `json:"collected_by"`
	CreatedAt   string `json:"created_at"`
}

func (m *Module) peopleNoteToResponse(ctx context.Context, n PeopleNote) peopleNoteResponse {
	return peopleNoteResponse{
		ID:          n.ID,
		CollectedBy: n.CreatedBy,
		TripID:      n.TripID,
		DayID:       n.DayID,
		Body:        n.Body,
		AuthorName:  n.AuthorName,
		AuthorFrom:  n.AuthorFrom,
		DrawingURL:  m.signOrLog(ctx, n.DrawingURL),
		CreatedAt:   n.CreatedAt.UTC().Format("2006-01-02T15:04:05Z"),
	}
}

// isUUID reports whether s is a canonical UUID string.
func isUUID(s string) bool { return uuidRe.MatchString(s) }

// newUUID returns a random (version 4) UUID string.
func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// cleanField trims a text field and checks its length in characters.
func cleanField(value, label string, maxRunes int) (string, error) {
	v := strings.TrimSpace(value)
	if utf8.RuneCountInString(v) > maxRunes {
		return "", fmt.Errorf("%s is too long (max %d characters)", label, maxRunes)
	}
	return v, nil
}

// handleListPeople handles GET /trips/{tripID}/people — every note of the trip,
// oldest first, with signed drawing links.
func (m *Module) handleListPeople(w http.ResponseWriter, r *http.Request) {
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
	notes, err := m.store.ListPeopleNotes(r.Context(), tripID)
	if err != nil {
		platformlog.FromContext(r.Context()).Error("journal: list people notes", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}
	// With a journal each, notes belong to whoever collected them, and a private
	// journal's notes stay with its keeper.
	mode, err := m.store.TripMode(r.Context(), tripID)
	if err != nil {
		internalError(w, r, "journal: trip mode", err)
		return
	}
	hidden := map[string]bool{}
	if mode == ModeEach {
		if hidden, err = m.hiddenFrom(r.Context(), tripID, principal.UserID); err != nil {
			internalError(w, r, "journal: private users", err)
			return
		}
	}
	resp := make([]peopleNoteResponse, 0, len(notes))
	for _, n := range notes {
		if hidden[n.CreatedBy] {
			continue
		}
		resp = append(resp, m.peopleNoteToResponse(r.Context(), n))
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleCreatePeopleNote handles POST /trips/{tripID}/days/{dayID}/people.
// Multipart fields: id (client UUID, optional), body, name, from, and an
// optional "drawing" PNG file. A note needs a message or a drawing. Repeating
// a request with the same id returns the note already saved (200) instead of
// creating a second one, so offline retries are safe.
func (m *Module) handleCreatePeopleNote(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	dayID := r.PathValue("dayID")
	ctx := r.Context()

	principal, ok := authn.FromContext(ctx)
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkWriteAccess(ctx, principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	inTrip, err := m.store.DayInTrip(ctx, dayID, tripID)
	if err != nil {
		platformlog.FromContext(ctx).Error("journal: people day check", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}
	if !inTrip {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "day_not_found", "day not found"))
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxPeopleDrawingLen+64<<10)
	if err := r.ParseMultipartForm(maxPeopleDrawingLen + 64<<10); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_multipart", "failed to parse multipart form"))
		return
	}

	id := strings.TrimSpace(r.FormValue("id"))
	if id == "" {
		id = newUUID()
	} else if !isUUID(id) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", "id must be a UUID"))
		return
	}
	note := PeopleNote{ID: id, TripID: tripID, DayID: dayID, CreatedBy: principal.UserID}
	for _, f := range []struct {
		dst   *string
		field string
		label string
		max   int
	}{
		{&note.Body, "body", "message", maxPeopleBodyRunes},
		{&note.AuthorName, "name", "name", maxPeopleNameRunes},
		{&note.AuthorFrom, "from", "where from", maxPeopleFromRunes},
	} {
		v, err := cleanField(r.FormValue(f.field), f.label, f.max)
		if err != nil {
			httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", err.Error()))
			return
		}
		*f.dst = v
	}
	m.createPeopleNote(w, r, note)
}

// createPeopleNote stores the (validated) note and its optional drawing.
func (m *Module) createPeopleNote(w http.ResponseWriter, r *http.Request, note PeopleNote) {
	ctx := r.Context()

	// Retried request: the note is already saved — answer with it.
	if existing, err := m.store.GetPeopleNote(ctx, note.ID); err == nil {
		if existing.TripID != note.TripID {
			httpx.WriteError(w, r, httpx.NewAPIError(http.StatusConflict, "id_conflict", "note id already used"))
			return
		}
		writeJSON(w, http.StatusOK, m.peopleNoteToResponse(ctx, existing))
		return
	} else if !errors.Is(err, ErrPeopleNoteNotFound) {
		platformlog.FromContext(ctx).Error("journal: get people note", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}

	drawing, err := readDrawing(r)
	if err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", err.Error()))
		return
	}
	if note.Body == "" && drawing == nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", "write a message or add a drawing"))
		return
	}
	if drawing != nil {
		// trips/<trip>/<object>: the same layout as photos, so the app's offline
		// photo cache keeps drawings of the current trip too.
		key := fmt.Sprintf("trips/%s/people-%s.png", note.TripID, newRandomID())
		url, err := m.media.Put(ctx, key, "image/png", int64(len(drawing)), bytes.NewReader(drawing))
		if err != nil {
			platformlog.FromContext(ctx).Error("journal: people drawing put", "err", err.Error())
			httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
			return
		}
		note.DrawingURL = url
		note.DrawingSize = int64(len(drawing))
	}

	saved, created, err := m.store.InsertPeopleNote(ctx, note)
	if err != nil || !created {
		if note.DrawingURL != "" {
			_ = m.media.Delete(ctx, note.DrawingURL)
		}
	}
	switch {
	case errors.Is(err, ErrPeopleNoteConflict):
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusConflict, "id_conflict", "note id already used"))
	case err != nil:
		platformlog.FromContext(ctx).Error("journal: insert people note", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
	case !created:
		writeJSON(w, http.StatusOK, m.peopleNoteToResponse(ctx, saved))
	default:
		writeJSON(w, http.StatusCreated, m.peopleNoteToResponse(ctx, saved))
	}
}

// readDrawing returns the optional "drawing" file's bytes (nil without one),
// checking it is a PNG of reasonable size.
func readDrawing(r *http.Request) ([]byte, error) {
	file, _, err := r.FormFile("drawing")
	if errors.Is(err, http.ErrMissingFile) {
		return nil, nil
	}
	if err != nil {
		return nil, errors.New("could not read the drawing")
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, maxPeopleDrawingLen+1))
	if err != nil {
		return nil, errors.New("could not read the drawing")
	}
	if len(data) > maxPeopleDrawingLen {
		return nil, errors.New("the drawing is too large")
	}
	if !bytes.HasPrefix(data, pngMagic) {
		return nil, errors.New("the drawing must be a PNG image")
	}
	return data, nil
}

// handleDeletePeopleNote handles DELETE /trips/{tripID}/people/{noteID}.
func (m *Module) handleDeletePeopleNote(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	noteID := r.PathValue("noteID")
	ctx := r.Context()

	principal, ok := authn.FromContext(ctx)
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	if err := m.checkWriteAccess(ctx, principal.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	// With a journal each, only the person who collected a note may delete it.
	mode, err := m.store.TripMode(ctx, tripID)
	if err != nil {
		internalError(w, r, "journal: trip mode", err)
		return
	}
	if mode == ModeEach {
		note, err := m.store.GetPeopleNote(ctx, noteID)
		if err == nil && note.TripID == tripID && note.CreatedBy != principal.UserID {
			httpx.WriteError(w, r, httpx.NewAPIError(http.StatusForbidden, "forbidden", "this note is in someone else's journal"))
			return
		}
	}
	deleted, err := m.store.DeletePeopleNoteForTrip(ctx, noteID, tripID)
	if errors.Is(err, ErrPeopleNoteNotFound) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "note_not_found", "note not found"))
		return
	}
	if err != nil {
		platformlog.FromContext(ctx).Error("journal: delete people note", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
		return
	}
	if deleted.DrawingURL != "" {
		if err := m.media.Delete(ctx, deleted.DrawingURL); err != nil {
			platformlog.FromContext(ctx).Error("journal: delete people drawing", "err", err.Error())
		}
	}
	w.WriteHeader(http.StatusNoContent)
}
