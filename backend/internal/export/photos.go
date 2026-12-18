package export

import (
	"context"
	"encoding/base64"
	"strings"
	"sync"
)

// defaultMaxEmbedBytes bounds the total size of inlined photo bytes so a
// photo-heavy trip can't produce an unwieldy document. ~15 MiB of thumbnails is
// plenty for a travelogue while staying well within a synchronous request.
const defaultMaxEmbedBytes int64 = 15 << 20

// allowedImageTypes is the set of content types we will inline. Anything else is
// coerced to image/jpeg so a stray/hostile content-type can't shape the data URI.
var allowedImageTypes = map[string]bool{
	"image/jpeg": true,
	"image/png":  true,
	"image/webp": true,
	"image/gif":  true,
}

// ImageFetcher fetches a photo's bytes by reference (its thumbnail URL/key). The
// composition root satisfies it over the media store; the export package never
// talks to storage directly. An error means "skip this photo".
type ImageFetcher interface {
	FetchImage(ctx context.Context, ref string) (contentType string, data []byte, err error)
}

// EmbedOptions controls photo embedding.
type EmbedOptions struct {
	// Include gates embedding entirely: false → a text-only document (no fetches).
	Include bool
	// MaxTotalBytes caps the total inlined image bytes; <= 0 uses the default.
	MaxTotalBytes int64
	// Concurrency is how many photos are fetched at once; <= 0 fetches one by one.
	Concurrency int
}

// originalFetchConcurrency caps parallel fetches of full-size originals, which
// are megabytes each, to keep memory bounded.
const originalFetchConcurrency = 4

// EmbedPhotos inlines each journal photo as a data: URI on Photo.Data until the
// total would exceed the byte budget. Thumbnails go first, in trip order; photos
// that only have a full-size original get whatever budget is left, so one large
// original can't push out the photos after it. Photos it can't embed — budget
// exhausted or a fetch error — are left without Data and counted in
// Model.PhotosOmitted (only when Include is true; an excluded run leaves the
// count at zero since text-only is a deliberate choice). It never fails: a fetch
// error skips one photo, it doesn't abort the export.
func EmbedPhotos(ctx context.Context, m *Model, fetcher ImageFetcher, opts EmbedOptions) {
	if m == nil {
		return
	}
	if !opts.Include || fetcher == nil {
		return // text-only: leave every Photo.Data empty; the renderer omits them
	}
	budget := opts.MaxTotalBytes
	if budget <= 0 {
		budget = defaultMaxEmbedBytes
	}
	concurrency := max(opts.Concurrency, 1)

	var thumbs, originals []photoRef
	for di := range m.Days {
		j := m.Days[di].Journal
		if j == nil {
			continue
		}
		for pi := range j.Photos {
			p := &j.Photos[pi]
			switch {
			case p.ThumbnailURL != "":
				thumbs = append(thumbs, photoRef{p, p.ThumbnailURL})
			case p.StorageURL != "":
				originals = append(originals, photoRef{p, p.StorageURL})
			}
		}
	}

	used, omitted := embedInOrder(ctx, fetcher, thumbs, budget, concurrency)
	_, omittedOriginals := embedInOrder(ctx, fetcher, originals, budget-used, min(concurrency, originalFetchConcurrency))
	m.PhotosOmitted = omitted + omittedOriginals
}

// photoRef is a photo to embed and the stored image to embed it from.
type photoRef struct {
	photo *Photo
	ref   string
}

// embedInOrder fetches refs in parallel batches and embeds them in order until
// one overflows the budget; after that batch it stops fetching. It returns the
// bytes used and how many photos were left out.
func embedInOrder(ctx context.Context, fetcher ImageFetcher, refs []photoRef, budget int64, concurrency int) (used int64, omitted int) {
	type fetched struct {
		contentType string
		data        []byte
		err         error
	}
	for start := 0; start < len(refs); start += concurrency {
		batch := refs[start:min(start+concurrency, len(refs))]
		results := make([]fetched, len(batch))
		var wg sync.WaitGroup
		for i := range batch {
			wg.Add(1)
			go func() {
				defer wg.Done()
				r := &results[i]
				r.contentType, r.data, r.err = fetcher.FetchImage(ctx, batch[i].ref)
			}()
		}
		wg.Wait()

		for i, r := range results {
			if r.err != nil || len(r.data) == 0 {
				omitted++
				continue // best-effort: skip a photo we couldn't read
			}
			// Budget against the base64-encoded size — that's what actually lands
			// in the document (~33% larger than the raw bytes).
			encoded := int64(base64.StdEncoding.EncodedLen(len(r.data)))
			if used+encoded > budget {
				// Budget exhausted — don't waste fetches on the rest.
				return used, omitted + len(refs) - start - i
			}
			batch[i].photo.Data = dataURI(r.contentType, r.data)
			used += encoded
		}
	}
	return used, omitted
}

// dataURI builds a base64 data: URI, constraining the content type to a known
// image type so it can be safely emitted into an <img src> (see safeURL).
func dataURI(contentType string, data []byte) string {
	ct := strings.ToLower(strings.TrimSpace(contentType))
	if !allowedImageTypes[ct] {
		ct = "image/jpeg"
	}
	return "data:" + ct + ";base64," + base64.StdEncoding.EncodeToString(data)
}
