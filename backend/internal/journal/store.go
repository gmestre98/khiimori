package journal

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// journalStore is the persistence surface for journal entries and photos.
// The concrete pgxJournalStore implements it; unit tests supply a fake.
type journalStore interface {
	UpsertEntry(ctx context.Context, e UpsertEntry) (JournalEntry, error)
	// GetEntry returns the day's entry kept by ownerID ("" = the shared entry).
	GetEntry(ctx context.Context, dayID, ownerID string) (JournalEntry, error)
	// ListDayEntries returns every entry of the day, shared one first.
	ListDayEntries(ctx context.Context, dayID string) ([]JournalEntry, error)
	// TripMode returns how the trip keeps its journal: ModeTogether (default)
	// or ModeEach.
	TripMode(ctx context.Context, tripID string) (string, error)
	// SetTripMode stores the trip's journal mode.
	SetTripMode(ctx context.Context, tripID, mode string) error
	// PrivateUsers returns who keeps their journal to themselves on the trip.
	PrivateUsers(ctx context.Context, tripID string) ([]string, error)
	// SetPrivate marks userID's journal on the trip private or readable.
	SetPrivate(ctx context.Context, tripID, userID string, private bool) error
	// HasOwnEntries reports whether any day of the trip has a personal entry.
	HasOwnEntries(ctx context.Context, tripID string) (bool, error)
	InsertPhoto(ctx context.Context, p Photo) (Photo, error)
	ListPhotos(ctx context.Context, journalEntryID string) ([]Photo, error)
	// TripUsageBytes returns the sum of size_bytes for all original photos in
	// the trip (thumbnails are excluded from the cap — see photo.go).
	TripUsageBytes(ctx context.Context, tripID string) (int64, error)
	// UpdatePhotoThumbnail sets thumbnail_url on an existing photo row.
	UpdatePhotoThumbnail(ctx context.Context, photoID, thumbnailURL string) error
	// UpdatePhotoPreview sets the inline blur-up preview (data URI) on a photo row.
	UpdatePhotoPreview(ctx context.Context, photoID, preview string) error
	// PhotosMissingPreview returns up to limit photos that have no preview yet but
	// do have a thumbnail to derive one from — used by the startup backfill.
	PhotosMissingPreview(ctx context.Context, limit int) ([]Photo, error)
	// DeletePhotoForTrip atomically fetches and deletes the photo row, verifying
	// it belongs to tripID. Returns ErrPhotoNotFound if the photo does not exist
	// or does not belong to the trip.
	// Photos on someone else's own entry are not userID's to delete.
	DeletePhotoForTrip(ctx context.Context, photoID, tripID, userID string) (Photo, error)

	// DayInTrip reports whether dayID is a day of tripID.
	DayInTrip(ctx context.Context, dayID, tripID string) (bool, error)
	// GetPeopleNote returns the note with id, or ErrPeopleNoteNotFound.
	GetPeopleNote(ctx context.Context, id string) (PeopleNote, error)
	// InsertPeopleNote saves n, idempotently on its id: when a note with that id
	// already exists in the same trip it is returned with created=false; in
	// another trip, ErrPeopleNoteConflict.
	InsertPeopleNote(ctx context.Context, n PeopleNote) (saved PeopleNote, created bool, err error)
	// ListPeopleNotes returns the trip's notes, oldest first.
	ListPeopleNotes(ctx context.Context, tripID string) ([]PeopleNote, error)
	// DeletePeopleNoteForTrip deletes the note if it belongs to tripID and
	// returns it (for drawing cleanup), else ErrPeopleNoteNotFound.
	DeletePeopleNoteForTrip(ctx context.Context, id, tripID string) (PeopleNote, error)
}

// pgxJournalStore is the Postgres-backed journal store.
type pgxJournalStore struct {
	pool *pgxpool.Pool
}

// entryColumns is what every entry query returns, in scanEntry's order.
const entryColumns = `id::text, day_id::text, author_id::text, COALESCE(owner_id::text, ''),
	body, created_at, updated_at`

func scanEntry(row rowScanner) (JournalEntry, error) {
	var out JournalEntry
	err := row.Scan(&out.ID, &out.DayID, &out.AuthorID, &out.OwnerID, &out.Body,
		&out.CreatedAt, &out.UpdatedAt)
	return out, err
}

