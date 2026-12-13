package translate

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"
)

// PgxCache is the Postgres-backed translation cache (translate.cache).
type PgxCache struct {
	pool *pgxpool.Pool
}

// NewPgxCache returns a cache over pool.
func NewPgxCache(pool *pgxpool.Pool) *PgxCache { return &PgxCache{pool: pool} }

// Get returns the cached translations into target for the given hashes.
func (c *PgxCache) Get(ctx context.Context, target string, hashes []string) (map[string]Translation, error) {
	out := map[string]Translation{}
	if len(hashes) == 0 {
		return out, nil
	}
	rows, err := c.pool.Query(ctx,
		`SELECT hash, translated, source FROM translate.cache WHERE target = $1 AND hash = ANY($2)`,
		target, hashes)
	if err != nil {
		return nil, fmt.Errorf("translate: cache get: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var hash string
		var t Translation
		if err := rows.Scan(&hash, &t.Text, &t.Source); err != nil {
			return nil, fmt.Errorf("translate: cache scan: %w", err)
		}
		out[hash] = t
	}
	return out, rows.Err()
}

// Put stores translations into target, keeping any already cached.
func (c *PgxCache) Put(ctx context.Context, target string, items map[string]Translation) error {
	if len(items) == 0 {
		return nil
	}
	hashes := make([]string, 0, len(items))
	texts := make([]string, 0, len(items))
	sources := make([]string, 0, len(items))
	for h, t := range items {
		hashes = append(hashes, h)
		texts = append(texts, t.Text)
		sources = append(sources, t.Source)
	}
	_, err := c.pool.Exec(ctx, `
		INSERT INTO translate.cache (hash, target, translated, source)
		SELECT h, $1, t, s FROM unnest($2::text[], $3::text[], $4::text[]) AS x(h, t, s)
		ON CONFLICT (hash, target) DO NOTHING`,
		target, hashes, texts, sources)
	if err != nil {
		return fmt.Errorf("translate: cache put: %w", err)
	}
	return nil
}
