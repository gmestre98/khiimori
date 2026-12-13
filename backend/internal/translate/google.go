package translate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/http"
	"sync"
	"time"
)

// GoogleTranslator calls Cloud Translation (v2 REST) with an OAuth token for
// the service's own identity, taken from the Cloud Run metadata server — no
// API key and no client library.
type GoogleTranslator struct {
	client   *http.Client
	endpoint string                                    // Cloud Translation URL
	token    func(ctx context.Context) (string, error) // bearer token source
}

// NewGoogleTranslator builds a translator for a service running on Google
// Cloud (Cloud Run), authenticating as the runtime service account.
func NewGoogleTranslator(client *http.Client) *GoogleTranslator {
	ts := &metadataTokenSource{client: client, url: metadataTokenURL}
	return &GoogleTranslator{
		client:   client,
		endpoint: "https://translation.googleapis.com/language/translate/v2",
		token:    ts.Token,
	}
}

// Translate sends texts to Cloud Translation, at most 128 per call (the API's
// limit), and returns one Translation per text, in order.
func (g *GoogleTranslator) Translate(ctx context.Context, texts []string, target string) ([]Translation, error) {
	out := make([]Translation, 0, len(texts))
	for start := 0; start < len(texts); start += 128 {
		end := min(start+128, len(texts))
		got, err := g.call(ctx, texts[start:end], target)
		if err != nil {
			return nil, err
		}
		out = append(out, got...)
	}
	return out, nil
}

func (g *GoogleTranslator) call(ctx context.Context, texts []string, target string) ([]Translation, error) {
	token, err := g.token(ctx)
	if err != nil {
		return nil, fmt.Errorf("translate: token: %w", err)
	}
	body, _ := json.Marshal(map[string]any{"q": texts, "target": target, "format": "text"})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, g.endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := g.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("translate: request: %w", err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("translate: cloud translation returned HTTP %d", res.StatusCode)
	}
	var decoded struct {
		Data struct {
			Translations []struct {
				TranslatedText         string `json:"translatedText"`
				DetectedSourceLanguage string `json:"detectedSourceLanguage"`
			} `json:"translations"`
		} `json:"data"`
	}
	if err := json.NewDecoder(res.Body).Decode(&decoded); err != nil {
		return nil, fmt.Errorf("translate: decode: %w", err)
	}
	if len(decoded.Data.Translations) != len(texts) {
		return nil, errors.New("translate: cloud translation returned a different number of texts")
	}
	out := make([]Translation, len(texts))
	for i, t := range decoded.Data.Translations {
		// format=text should return plain text; unescape defensively anyway.
		out[i] = Translation{Text: html.UnescapeString(t.TranslatedText), Source: t.DetectedSourceLanguage}
	}
	return out, nil
}

const metadataTokenURL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"

// metadataTokenSource fetches and caches the runtime service account's access
// token from the metadata server, renewing it a minute before it expires.
type metadataTokenSource struct {
	client *http.Client
	url    string

	mu      sync.Mutex
	token   string
	expires time.Time
}

func (s *metadataTokenSource) Token(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.token != "" && time.Until(s.expires) > time.Minute {
		return s.token, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Metadata-Flavor", "Google")
	res, err := s.client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("metadata server returned HTTP %d", res.StatusCode)
	}
	var tok struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.NewDecoder(res.Body).Decode(&tok); err != nil {
		return "", err
	}
	if tok.AccessToken == "" {
		return "", errors.New("metadata server returned no token")
	}
	s.token = tok.AccessToken
	s.expires = time.Now().Add(time.Duration(tok.ExpiresIn) * time.Second)
	return s.token, nil
}
