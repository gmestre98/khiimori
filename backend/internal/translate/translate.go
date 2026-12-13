// Package translate serves POST /translate: it translates short texts (journal
// entries, People notes) into a language the reader chooses. Translations are
// cached by the SHA-256 of the source text and the target language, so the
// same text is only sent to the translation service once per language — an
// edit makes a new hash and so a fresh translation.
package translate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
)

const (
	maxTexts       = 100
	maxTextRunes   = 5000
	maxRequestRune = 30000
	// maxDailyRunes caps how much *new* (uncached) text one person can send to
	// the translation service per day on one server instance.
	maxDailyRunes = 300000
)

var targetRe = regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z]{2,4})?$`)

// Translation is one translated text and the language it was detected in.
type Translation struct {
	Text   string `json:"text"`
	Source string `json:"source"`
}

// Translator translates texts into target (a BCP-47 code such as "fr").
type Translator interface {
	Translate(ctx context.Context, texts []string, target string) ([]Translation, error)
}

// Cache stores translations by source-text hash and target language.
type Cache interface {
	Get(ctx context.Context, target string, hashes []string) (map[string]Translation, error)
	Put(ctx context.Context, target string, items map[string]Translation) error
}

// Module is the translate module's HTTP surface.
type Module struct {
	translator  Translator // nil: translation unavailable (503)
	cache       Cache      // nil: no cache
	requireAuth httpx.Middleware

	mu    sync.Mutex
	usage map[string]dailyUsage // userID → today's uncached characters
	now   func() time.Time
}

type dailyUsage struct {
	day   string
	runes int
}

// New builds the module. translator may be nil (e.g. local development), in
// which case POST /translate answers 503.
func New(translator Translator, cache Cache, requireAuth httpx.Middleware) *Module {
	return &Module{
		translator:  translator,
		cache:       cache,
		requireAuth: requireAuth,
		usage:       map[string]dailyUsage{},
		now:         time.Now,
	}
}

// RegisterRoutes mounts POST /translate.
func (m *Module) RegisterRoutes(mux *http.ServeMux) {
	mux.Handle("POST /translate", m.requireAuth(http.HandlerFunc(m.handleTranslate)))
}

var _ httpx.RouteRegistrar = (*Module)(nil)

// Hash is the cache key of a source text.
func Hash(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

type translateRequest struct {
	Texts  []string `json:"texts"`
	Target string   `json:"target"`
}

type translateResponse struct {
	Translations []Translation `json:"translations"`
}

func (m *Module) handleTranslate(w http.ResponseWriter, r *http.Request) {
	principal, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
		return
	}
	var req translateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", "invalid request body"))
		return
	}
	if !targetRe.MatchString(req.Target) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", "target must be a language code such as \"fr\""))
		return
	}
	if len(req.Texts) > maxTexts {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", "too many texts"))
		return
	}
	total := 0
	for _, t := range req.Texts {
		n := utf8.RuneCountInString(t)
		if n > maxTextRunes {
			httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", "a text is too long to translate"))
			return
		}
		total += n
	}
	if total > maxRequestRune {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", "too much text in one request"))
		return
	}

	out, err := m.translate(r.Context(), principal.UserID, req.Texts, req.Target)
	switch {
	case errors.Is(err, errUnavailable):
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusServiceUnavailable, "translation_unavailable", "translation is not available"))
	case errors.Is(err, errQuota):
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusTooManyRequests, "translation_quota", "daily translation limit reached"))
	case err != nil:
		platformlog.FromContext(r.Context()).Error("translate: translate", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadGateway, "translation_failed", "translation failed"))
	default:
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(translateResponse{Translations: out})
	}
}

var (
	errUnavailable = errors.New("translate: unavailable")
	errQuota       = errors.New("translate: daily quota reached")
)

// translate answers from the cache where it can and sends only the rest (each
// distinct text once) to the translator, then caches what came back.
func (m *Module) translate(ctx context.Context, userID string, texts []string, target string) ([]Translation, error) {
	out := make([]Translation, len(texts))
	hashes := make([]string, len(texts))
	for i, t := range texts {
		hashes[i] = Hash(t)
	}
	cached := map[string]Translation{}
	if m.cache != nil {
		if got, err := m.cache.Get(ctx, target, hashes); err == nil {
			cached = got
		} else {
			platformlog.FromContext(ctx).Error("translate: cache get", "err", err.Error())
		}
	}

	var missing []string
	seen := map[string]bool{}
	runes := 0
	for i, t := range texts {
		if t == "" {
			continue
		}
		if _, ok := cached[hashes[i]]; ok || seen[hashes[i]] {
			continue
		}
		seen[hashes[i]] = true
		missing = append(missing, t)
		runes += utf8.RuneCountInString(t)
	}

	if len(missing) > 0 {
		if m.translator == nil {
			return nil, errUnavailable
		}
		if !m.spend(userID, runes) {
			return nil, errQuota
		}
		got, err := m.translator.Translate(ctx, missing, target)
		if err != nil {
			return nil, err
		}
		if len(got) != len(missing) {
			return nil, errors.New("translate: translator returned a different number of texts")
		}
		fresh := make(map[string]Translation, len(missing))
		for i, t := range missing {
			fresh[Hash(t)] = got[i]
			cached[Hash(t)] = got[i]
		}
		if m.cache != nil {
			if err := m.cache.Put(ctx, target, fresh); err != nil {
				platformlog.FromContext(ctx).Error("translate: cache put", "err", err.Error())
			}
		}
	}

	for i, t := range texts {
		if t == "" {
			continue
		}
		out[i] = cached[hashes[i]]
	}
	return out, nil
}

// spend records runes of new text for userID today; false when that would go
// over the daily cap.
func (m *Module) spend(userID string, runes int) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	day := m.now().UTC().Format("2006-01-02")
	u := m.usage[userID]
	if u.day != day {
		u = dailyUsage{day: day}
	}
	if u.runes+runes > maxDailyRunes {
		return false
	}
	u.runes += runes
	m.usage[userID] = u
	return true
}