// UpsertEntry inserts or updates the day's entry for its owner (idempotent):
// the shared entry when OwnerID is "", else that person's own. author_id is
// set on every save so the last writer is always recorded.
func (s *pgxJournalStore) UpsertEntry(ctx context.Context, e UpsertEntry) (JournalEntry, error) {
	q := `
		INSERT INTO journal.journal_entries (day_id, author_id, owner_id, body)
		VALUES ($1::uuid, $2::uuid, NULLIF($3, '')::uuid, $4)
		ON CONFLICT (day_id, (COALESCE(owner_id, '00000000-0000-0000-0000-000000000000'::uuid)))
		DO UPDATE
		SET author_id  = EXCLUDED.author_id,
		    body       = EXCLUDED.body,
		    updated_at = now()
		RETURNING ` + entryColumns

	out, err := scanEntry(s.pool.QueryRow(ctx, q, e.DayID, e.AuthorID, e.OwnerID, e.Body))
	if err != nil {
		return JournalEntry{}, fmt.Errorf("journal: upsert entry: %w", err)
	}
	return out, nil
}

// GetEntry returns the day's entry kept by ownerID ("" = shared), or
// ErrEntryNotFound.
func (s *pgxJournalStore) GetEntry(ctx context.Context, dayID, ownerID string) (JournalEntry, error) {
	q := `SELECT ` + entryColumns + `
		FROM journal.journal_entries
		WHERE day_id = $1::uuid AND owner_id IS NOT DISTINCT FROM NULLIF($2, '')::uuid`

	out, err := scanEntry(s.pool.QueryRow(ctx, q, dayID, ownerID))
	if errors.Is(err, pgx.ErrNoRows) {
		return JournalEntry{}, ErrEntryNotFound
	}
	if err != nil {
		return JournalEntry{}, fmt.Errorf("journal: get entry: %w", err)
	}
	return out, nil
}

