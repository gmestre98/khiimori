package packing

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
)

// --- fakeStore: prep mode and private lists ---

func (s *fakeStore) PrepMode(_ context.Context, tripID string) (string, error) {
	if m := s.modes[tripID]; m != "" {
		return m, nil
	}
	return ModeTogether, nil
}

func (s *fakeStore) SetPrepMode(_ context.Context, tripID, mode string) error {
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

// --- helpers ---

const (
	me       = "11111111-1111-1111-1111-111111111111"
	ana      = "22222222-2222-2222-2222-222222222222"
	stranger = "33333333-3333-3333-3333-333333333333" // not on the trip
)

// tripAuthz: me and ana are on the trip (me owns it); anyone else isn't.
type tripAuthz struct{}

func (tripAuthz) CanRead(_ context.Context, u, _ string) (bool, error) {
	return u == me || u == ana, nil
}
func (tripAuthz) CanWrite(_ context.Context, u, _ string) (bool, error) {
	return u == me || u == ana, nil
}
func (tripAuthz) CanManage(_ context.Context, u, _ string) (bool, error) {
	return u == me, nil
}

// asServer signs each request in as the X-User header (default me).
func asServer(t *testing.T, store packingStore) *httptest.Server {
	t.Helper()
	mod := &Module{store: store, authz: tripAuthz{}, requireAuth: func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := r.Header.Get("X-User")
			if id == "" {
				id = me
			}
			next.ServeHTTP(w, r.WithContext(authn.WithPrincipal(r.Context(), authn.Principal{UserID: id})))
		})
	}}
	mux := http.NewServeMux()
	mod.RegisterRoutes(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func call(t *testing.T, srv *httptest.Server, user, method, path string, body any) *http.Response {
	t.Helper()
	var b []byte
	if body != nil {
		b, _ = json.Marshal(body)
	}
	req, _ := http.NewRequest(method, srv.URL+path, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-User", user)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func decodeAs[T any](t *testing.T, resp *http.Response) T {
	t.Helper()
	var v T
	if err := json.NewDecoder(resp.Body).Decode(&v); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return v
}

func labels(items []itemResponse) []string {
	var out []string
	for _, it := range items {
		out = append(out, it.Label+"@"+it.OwnerID)
	}
	return out
}

// --- tests ---

func TestPrep_ItemsHaveOwnersAndRememberWhoPacked(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	srv := asServer(t, store)

	// Shared by default; or someone's own bag — also someone else's.
	shared := decodeAs[itemResponse](t, call(t, srv, me, "POST", "/trips/trip-1/packing", map[string]any{"label": "First-aid kit"}))
	mine := decodeAs[itemResponse](t, call(t, srv, me, "POST", "/trips/trip-1/packing", map[string]any{"label": "Sandals", "owner_id": me}))
	hers := decodeAs[itemResponse](t, call(t, srv, me, "POST", "/trips/trip-1/packing", map[string]any{"label": "Scarf", "owner_id": ana}))
	if shared.OwnerID != "" || mine.OwnerID != me || hers.OwnerID != ana {
		t.Fatalf("owners: %q %q %q", shared.OwnerID, mine.OwnerID, hers.OwnerID)
	}
	// Not someone on the trip.
	if r := call(t, srv, me, "POST", "/trips/trip-1/packing", map[string]any{"label": "x", "owner_id": stranger}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("stranger's bag: want 422, got %d", r.StatusCode)
	}

	// Ana packs the shared kit: it says so; unpacking forgets it.
	packed := decodeAs[itemResponse](t, call(t, srv, ana, "PATCH", "/trips/trip-1/packing/"+shared.ID, map[string]any{"packed": true}))
	if !packed.Packed || packed.PackedBy != ana {
		t.Fatalf("packed: %+v", packed)
	}
	unpacked := decodeAs[itemResponse](t, call(t, srv, me, "PATCH", "/trips/trip-1/packing/"+shared.ID, map[string]any{"packed": false}))
	if unpacked.Packed || unpacked.PackedBy != "" {
		t.Fatalf("unpacked: %+v", unpacked)
	}
	// Move the scarf to Shared.
	moved := decodeAs[itemResponse](t, call(t, srv, me, "PATCH", "/trips/trip-1/packing/"+hers.ID, map[string]any{"owner_id": ""}))
	if moved.OwnerID != "" {
		t.Fatalf("moved: %+v", moved)
	}
}

func TestPrep_ModeAndPrivacy(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	srv := asServer(t, store)
	call(t, srv, me, "POST", "/trips/trip-1/packing", map[string]any{"label": "Kit"})
	call(t, srv, me, "POST", "/trips/trip-1/packing", map[string]any{"label": "Mine", "owner_id": me})
	call(t, srv, ana, "POST", "/trips/trip-1/packing", map[string]any{"label": "Hers", "owner_id": ana})
	call(t, srv, ana, "POST", "/trips/trip-1/todos", map[string]any{"title": "Her visa", "owner_id": ana})

	// Only the owner changes the mode.
	if r := call(t, srv, ana, "PUT", "/trips/trip-1/prep/settings", map[string]string{"mode": "each"}); r.StatusCode != http.StatusForbidden {
		t.Fatalf("editor changing mode: want 403, got %d", r.StatusCode)
	}
	if r := call(t, srv, me, "PUT", "/trips/trip-1/prep/settings", map[string]string{"mode": "both"}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("bad mode: want 422, got %d", r.StatusCode)
	}
	s := decodeAs[prepSettingsResponse](t, call(t, srv, me, "PUT", "/trips/trip-1/prep/settings", map[string]string{"mode": "each"}))
	if s.Mode != ModeEach {
		t.Fatalf("mode: %+v", s)
	}

	// Ana keeps hers private: I see the shared kit and my own, not hers.
	s = decodeAs[prepSettingsResponse](t, call(t, srv, ana, "PUT", "/trips/trip-1/prep/privacy", map[string]bool{"private": true}))
	if !s.Private || !slices.Equal(s.PrivateUsers, []string{ana}) {
		t.Fatalf("privacy: %+v", s)
	}
	got := labels(decodeAs[[]itemResponse](t, call(t, srv, me, "GET", "/trips/trip-1/packing", nil)))
	if !slices.Equal(got, []string{"Kit@", "Mine@" + me}) {
		t.Fatalf("my view: %v", got)
	}
	if todos := decodeAs[[]todoResponse](t, call(t, srv, me, "GET", "/trips/trip-1/todos", nil)); len(todos) != 0 {
		t.Fatalf("her private to-do shown: %+v", todos)
	}
	// She still sees everything of hers.
	if got := labels(decodeAs[[]itemResponse](t, call(t, srv, ana, "GET", "/trips/trip-1/packing", nil))); len(got) != 3 {
		t.Fatalf("her view: %v", got)
	}
	// Together again: one list, privacy doesn't hide anything.
	call(t, srv, me, "PUT", "/trips/trip-1/prep/settings", map[string]string{"mode": "together"})
	if got := labels(decodeAs[[]itemResponse](t, call(t, srv, me, "GET", "/trips/trip-1/packing", nil))); len(got) != 3 {
		t.Fatalf("together view: %v", got)
	}
}

func TestPrep_TodosHaveWhoDoesItAndWhoDidIt(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	srv := asServer(t, store)
	td := decodeAs[todoResponse](t, call(t, srv, me, "POST", "/trips/trip-1/todos", map[string]any{"title": "Exchange cedis", "owner_id": ana}))
	if td.OwnerID != ana {
		t.Fatalf("owner: %+v", td)
	}
	done := decodeAs[todoResponse](t, call(t, srv, ana, "PATCH", "/trips/trip-1/todos/"+td.ID, map[string]any{"done": true}))
	if !done.Done || done.DoneBy != ana {
		t.Fatalf("done: %+v", done)
	}
	shared := decodeAs[todoResponse](t, call(t, srv, me, "PATCH", "/trips/trip-1/todos/"+td.ID, map[string]any{"owner_id": ""}))
	if shared.OwnerID != "" || !shared.Done {
		t.Fatalf("given to Shared: %+v", shared)
	}
	if r := call(t, srv, me, "PATCH", "/trips/trip-1/todos/"+td.ID, map[string]any{"owner_id": stranger}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("stranger: want 422, got %d", r.StatusCode)
	}
}

func TestPrep_TemplateFillsYourBagWithAListEach(t *testing.T) {
	t.Parallel()
	store := newFakeStore()
	store.templates["tpl-1"] = TemplateDetail{
		Template: Template{ID: "tpl-1", OwnerID: me, Name: "Beach"},
		Items:    []TemplateItem{{Label: "Sunscreen", Quantity: 1}},
	}
	srv := asServer(t, store)
	apply := func() []itemResponse {
		return decodeAs[[]itemResponse](t, call(t, srv, me, "POST", "/trips/trip-1/packing/apply-template", map[string]string{"template_id": "tpl-1"}))
	}
	if got := apply(); len(got) != 1 || got[0].OwnerID != "" {
		t.Fatalf("together: %+v", got)
	}
	store.modes["trip-1"] = ModeEach
	if got := apply(); len(got) != 1 || got[0].OwnerID != me {
		t.Fatalf("each: %+v", got)
	}
}
