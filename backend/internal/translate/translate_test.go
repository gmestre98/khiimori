package translate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
)

type fakeTranslator struct {
	calls [][]string
	err   error
}

func (f *fakeTranslator) Translate(_ context.Context, texts []string, target string) ([]Translation, error) {
	if f.err != nil {
		return nil, f.err
	}
	f.calls = append(f.calls, append([]string(nil), texts...))
	out := make([]Translation, len(texts))
	for i, t := range texts {
		out[i] = Translation{Text: "[" + target + "] " + t, Source: "pt"}
	}
	return out, nil
}

type memCache map[string]Translation

func (c memCache) Get(_ context.Context, target string, hashes []string) (map[string]Translation, error) {
	out := map[string]Translation{}
	for _, h := range hashes {
		if t, ok := c[target+"/"+h]; ok {
			out[h] = t
		}
	}
	return out, nil
}

func (c memCache) Put(_ context.Context, target string, items map[string]Translation) error {
	for h, t := range items {
		c[target+"/"+h] = t
	}
	return nil
}

func withUser(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(authn.WithPrincipal(r.Context(), authn.Principal{UserID: "u1"})))
	})
}

func server(t *testing.T, tr Translator, cache Cache) (*Module, string) {
	t.Helper()
	m := New(tr, cache, withUser)
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return m, srv.URL
}

func post(t *testing.T, url string, body any) (*http.Response, translateResponse) {
	t.Helper()
	b, _ := json.Marshal(body)
	res, err := http.Post(url+"/translate", "application/json", bytes.NewReader(b))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer func() { _ = res.Body.Close() }()
	var out translateResponse
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res, out
}

func TestTranslate_TranslatesAndCaches(t *testing.T) {
	t.Parallel()
	tr := &fakeTranslator{}
	_, url := server(t, tr, memCache{})
	res, out := post(t, url, translateRequest{Texts: []string{"Olá", "", "Olá", "Adeus"}, Target: "fr"})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d", res.StatusCode)
	}
	want := []string{"[fr] Olá", "", "[fr] Olá", "[fr] Adeus"}
	for i, w := range want {
		if out.Translations[i].Text != w {
			t.Errorf("translation %d = %q, want %q", i, out.Translations[i].Text, w)
		}
	}
	if len(tr.calls) != 1 || len(tr.calls[0]) != 2 {
		t.Fatalf("want one call with 2 distinct texts, got %v", tr.calls)
	}
	// Same texts again: all from the cache.
	post(t, url, translateRequest{Texts: []string{"Olá", "Adeus"}, Target: "fr"})
	if len(tr.calls) != 1 {
		t.Errorf("cached texts were sent again: %v", tr.calls)
	}
	// Another language is a separate translation.
	post(t, url, translateRequest{Texts: []string{"Olá"}, Target: "en"})
	if len(tr.calls) != 2 {
		t.Errorf("want a call for the new language, got %v", tr.calls)
	}
}

func TestTranslate_Validation(t *testing.T) {
	t.Parallel()
	_, url := server(t, &fakeTranslator{}, nil)
	cases := []struct {
		name string
		body translateRequest
	}{
		{"bad target", translateRequest{Texts: []string{"x"}, Target: "French!"}},
		{"too many", translateRequest{Texts: make([]string, maxTexts+1), Target: "fr"}},
		{"too long", translateRequest{Texts: []string{strings.Repeat("a", maxTextRunes+1)}, Target: "fr"}},
	}
	for _, tc := range cases {
		res, _ := post(t, url, tc.body)
		if res.StatusCode != http.StatusUnprocessableEntity {
			t.Errorf("%s: want 422, got %d", tc.name, res.StatusCode)
		}
	}
}

func TestTranslate_UnavailableWithoutTranslator(t *testing.T) {
	t.Parallel()
	_, url := server(t, nil, nil)
	res, _ := post(t, url, translateRequest{Texts: []string{"Olá"}, Target: "fr"})
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("want 503, got %d", res.StatusCode)
	}
}

func TestTranslate_ServiceErrorIs502(t *testing.T) {
	t.Parallel()
	_, url := server(t, &fakeTranslator{err: errors.New("boom")}, nil)
	res, _ := post(t, url, translateRequest{Texts: []string{"Olá"}, Target: "fr"})
	if res.StatusCode != http.StatusBadGateway {
		t.Errorf("want 502, got %d", res.StatusCode)
	}
}

func TestTranslate_DailyLimitPerUser(t *testing.T) {
	t.Parallel()
	m, url := server(t, &fakeTranslator{}, nil)
	m.now = func() time.Time { return time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC) }
	m.usage["u1"] = dailyUsage{day: "2026-12-13", runes: maxDailyRunes - 2}
	res, _ := post(t, url, translateRequest{Texts: []string{"Olá!"}, Target: "fr"})
	if res.StatusCode != http.StatusTooManyRequests {
		t.Errorf("want 429, got %d", res.StatusCode)
	}
	m.now = func() time.Time { return time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC) }
	res, _ = post(t, url, translateRequest{Texts: []string{"Olá!"}, Target: "fr"})
	if res.StatusCode != http.StatusOK {
		t.Errorf("next day: want 200, got %d", res.StatusCode)
	}
}

func TestGoogleTranslator_CallsCloudTranslation(t *testing.T) {
	t.Parallel()
	var got struct {
		Q      []string `json:"q"`
		Target string   `json:"target"`
		Format string   `json:"format"`
	}
	var auth string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = w.Write([]byte(`{"data":{"translations":[{"translatedText":"Bonjour &amp; merci","detectedSourceLanguage":"pt"}]}}`))
	}))
	defer api.Close()
	g := &GoogleTranslator{
		client:   api.Client(),
		endpoint: api.URL,
		token:    func(context.Context) (string, error) { return "tok", nil },
	}
	out, err := g.Translate(context.Background(), []string{"Olá e obrigado"}, "fr")
	if err != nil {
		t.Fatalf("translate: %v", err)
	}
	if auth != "Bearer tok" || got.Target != "fr" || got.Format != "text" || got.Q[0] != "Olá e obrigado" {
		t.Errorf("unexpected request: auth=%q body=%+v", auth, got)
	}
	if out[0].Text != "Bonjour & merci" || out[0].Source != "pt" {
		t.Errorf("unexpected result: %+v", out[0])
	}
}

func TestMetadataTokenSource_CachesToken(t *testing.T) {
	t.Parallel()
	calls := 0
	md := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Header.Get("Metadata-Flavor") != "Google" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(`{"access_token":"abc","expires_in":3600}`))
	}))
	defer md.Close()
	s := &metadataTokenSource{client: md.Client(), url: md.URL}
	for i := 0; i < 3; i++ {
		tok, err := s.Token(context.Background())
		if err != nil || tok != "abc" {
			t.Fatalf("token: %q %v", tok, err)
		}
	}
	if calls != 1 {
		t.Errorf("want 1 metadata call, got %d", calls)
	}
}