// ListDayEntries returns every entry of the day: the shared one first, then
// each person's, oldest first.
func (s *pgxJournalStore) ListDayEntries(ctx context.Context, dayID string) ([]JournalEntry, error) {
	q := `SELECT ` + entryColumns + `
		FROM journal.journal_entries
		WHERE day_id = $1::uuid
		ORDER BY owner_id IS NOT NULL, created_at`
	rows, err := s.pool.Query(ctx, q, dayID)
	if err != nil {
		return nil, fmt.Errorf("journal: list day entries: %w", err)
	}
	defer rows.Close()
	var out []JournalEntry
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return nil, fmt.Errorf("journal: scan day entry: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// TripMode returns the trip's journal mode; a trip with no setting is
// ModeTogether.
func (s *pgxJournalStore) TripMode(ctx context.Context, tripID string) (string, error) {
	var mode string
	err := s.pool.QueryRow(ctx,
		`SELECT mode FROM journal.trip_settings WHERE trip_id = $1::uuid`, tripID).Scan(&mode)
	if errors.Is(err, pgx.ErrNoRows) {
		return ModeTogether, nil
	}
	if err != nil {
		return "", fmt.Errorf("journal: trip mode: %w", err)
	}
	return mode, nil
}

// SetTripMode stores the trip's journal mode.
func (s *pgxJournalStore) SetTripMode(ctx context.Context, tripID, mode string) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO journal.trip_settings (trip_id, mode) VALUES ($1::uuid, $2)
		ON CONFLICT (trip_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()`,
		tripID, mode)
	if err != nil {
		return fmt.Errorf("journal: set trip mode: %w", err)
	}
	return nil
}

// PrivateUsers returns the users keeping their journal private on the trip.
func (s *pgxJournalStore) PrivateUsers(ctx context.Context, tripID string) ([]string, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT user_id::text FROM journal.private_journals WHERE trip_id = $1::uuid ORDER BY user_id`, tripID)
	if err != nil {
		return nil, fmt.Errorf("journal: private users: %w", err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("journal: scan private user: %w", err)
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// SetPrivate marks userID's journal on the trip private (or readable again).
func (s *pgxJournalStore) SetPrivate(ctx context.Context, tripID, userID string, private bool) error {
	var err error
	if private {
		_, err = s.pool.Exec(ctx, `
			INSERT INTO journal.private_journals (trip_id, user_id) VALUES ($1::uuid, $2::uuid)
			ON CONFLICT DO NOTHING`, tripID, userID)
	} else {
		_, err = s.pool.Exec(ctx,
			`DELETE FROM journal.private_journals WHERE trip_id = $1::uuid AND user_id = $2::uuid`,
			tripID, userID)
	}
	if err != nil {
		return fmt.Errorf("journal: set private: %w", err)
	}
	return nil
}

// HasOwnEntries reports whether any day of the trip has a personal entry.
func (s *pgxJournalStore) HasOwnEntries(ctx context.Context, tripID string) (bool, error) {
	var has bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM journal.journal_entries je
			JOIN trip.days d ON d.id = je.day_id
			WHERE d.trip_id = $1::uuid AND je.owner_id IS NOT NULL
		)`, tripID).Scan(&has)
	if err != nil {
		return false, fmt.Errorf("journal: has own entries: %w", err)
	}
	return has, nil
}

// InsertPhoto writes a Photo row. The caller must have already stored the object
// via MediaStore.Put (storage_url must be non-empty).
func (s *pgxJournalStore) InsertPhoto(ctx context.Context, p Photo) (Photo, error) {
	const q = `
		INSERT INTO journal.photos (journal_entry_id, storage_url, caption, size_bytes, is_thumbnail)
		VALUES ($1::uuid, $2, NULLIF($3, ''), $4, $5)
		RETURNING id::text, journal_entry_id::text, storage_url,
		          COALESCE(caption, ''), size_bytes, is_thumbnail,
		          COALESCE(thumbnail_url, ''), COALESCE(preview, ''), created_at`

	var out Photo
	err := s.pool.QueryRow(ctx, q, p.JournalEntryID, p.StorageURL, p.Caption, p.SizeBytes, p.IsThumbnail).Scan(
		&out.ID, &out.JournalEntryID, &out.StorageURL, &out.Caption, &out.SizeBytes, &out.IsThumbnail,
		&out.ThumbnailURL, &out.Preview, &out.CreatedAt,
	)
	if err != nil {
		return Photo{}, fmt.Errorf("journal: insert photo: %w", err)
	}
	return out, nil
}

// UpdatePhotoThumbnail sets the thumbnail_url on an existing photo row.
func (s *pgxJournalStore) UpdatePhotoThumbnail(ctx context.Context, photoID, thumbnailURL string) error {
	const q = `UPDATE journal.photos SET thumbnail_url = $2 WHERE id = $1::uuid`
	_, err := s.pool.Exec(ctx, q, photoID, thumbnailURL)
	if err != nil {
		return fmt.Errorf("journal: update photo thumbnail: %w", err)
	}
	return nil
}

// UpdatePhotoPreview sets the inline blur-up preview (data URI) on a photo row.
func (s *pgxJournalStore) UpdatePhotoPreview(ctx context.Context, photoID, preview string) error {
	const q = `UPDATE journal.photos SET preview = $2 WHERE id = $1::uuid`
	_, err := s.pool.Exec(ctx, q, photoID, preview)
	if err != nil {
		return fmt.Errorf("journal: update photo preview: %w", err)
	}
	return nil
}

// PhotosMissingPreview returns up to limit photos that have a thumbnail but no
// preview yet. The startup backfill uses this to generate previews for photos
// uploaded before the preview column existed. Only id and thumbnail_url are
// populated — that is all the backfill needs.
func (s *pgxJournalStore) PhotosMissingPreview(ctx context.Context, limit int) ([]Photo, error) {
	const q = `
		SELECT id::text, thumbnail_url
		FROM journal.photos
		WHERE preview IS NULL AND thumbnail_url IS NOT NULL AND thumbnail_url <> ''
		ORDER BY created_at ASC
		LIMIT $1`

	rows, err := s.pool.Query(ctx, q, limit)
	if err != nil {
		return nil, fmt.Errorf("journal: photos missing preview: %w", err)
	}
	defer rows.Close()

	var out []Photo
	for rows.Next() {
		var p Photo
		if err := rows.Scan(&p.ID, &p.ThumbnailURL); err != nil {
			return nil, fmt.Errorf("journal: scan photo missing preview: %w", err)
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("journal: photos missing preview rows: %w", err)
	}
	return out, nil
}

// TripUsageBytes returns the total original-photo bytes stored for a trip.
// Only original photos count toward the cap; thumbnails are free (see photo.go).
func (s *pgxJournalStore) TripUsageBytes(ctx context.Context, tripID string) (int64, error) {
	const q = `
		SELECT COALESCE(SUM(p.size_bytes), 0)
		FROM journal.photos p
		JOIN journal.journal_entries je ON je.id = p.journal_entry_id
		JOIN trip.days d ON d.id = je.day_id
		WHERE d.trip_id = $1::uuid AND p.is_thumbnail = FALSE`

	var total int64
	if err := s.pool.QueryRow(ctx, q, tripID).Scan(&total); err != nil {
		return 0, fmt.Errorf("journal: trip usage bytes: %w", err)
	}
	return total, nil
}

// ListPhotos returns all photos attached to a journal entry, ordered by creation time.
func (s *pgxJournalStore) ListPhotos(ctx context.Context, journalEntryID string) ([]Photo, error) {
	const q = `
		SELECT id::text, journal_entry_id::text, storage_url,
		       COALESCE(caption, ''), size_bytes, is_thumbnail,
		       COALESCE(thumbnail_url, ''), COALESCE(preview, ''), created_at
		FROM journal.photos
		WHERE journal_entry_id = $1::uuid
		ORDER BY created_at ASC`

	rows, err := s.pool.Query(ctx, q, journalEntryID)
	if err != nil {
		return nil, fmt.Errorf("journal: list photos: %w", err)
	}
	defer rows.Close()

	var out []Photo
	for rows.Next() {
		var p Photo
		if err := rows.Scan(&p.ID, &p.JournalEntryID, &p.StorageURL, &p.Caption, &p.SizeBytes, &p.IsThumbnail, &p.ThumbnailURL, &p.Preview, &p.CreatedAt); err != nil {
			return nil, fmt.Errorf("journal: scan photo: %w", err)
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("journal: list photos rows: %w", err)
	}
	return out, nil
}

// DeletePhotoForTrip atomically verifies the photo belongs to tripID and deletes
// the row. Returns the deleted Photo (with storage URLs for object cleanup) or
// ErrPhotoNotFound if the photo does not exist or is in a different trip.
func (s *pgxJournalStore) DeletePhotoForTrip(ctx context.Context, photoID, tripID, userID string) (Photo, error) {
	// CTE deletes the row only if it belongs to the trip (via journal_entries → trip.days).
	const q = `
		WITH target AS (
			SELECT p.id
			FROM journal.photos p
			JOIN journal.journal_entries je ON je.id = p.journal_entry_id
			JOIN trip.days d ON d.id = je.day_id
			WHERE p.id = $1::uuid AND d.trip_id = $2::uuid
			  AND (je.owner_id IS NULL OR je.owner_id = $3::uuid)
		)
		DELETE FROM journal.photos
		WHERE id IN (SELECT id FROM target)
		RETURNING id::text, journal_entry_id::text, storage_url,
		          COALESCE(caption, ''), size_bytes, is_thumbnail,
		          COALESCE(thumbnail_url, ''), created_at`

	var out Photo
	err := s.pool.QueryRow(ctx, q, photoID, tripID, userID).Scan(
		&out.ID, &out.JournalEntryID, &out.StorageURL, &out.Caption,
		&out.SizeBytes, &out.IsThumbnail, &out.ThumbnailURL, &out.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return Photo{}, ErrPhotoNotFound
	}
	if err != nil {
		return Photo{}, fmt.Errorf("journal: delete photo: %w", err)
	}
	return out, nil
}

// peopleNoteColumns is the column list every people-note query returns, in
// scanPeopleNote's order.
const peopleNoteColumns = `id::text, trip_id::text, day_id::text, body, author_name,
	author_from, COALESCE(drawing_url, ''), drawing_size, created_by::text, created_at`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanPeopleNote(row rowScanner) (PeopleNote, error) {
	var n PeopleNote
	err := row.Scan(&n.ID, &n.TripID, &n.DayID, &n.Body, &n.AuthorName,
		&n.AuthorFrom, &n.DrawingURL, &n.DrawingSize, &n.CreatedBy, &n.CreatedAt)
	return n, err
}

// DayInTrip reports whether dayID is a day of tripID. Ids that aren't UUIDs
// can't match any row.
func (s *pgxJournalStore) DayInTrip(ctx context.Context, dayID, tripID string) (bool, error) {
	if !isUUID(dayID) || !isUUID(tripID) {
		return false, nil
	}
	var ok bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM trip.days WHERE id = $1::uuid AND trip_id = $2::uuid)`,
		dayID, tripID).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("journal: day in trip: %w", err)
	}
	return ok, nil
}

// GetPeopleNote returns the note with id, or ErrPeopleNoteNotFound.
func (s *pgxJournalStore) GetPeopleNote(ctx context.Context, id string) (PeopleNote, error) {
	if !isUUID(id) {
		return PeopleNote{}, ErrPeopleNoteNotFound
	}
	n, err := scanPeopleNote(s.pool.QueryRow(ctx,
		`SELECT `+peopleNoteColumns+` FROM journal.people_notes WHERE id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return PeopleNote{}, ErrPeopleNoteNotFound
	}
	if err != nil {
		return PeopleNote{}, fmt.Errorf("journal: get people note: %w", err)
	}
	return n, nil
}

// InsertPeopleNote saves n, idempotently on its id (see journalStore).
func (s *pgxJournalStore) InsertPeopleNote(ctx context.Context, n PeopleNote) (PeopleNote, bool, error) {
	const q = `
		INSERT INTO journal.people_notes
			(id, trip_id, day_id, body, author_name, author_from, drawing_url, drawing_size, created_by)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, NULLIF($7, ''), $8, $9::uuid)
		ON CONFLICT (id) DO NOTHING
		RETURNING ` + peopleNoteColumns
	saved, err := scanPeopleNote(s.pool.QueryRow(ctx, q,
		n.ID, n.TripID, n.DayID, n.Body, n.AuthorName, n.AuthorFrom,
		n.DrawingURL, n.DrawingSize, n.CreatedBy))
	if err == nil {
		return saved, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return PeopleNote{}, false, fmt.Errorf("journal: insert people note: %w", err)
	}
	// The id already exists (a retry that raced the first request).
	existing, err := s.GetPeopleNote(ctx, n.ID)
	if err != nil {
		return PeopleNote{}, false, err
	}
	if existing.TripID != n.TripID {
		return PeopleNote{}, false, ErrPeopleNoteConflict
	}
	return existing, false, nil
}

// ListPeopleNotes returns the trip's notes, oldest first.
func (s *pgxJournalStore) ListPeopleNotes(ctx context.Context, tripID string) ([]PeopleNote, error) {
	if !isUUID(tripID) {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx,
		`SELECT `+peopleNoteColumns+` FROM journal.people_notes
		 WHERE trip_id = $1::uuid ORDER BY created_at ASC, id ASC`, tripID)
	if err != nil {
		return nil, fmt.Errorf("journal: list people notes: %w", err)
	}
	defer rows.Close()
	var out []PeopleNote
	for rows.Next() {
		n, err := scanPeopleNote(rows)
		if err != nil {
			return nil, fmt.Errorf("journal: scan people note: %w", err)
		}
		out = append(out, n)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("journal: list people notes rows: %w", err)
	}
	return out, nil
}

// DeletePeopleNoteForTrip deletes the note if it belongs to tripID.
func (s *pgxJournalStore) DeletePeopleNoteForTrip(ctx context.Context, id, tripID string) (PeopleNote, error) {
	if !isUUID(id) || !isUUID(tripID) {
		return PeopleNote{}, ErrPeopleNoteNotFound
	}
	n, err := scanPeopleNote(s.pool.QueryRow(ctx,
		`DELETE FROM journal.people_notes WHERE id = $1::uuid AND trip_id = $2::uuid
		 RETURNING `+peopleNoteColumns, id, tripID))
	if errors.Is(err, pgx.ErrNoRows) {
		return PeopleNote{}, ErrPeopleNoteNotFound
	}
	if err != nil {
		return PeopleNote{}, fmt.Errorf("journal: delete people note: %w", err)
	}
	return n, nil
}
