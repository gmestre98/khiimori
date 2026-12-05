package journal

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// --- fakeStore: people notes ---

func (s *fakeStore) DayInTrip(_ context.Context, dayID, tripID string) (bool, error) {
	return s.dayTrip[dayID] == tripID, nil
}

func (s *fakeStore) GetPeopleNote(_ context.Context, id string) (PeopleNote, error) {
	for _, n := range s.people {
		if n.ID == id {
			return n, nil
		}
	}
	return PeopleNote{}, ErrPeopleNoteNotFound
}

func (s *fakeStore) InsertPeopleNote(ctx context.Context, n PeopleNote) (PeopleNote, bool, error) {
	if existing, err := s.GetPeopleNote(ctx, n.ID); err == nil {
		if existing.TripID != n.TripID {
			return PeopleNote{}, false, ErrPeopleNoteConflict
		}
		return existing, false, nil
	}
	n.CreatedAt = time.Now()
	s.people = append(s.people, n)
	return n, true, nil
}

func (s *fakeStore) ListPeopleNotes(_ context.Context, tripID string) ([]PeopleNote, error) {
	var out []PeopleNote
	for _, n := range s.people {
		if n.TripID == tripID {
			out = append(out, n)
		}
	}
	return out, nil
}

func (s *fakeStore) DeletePeopleNoteForTrip(_ context.Context, id, tripID string) (PeopleNote, error) {
	for i, n := range s.people {
		if n.ID == id && n.TripID == tripID {
			s.people = append(s.people[:i], s.people[i+1:]...)
			return n, nil
		}
	}
	return PeopleNote{}, ErrPeopleNoteNotFound
}

// --- helpers ---

const (
	noteID1 = "6f1f6a3e-7a2b-4c1d-9e8f-0a1b2c3d4e5f"
	noteID2 = "0d9c8b7a-6e5f-4a3b-8c2d-1e0f9a8b7c6d"
)

var tinyPNG = append([]byte("\x89PNG\r\n\x1a\n"), []byte("fake-png-body")...)

func postPeople(t *testing.T, url string, fields map[string]string, drawing []byte) *http.Response {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		_ = mw.WriteField(k, v)
	}
	if drawing != nil {
		fw, err := mw.CreateFormFile("drawing", "drawing.png")
		if err != nil {
			t.Fatalf("form file: %v", err)
		}
		_, _ = fw.Write(drawing)
	}
	_ = mw.Close()
	resp, err := http.Post(url, mw.FormDataContentType(), &buf)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	return resp
}

func peopleServer(t *testing.T, authz Authorizer) (*fakeStore, *fakeMediaStore, string) {
	t.Helper()
	store := newFakeStore()
	store.dayTrip["day-1"] = "trip-1"
	store.dayTrip["day-x"] = "trip-2"
	mod := newTestModule(store, authz)
	media := newFakeMediaStore()
	mod.media = media
	mux := http.NewServeMux()
	mod.RegisterRoutes(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return store, media, srv.URL
}

func decodeNote(t *testing.T, resp *http.Response) peopleNoteResponse {
	t.Helper()
	var out peopleNoteResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return out
}

// --- tests ---

func TestPeople_CreateWithDrawingAndList(t *testing.T) {
	t.Parallel()
	_, media, srv := peopleServer(t, allowAuthz{})

	resp := postPeople(t, srv+"/trips/trip-1/days/day-1/people", map[string]string{
		"id": noteID1, "body": "  Come back for the jazz festival!  ", "name": "Awa", "from": "Saint-Louis",
	}, tinyPNG)
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("want 201, got %d", resp.StatusCode)
	}
	got := decodeNote(t, resp)
	if got.ID != noteID1 || got.Body != "Come back for the jazz festival!" || got.AuthorName != "Awa" || got.DayID != "day-1" {
		t.Errorf("unexpected note: %+v", got)
	}
	if !strings.Contains(got.DrawingURL, "trips/trip-1/people-") || !strings.HasSuffix(strings.Split(got.DrawingURL, "?")[0], ".png") {
		t.Errorf("drawing url: %q", got.DrawingURL)
	}
	if len(media.objects) != 1 {
		t.Errorf("want 1 stored drawing, got %d", len(media.objects))
	}

	list, err := http.Get(srv + "/trips/trip-1/people")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	defer func() { _ = list.Body.Close() }()
	var notes []peopleNoteResponse
	_ = json.NewDecoder(list.Body).Decode(&notes)
	if len(notes) != 1 || notes[0].ID != noteID1 {
		t.Errorf("list: %+v", notes)
	}
}

