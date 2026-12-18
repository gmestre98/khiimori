package journal

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"sort"
	"testing"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
)

// --- fakeStore: modes and private journals ---

func (s *fakeStore) ListDayEntries(_ context.Context, dayID string) ([]JournalEntry, error) {
	var out []JournalEntry
	for _, e := range s.entries {
		if e.DayID == dayID {
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].OwnerID < out[j].OwnerID }) // shared ("") first
	return out, nil
}

func (s *fakeStore) TripMode(_ context.Context, tripID string) (string, error) {
	if m := s.modes[tripID]; m != "" {
		return m, nil
	}
	return ModeTogether, nil
}

func (s *fakeStore) SetTripMode(_ context.Context, tripID, mode string) error {
	s.modes[tripID] = mode
	return nil
}

func (s *fakeStore) PrivateUsers(_ context.Context, tripID string) ([]string, error) {
	return append([]string{}, s.private[tripID]...), nil
}

func (s *fakeStore) SetPrivate(_ context.Context, tripID, userID string, private bool) error {
	list := slices.DeleteFunc(s.private[tripID], func(id string) bool { return id == userID })
	if private {
		list = append(list, userID)
	}
	s.private[tripID] = list
	return nil
}

func (s *fakeStore) HasOwnEntries(_ context.Context, _ string) (bool, error) {
	for _, e := range s.entries {
		if e.OwnerID != "" {
			return true, nil
		}
	}
	return false, nil
}

// --- helpers ---

// ownerAuthz allows everything and says the caller owns the trip.
type ownerAuthz struct{ allowAuthz }

func (ownerAuthz) CanManage(_ context.Context, _, _ string) (bool, error) { return true, nil }