func TestPeople_RetryWithSameIDIsIdempotent(t *testing.T) {
	t.Parallel()
	store, media, srv := peopleServer(t, allowAuthz{})
	fields := map[string]string{"id": noteID1, "body": "Hello"}
	first := postPeople(t, srv+"/trips/trip-1/days/day-1/people", fields, tinyPNG)
	_ = first.Body.Close()
	again := postPeople(t, srv+"/trips/trip-1/days/day-1/people", fields, tinyPNG)
	defer func() { _ = again.Body.Close() }()
	if again.StatusCode != http.StatusOK {
		t.Fatalf("retry: want 200, got %d", again.StatusCode)
	}
	if len(store.people) != 1 || len(media.objects) != 1 {
		t.Errorf("retry created duplicates: %d notes, %d drawings", len(store.people), len(media.objects))
	}
}

func TestPeople_Validation(t *testing.T) {
	t.Parallel()
	_, _, srv := peopleServer(t, allowAuthz{})
	cases := []struct {
		name    string
		fields  map[string]string
		drawing []byte
		want    int
	}{
		{"empty note", map[string]string{"name": "Awa"}, nil, http.StatusUnprocessableEntity},
		{"bad id", map[string]string{"id": "nope", "body": "x"}, nil, http.StatusUnprocessableEntity},
		{"long body", map[string]string{"body": strings.Repeat("é", maxPeopleBodyRunes+1)}, nil, http.StatusUnprocessableEntity},
		{"long name", map[string]string{"body": "x", "name": strings.Repeat("a", maxPeopleNameRunes+1)}, nil, http.StatusUnprocessableEntity},
		{"not a png", map[string]string{"body": "x"}, []byte("GIF89a..."), http.StatusUnprocessableEntity},
		{"drawing only", map[string]string{"id": noteID2}, tinyPNG, http.StatusCreated},
		{"body only, server id", map[string]string{"body": "Obrigada!"}, nil, http.StatusCreated},
	}
	for _, tc := range cases {
		resp := postPeople(t, srv+"/trips/trip-1/days/day-1/people", tc.fields, tc.drawing)
		_ = resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Errorf("%s: want %d, got %d", tc.name, tc.want, resp.StatusCode)
		}
	}
}

func TestPeople_DayMustBelongToTrip(t *testing.T) {
	t.Parallel()
	_, _, srv := peopleServer(t, allowAuthz{})
	resp := postPeople(t, srv+"/trips/trip-1/days/day-x/people", map[string]string{"body": "hi"}, nil)
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("want 404, got %d", resp.StatusCode)
	}
}

func TestPeople_IDUsedByAnotherTripConflicts(t *testing.T) {
	t.Parallel()
	store, _, srv := peopleServer(t, allowAuthz{})
	store.people = append(store.people, PeopleNote{ID: noteID1, TripID: "trip-2", DayID: "day-x", Body: "x"})
	resp := postPeople(t, srv+"/trips/trip-1/days/day-1/people", map[string]string{"id": noteID1, "body": "hi"}, nil)
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusConflict {
		t.Errorf("want 409, got %d", resp.StatusCode)
	}
}

func TestPeople_DeniedWithoutAccess(t *testing.T) {
	t.Parallel()
	_, _, srv := peopleServer(t, denyAuthz{})
	resp := postPeople(t, srv+"/trips/trip-1/days/day-1/people", map[string]string{"body": "hi"}, nil)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("create: want 404, got %d", resp.StatusCode)
	}
	list, _ := http.Get(srv + "/trips/trip-1/people")
	_ = list.Body.Close()
	if list.StatusCode != http.StatusNotFound {
		t.Errorf("list: want 404, got %d", list.StatusCode)
	}
}

func TestPeople_DeleteRemovesNoteAndDrawing(t *testing.T) {
	t.Parallel()
	store, media, srv := peopleServer(t, allowAuthz{})
	resp := postPeople(t, srv+"/trips/trip-1/days/day-1/people", map[string]string{"id": noteID1}, tinyPNG)
	_ = resp.Body.Close()

	del := func(path string) int {
		req, _ := http.NewRequest(http.MethodDelete, srv+path, nil)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("delete: %v", err)
		}
		_ = r.Body.Close()
		return r.StatusCode
	}
	if code := del("/trips/trip-2/people/" + noteID1); code != http.StatusNotFound {
		t.Errorf("other trip: want 404, got %d", code)
	}
	if code := del("/trips/trip-1/people/" + noteID1); code != http.StatusNoContent {
		t.Errorf("want 204, got %d", code)
	}
	if len(store.people) != 0 || len(media.objects) != 0 {
		t.Errorf("left behind: %d notes, %d drawings", len(store.people), len(media.objects))
	}
}

func TestNewUUIDIsValid(t *testing.T) {
	t.Parallel()
	for i := 0; i < 20; i++ {
		if id := newUUID(); !isUUID(id) {
			t.Fatalf("invalid uuid %q", id)
		}
	}
}