// asUser serves the module with each request signed in as the user named in
// the X-User header (default user-1).
func asUserServer(t *testing.T, store *fakeStore, authz Authorizer) *httptest.Server {
	t.Helper()
	mod := newTestModule(store, authz)
	mod.requireAuth = func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := r.Header.Get("X-User")
			if id == "" {
				id = "user-1"
			}
			next.ServeHTTP(w, r.WithContext(authn.WithPrincipal(r.Context(), authn.Principal{UserID: id})))
		})
	}
	mux := http.NewServeMux()
	mod.RegisterRoutes(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func call(t *testing.T, srv *httptest.Server, method, path, user string, body any) *http.Response {
	t.Helper()
	var r *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	} else {
		r = bytes.NewReader(nil)
	}
	req, _ := http.NewRequest(method, srv.URL+path, r)
	req.Header.Set("Content-Type", "application/json")
	if user != "" {
		req.Header.Set("X-User", user)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func decode[T any](t *testing.T, resp *http.Response) T {
	t.Helper()
	var out T
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return out
}

type othersBody struct {
	Voices []struct {
		OwnerID string          `json:"owner_id"`
		Body    json.RawMessage `json:"body"`
		Photos  []photoResponse `json:"photos"`
	} `json:"voices"`
}

func owners(b othersBody) []string {
	var out []string
	for _, v := range b.Voices {
		out = append(out, v.OwnerID)
	}
	return out
}

// --- tests ---

func TestModes_DefaultTogetherSharesOneEntry(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	store.dayTrip["day-1"] = "trip-1"
	srv := asUserServer(t, store, ownerAuthz{})

	settings := decode[journalSettingsResponse](t, call(t, srv, "GET", "/trips/trip-1/journal/settings", "", nil))
	if settings.Mode != ModeTogether || settings.Private || settings.HasOwnEntries {
		t.Fatalf("default settings: %+v", settings)
	}
	call(t, srv, "PUT", "/trips/trip-1/days/day-1/journal", "user-1", map[string]any{"body": json.RawMessage(`{"text":"a"}`)})
	call(t, srv, "PUT", "/trips/trip-1/days/day-1/journal", "user-2", map[string]any{"body": json.RawMessage(`{"text":"b"}`)})
	if len(store.entries) != 1 {
		t.Fatalf("together: want one shared entry, got %d", len(store.entries))
	}
	got := decode[journalEntryResponse](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal", "user-1", nil))
	if got.OwnerID != "" || string(got.Body) != `{"text":"b"}` {
		t.Fatalf("shared entry: %+v", got)
	}
}

func TestModes_EachPersonWritesTheirOwnAndReadsTheOthers(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	store.dayTrip["day-1"] = "trip-1"
	srv := asUserServer(t, store, ownerAuthz{})

	// Written together before switching: stays as the shared entry.
	call(t, srv, "PUT", "/trips/trip-1/days/day-1/journal", "user-1", map[string]any{"body": json.RawMessage(`{"text":"together"}`)})
	resp := call(t, srv, "PUT", "/trips/trip-1/journal/settings", "user-1", map[string]string{"mode": "each"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("set mode: %d", resp.StatusCode)
	}

	// Each person now has their own entry for the day.
	if r := call(t, srv, "GET", "/trips/trip-1/days/day-1/journal", "user-1", nil); r.StatusCode != http.StatusNotFound {
		t.Fatalf("user-1 has no own entry yet: want 404, got %d", r.StatusCode)
	}
	call(t, srv, "PUT", "/trips/trip-1/days/day-1/journal", "user-1", map[string]any{"body": json.RawMessage(`{"text":"mine"}`)})
	call(t, srv, "PUT", "/trips/trip-1/days/day-1/journal", "user-2", map[string]any{"body": json.RawMessage(`{"text":"hers"}`)})
	if len(store.entries) != 3 {
		t.Fatalf("want shared + 2 own entries, got %d", len(store.entries))
	}
	mine := decode[journalEntryResponse](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal", "user-1", nil))
	if mine.OwnerID != "user-1" || string(mine.Body) != `{"text":"mine"}` {
		t.Fatalf("own entry: %+v", mine)
	}

	// Reading: everything else of the day — the shared entry and user-2's.
	others := decode[othersBody](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal/others", "user-1", nil))
	if got := owners(others); !slices.Equal(got, []string{"", "user-2"}) {
		t.Fatalf("others for user-1: %v", got)
	}
	// A viewer (no own entry) reads all three.
	others = decode[othersBody](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal/others", "viewer", nil))
	if got := owners(others); !slices.Equal(got, []string{"", "user-1", "user-2"}) {
		t.Fatalf("others for a viewer: %v", got)
	}
	s := decode[journalSettingsResponse](t, call(t, srv, "GET", "/trips/trip-1/journal/settings", "", nil))
	if s.Mode != ModeEach || !s.HasOwnEntries {
		t.Fatalf("settings after switching: %+v", s)
	}

	// Back to Together: the shared entry is edited again, and the personal ones
	// are still there to read.
	call(t, srv, "PUT", "/trips/trip-1/journal/settings", "user-1", map[string]string{"mode": "together"})
	shared := decode[journalEntryResponse](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal", "user-1", nil))
	if shared.OwnerID != "" || string(shared.Body) != `{"text":"together"}` {
		t.Fatalf("shared entry after switching back: %+v", shared)
	}
	others = decode[othersBody](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal/others", "user-1", nil))
	if got := owners(others); !slices.Equal(got, []string{"user-1", "user-2"}) {
		t.Fatalf("others after switching back: %v", got)
	}
}

func TestModes_PrivateJournalIsHiddenFromOthers(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	store.dayTrip["day-1"] = "trip-1"
	store.modes["trip-1"] = ModeEach
	srv := asUserServer(t, store, ownerAuthz{})
	call(t, srv, "PUT", "/trips/trip-1/days/day-1/journal", "user-2", map[string]any{"body": json.RawMessage(`{"text":"secret"}`)})

	resp := call(t, srv, "PUT", "/trips/trip-1/journal/privacy", "user-2", map[string]bool{"private": true})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("set privacy: %d", resp.StatusCode)
	}
	s := decode[journalSettingsResponse](t, resp)
	if !s.Private || !slices.Equal(s.PrivateUsers, []string{"user-2"}) {
		t.Fatalf("privacy settings: %+v", s)
	}
	if got := owners(decode[othersBody](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal/others", "user-1", nil))); len(got) != 0 {
		t.Fatalf("user-2's private day shown to user-1: %v", got)
	}
	// Their own day is still theirs to edit.
	if r := call(t, srv, "GET", "/trips/trip-1/days/day-1/journal", "user-2", nil); r.StatusCode != http.StatusOK {
		t.Fatalf("own private entry: %d", r.StatusCode)
	}
	// Readable again.
	call(t, srv, "PUT", "/trips/trip-1/journal/privacy", "user-2", map[string]bool{"private": false})
	if got := owners(decode[othersBody](t, call(t, srv, "GET", "/trips/trip-1/days/day-1/journal/others", "user-1", nil))); !slices.Equal(got, []string{"user-2"}) {
		t.Fatalf("after making it readable: %v", got)
	}
}

func TestModes_OnlyTheOwnerChangesTheMode(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	srv := asUserServer(t, store, allowAuthz{}) // no Manager: nobody may
	if r := call(t, srv, "PUT", "/trips/trip-1/journal/settings", "", map[string]string{"mode": "each"}); r.StatusCode != http.StatusForbidden {
		t.Fatalf("want 403, got %d", r.StatusCode)
	}
	srv = asUserServer(t, store, ownerAuthz{})
	if r := call(t, srv, "PUT", "/trips/trip-1/journal/settings", "", map[string]string{"mode": "solo"}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("bad mode: want 422, got %d", r.StatusCode)
	}
	if r := call(t, srv, "PUT", "/trips/trip-1/journal/privacy", "", map[string]string{"private": "yes"}); r.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad privacy body: want 400, got %d", r.StatusCode)
	}
	srv = asUserServer(t, store, denyAuthz{})
	if r := call(t, srv, "PUT", "/trips/trip-1/journal/privacy", "", map[string]bool{"private": true}); r.StatusCode != http.StatusNotFound {
		t.Fatalf("no write access: want 404, got %d", r.StatusCode)
	}
}

func TestModes_OthersNeedsADayOfTheTrip(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	store.dayTrip["day-x"] = "trip-2"
	srv := asUserServer(t, store, ownerAuthz{})
	if r := call(t, srv, "GET", "/trips/trip-1/days/day-x/journal/others", "", nil); r.StatusCode != http.StatusNotFound {
		t.Fatalf("want 404, got %d", r.StatusCode)
	}
}

func TestModes_PeopleNotesFollowTheSplit(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	store.dayTrip["day-1"] = "trip-1"
	store.people = []PeopleNote{
		{ID: noteID1, TripID: "trip-1", DayID: "day-1", Body: "from user-1's phone", CreatedBy: "user-1"},
		{ID: noteID2, TripID: "trip-1", DayID: "day-1", Body: "from user-2's phone", CreatedBy: "user-2"},
	}
	store.private["trip-1"] = []string{"user-2"}
	srv := asUserServer(t, store, ownerAuthz{})

	list := func(user string) []string {
		var ids []string
		for _, n := range decode[[]peopleNoteResponse](t, call(t, srv, "GET", "/trips/trip-1/people", user, nil)) {
			ids = append(ids, n.CollectedBy)
		}
		return ids
	}
	// Together: one shared list, privacy doesn't apply.
	if got := list("user-1"); !slices.Equal(got, []string{"user-1", "user-2"}) {
		t.Fatalf("together: %v", got)
	}
	store.modes["trip-1"] = ModeEach
	if got := list("user-1"); !slices.Equal(got, []string{"user-1"}) {
		t.Fatalf("each, user-2 private: %v", got)
	}
	if got := list("user-2"); !slices.Equal(got, []string{"user-1", "user-2"}) {
		t.Fatalf("each, user-2 sees their own: %v", got)
	}
	// Only who collected a note may delete it.
	if r := call(t, srv, "DELETE", "/trips/trip-1/people/"+noteID2, "user-1", nil); r.StatusCode != http.StatusForbidden {
		t.Fatalf("delete someone else's note: want 403, got %d", r.StatusCode)
	}
	if r := call(t, srv, "DELETE", "/trips/trip-1/people/"+noteID2, "user-2", nil); r.StatusCode != http.StatusNoContent {
		t.Fatalf("delete own note: want 204, got %d", r.StatusCode)
	}
}
