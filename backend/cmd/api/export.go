package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"cloud.google.com/go/storage"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/oauth2"

	"github.com/gmestre98/khiimori/backend/internal/auth"
	"github.com/gmestre98/khiimori/backend/internal/budget"
	"github.com/gmestre98/khiimori/backend/internal/export"
	"github.com/gmestre98/khiimori/backend/internal/exportstore"
	"github.com/gmestre98/khiimori/backend/internal/gdrive"
	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
	"github.com/gmestre98/khiimori/backend/internal/sharing"
	"github.com/gmestre98/khiimori/backend/internal/trip"
)

// ExportGoogleDocPath is the trip-export endpoint (M13.3 S4).
const ExportGoogleDocPath = "/trips/{tripID}/export/google-doc"

// ExportAllGoogleDocPath is the all-trips export endpoint (M13.5): every trip the
// user can see, combined into one Google Doc with a per-trip outline.
const ExportAllGoogleDocPath = "/export/all/google-doc"

// driveClient is the Drive operations the export handler needs; *gdrive.Client
// satisfies it, and tests inject a fake. It is a superset of
// exportstore.FolderManager, so it can be passed straight to ResolveFolder.
type driveClient interface {
	CreateDoc(ctx context.Context, ts oauth2.TokenSource, name, folderID string, html []byte) (fileID, webViewLink string, err error)
	UpdateDoc(ctx context.Context, ts oauth2.TokenSource, fileID string, html []byte) error
	CreateFolder(ctx context.Context, ts oauth2.TokenSource, name string) (string, error)
	FolderExists(ctx context.Context, ts oauth2.TokenSource, folderID string) (bool, error)
}

// driveTokenProvider yields a user's Drive token source; *auth.Module satisfies it.
type driveTokenProvider interface {
	DriveTokenSource(ctx context.Context, userID string) (oauth2.TokenSource, error)
}

// exportDeps bundles everything the export handler orchestrates. It lives in the
// composition root because it ties together modules (auth, budget, sharing) and
// infra (Drive client, GCS, the mapping store) that may not import each other.
// The Drive/token/folder pieces are interfaces so the endpoint is integration-
// testable with a fake Drive.
type exportDeps struct {
	pool         *pgxpool.Pool
	authz        *sharing.MembershipAuthorizer
	tokens       driveTokenProvider
	folders      exportstore.FolderCache
	budget       *budget.Module
	drive        driveClient
	mappings     *exportstore.Store
	userMappings *exportstore.UserStore // one combined "all trips" doc per user
	imageFetcher export.ImageFetcher    // nil when GCS is unconfigured (text-only)
	jobs         *exportJobs            // set by registerExportRoutes
}

// registerExportRoutes mounts the export endpoint behind requireAuth, but only
// when the Drive integration is enabled; otherwise it is not exposed at all.
func registerExportRoutes(mux *http.ServeMux, requireAuth httpx.Middleware, enabled bool, d exportDeps) {
	if !enabled {
		return
	}
	d.jobs = newExportJobs()
	mux.Handle("POST "+ExportGoogleDocPath, requireAuth(http.HandlerFunc(d.handleExport)))
	mux.Handle("GET "+ExportGoogleDocPath, requireAuth(http.HandlerFunc(d.handleExportStatus)))
	mux.Handle("POST "+ExportAllGoogleDocPath, requireAuth(http.HandlerFunc(d.handleExportAll)))
	mux.Handle("GET "+ExportAllGoogleDocPath, requireAuth(http.HandlerFunc(d.handleExportAllStatus)))
}

// exportRequest is the JSON body of an export.
type exportRequest struct {
	IncludePhotos *bool  `json:"includePhotos"`
	IncludeBudget *bool  `json:"includeBudget"`
	FolderID      string `json:"folderId"`
}

// exportOptions is an exportRequest with its defaults applied.
type exportOptions struct {
	photos, budget bool
	folderID       string
}

// readExportOptions parses the optional request body; both toggles default on.
func readExportOptions(r *http.Request) exportOptions {
	var req exportRequest
	if r.Body != nil {
		_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req)
	}
	return exportOptions{
		photos:   req.IncludePhotos == nil || *req.IncludePhotos,
		budget:   req.IncludeBudget == nil || *req.IncludeBudget,
		folderID: req.FolderID,
	}
}

// key distinguishes runs with different options.
func (o exportOptions) key() string {
	return fmt.Sprintf("%t|%t|%s", o.photos, o.budget, o.folderID)
}

// photoFetchConcurrency is how many photos are read from storage at once.
const photoFetchConcurrency = 16

func (o exportOptions) embed() export.EmbedOptions {
	return export.EmbedOptions{Include: o.photos, Concurrency: photoFetchConcurrency}
}

// handleExport authorizes and starts a trip's export, then waits for it (see
// export_jobs.go for what happens when it takes long).
func (d exportDeps) handleExport(w http.ResponseWriter, r *http.Request) {
	extendWriteDeadline(w)
	userID, tripID, ok := d.authorizeTrip(w, r)
	if !ok {
		return
	}
	opts := readExportOptions(r)
	ts, ok := d.driveToken(w, r, userID)
	if !ok {
		return
	}
	d.startAndWait(w, r, d.mappings, tripID, userID, opts, func(ctx context.Context) (exportResult, error) {
		return d.exportTrip(ctx, ts, userID, tripID, opts)
	})
}

// handleExportStatus long-polls a trip export that handleExport answered 202 to.
func (d exportDeps) handleExportStatus(w http.ResponseWriter, r *http.Request) {
	extendWriteDeadline(w)
	userID, tripID, ok := d.authorizeTrip(w, r)
	if !ok {
		return
	}
	d.waitForStatus(w, r, d.mappings, tripID, userID)
}

// handleExportAll combines every trip the user can see into one Google Doc, in
// chronological order, with a cover + contents list and a per-trip <h1> outline.
// It reuses the single-trip build/render/embed pieces per trip and the same
// folder-resolution + reconcile delivery, but against a per-user mapping (one
// combined doc per user) rather than the per-trip mapping.
func (d exportDeps) handleExportAll(w http.ResponseWriter, r *http.Request) {
	extendWriteDeadline(w)
	userID, ok := exportUser(w, r)
	if !ok {
		return
	}
	opts := readExportOptions(r)
	ts, ok := d.driveToken(w, r, userID)
	if !ok {
		return
	}
	d.startAndWait(w, r, d.userMappings, "", userID, opts, func(ctx context.Context) (exportResult, error) {
		return d.exportAll(ctx, ts, userID, opts)
	})
}

// handleExportAllStatus long-polls an all-trips export.
func (d exportDeps) handleExportAllStatus(w http.ResponseWriter, r *http.Request) {
	extendWriteDeadline(w)
	userID, ok := exportUser(w, r)
	if !ok {
		return
	}
	d.waitForStatus(w, r, d.userMappings, "", userID)
}

// exportUser returns the signed-in user, or writes a 401.
func exportUser(w http.ResponseWriter, r *http.Request) (string, bool) {
	p, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "auth_required", "authentication required"))
		return "", false
	}
	return p.UserID, true
}

// authorizeTrip checks that the signed-in user may read the trip in the path, or
// writes the error response.
func (d exportDeps) authorizeTrip(w http.ResponseWriter, r *http.Request) (userID, tripID string, ok bool) {
	userID, ok = exportUser(w, r)
	if !ok {
		return "", "", false
	}
	tripID = r.PathValue("tripID")

	// Read access (owner/editor/viewer): export is read-only and lands in the
	// exporting user's OWN Drive, so any trip member may export.
	allowed, err := d.authz.Can(r.Context(), userID, string(trip.ActionRead), tripID)
	if err != nil {
		platformlog.FromContext(r.Context()).Error("export: authz check", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not authorize export"))
		return "", "", false
	}
	if !allowed {
		// 404 (not 403) to avoid revealing the existence of a trip the caller
		// can't see — the project's authz convention.
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "not_found", "trip not found"))
		return "", "", false
	}
	return userID, tripID, true
}

// driveToken returns the user's Drive token source, or writes the error response;
// an absent connection means "not connected".
func (d exportDeps) driveToken(w http.ResponseWriter, r *http.Request, userID string) (oauth2.TokenSource, bool) {
	// Detached from the request: the job keeps using the token source after it.
	ts, err := d.tokens.DriveTokenSource(context.WithoutCancel(r.Context()), userID)
	if errors.Is(err, auth.ErrNoDriveConnection) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusConflict, "drive_not_connected", "connect Google Drive to export"))
		return nil, false
	}
	if err != nil {
		platformlog.FromContext(r.Context()).Error("export: drive token source", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not read Drive connection"))
		return nil, false
	}
	return ts, true
}

// exportJobKey identifies a document: a user's trip, or (tripID "") all trips.
func exportJobKey(userID, tripID string) string { return userID + "/" + tripID }

// startAndWait starts the export job and writes its outcome, or 202.
func (d exportDeps) startAndWait(w http.ResponseWriter, r *http.Request, store mappingGetter, tripID, userID string, opts exportOptions, run func(context.Context) (exportResult, error)) {
	since, _, err := exportedSince(r.Context(), store, tripID, userID)
	if err != nil {
		platformlog.FromContext(r.Context()).Error("export: read mapping", "err", err.Error())
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not start the export"))
		return
	}
	job := d.jobs.start(r.Context(), exportJobKey(userID, tripID), opts.key(), since, run)
	writeWhenDone(w, r, job, exportWait)
}

// waitForStatus long-polls the job the client's since token names.
func (d exportDeps) waitForStatus(w http.ResponseWriter, r *http.Request, store mappingGetter, tripID, userID string) {
	since := r.URL.Query().Get("since")
	if job := d.jobs.find(exportJobKey(userID, tripID), since); job != nil {
		writeWhenDone(w, r, job, exportWait)
		return
	}
	writeFromMapping(w, r, store, tripID, userID, since, exportWait, exportMappingPoll)
}

// exportTrip builds, embeds photos, renders, and delivers one trip. Errors are
// already logged and safe to send to the client.
func (d exportDeps) exportTrip(ctx context.Context, ts oauth2.TokenSource, userID, tripID string, opts exportOptions) (exportResult, error) {
	log := platformlog.FromContext(ctx)
	reader := exportReader{pool: d.pool, userID: userID, budget: d.budget, includeBudget: opts.budget}
	model, err := export.BuildExportModel(ctx, reader, tripID)
	if err != nil {
		log.Error("export: build model", "err", err.Error())
		return exportResult{}, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not assemble the trip")
	}
	export.EmbedPhotos(ctx, &model, d.imageFetcher, opts.embed())
	html, err := export.Render(model)
	if err != nil {
		log.Error("export: render", "err", err.Error())
		return exportResult{}, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not render the document")
	}
	return d.deliver(ctx, ts, userID, opts.folderID, func(folderID string) (exportstore.Mapping, error) {
		return exportstore.Reconcile(ctx, d.mappings, driveWriter{d.drive}, ts, exportstore.ReconcileParams{
			TripID:   tripID,
			UserID:   userID,
			Name:     model.TripName,
			FolderID: folderID,
			HTML:     html,
		})
	})
}

// exportAll does the same for every trip the user can see, in one document.
func (d exportDeps) exportAll(ctx context.Context, ts oauth2.TokenSource, userID string, opts exportOptions) (exportResult, error) {
	log := platformlog.FromContext(ctx)
	// Only the trips the user is a member of — the export can never reveal a trip
	// they can't see. No per-trip authz check needed: the query already scopes it.
	tripIDs, err := d.userTripIDs(ctx, userID)
	if err != nil {
		log.Error("export all: list trips", "err", err.Error())
		return exportResult{}, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not list your trips")
	}
	if len(tripIDs) == 0 {
		return exportResult{}, httpx.NewAPIError(http.StatusUnprocessableEntity, "no_trips", "you have no trips to export")
	}

	// Build → embed photos per trip, in list (chronological) order.
	reader := exportReader{pool: d.pool, userID: userID, budget: d.budget, includeBudget: opts.budget}
	trips := make([]export.Model, 0, len(tripIDs))
	for _, id := range tripIDs {
		model, err := export.BuildExportModel(ctx, reader, id)
		if err != nil {
			log.Error("export all: build model", "trip", id, "err", err.Error())
			return exportResult{}, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not assemble your trips")
		}
		export.EmbedPhotos(ctx, &model, d.imageFetcher, opts.embed())
		trips = append(trips, model)
	}

	html, err := export.RenderCombined(export.CombinedModel{
		Title:       "My travelogues",
		GeneratedAt: time.Now().UTC(),
		Trips:       trips,
	})
	if err != nil {
		log.Error("export all: render", "err", err.Error())
		return exportResult{}, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not render the document")
	}
	// Deliver against the per-user mapping (one combined doc per user).
	return d.deliver(ctx, ts, userID, opts.folderID, func(folderID string) (exportstore.Mapping, error) {
		return exportstore.Reconcile(ctx, d.userMappings, driveWriter{d.drive}, ts, exportstore.ReconcileParams{
			UserID:   userID,
			Name:     "My travelogues",
			FolderID: folderID,
			HTML:     html,
		})
	})
}

// deliver resolves the target folder (default app folder or a Picker-supplied
// one) and creates or updates the Doc in it.
func (d exportDeps) deliver(ctx context.Context, ts oauth2.TokenSource, userID, suppliedFolderID string, reconcile func(folderID string) (exportstore.Mapping, error)) (exportResult, error) {
	folderID, folderURL, err := exportstore.ResolveFolder(ctx, d.drive, d.folders, ts, userID, suppliedFolderID)
	if err != nil {
		return exportResult{}, driveError(ctx, "resolve folder", err)
	}
	mapping, err := reconcile(folderID)
	if err != nil {
		return exportResult{}, driveError(ctx, "deliver", err)
	}
	return exportResult{
		DocURL:     mapping.DocURL,
		FolderURL:  folderURL,
		ExportedAt: time.Now().UTC().Format(time.RFC3339),
	}, nil
}

// userTripIDs returns the ids of every non-archived trip the user is a member of
// (owner/editor/viewer), oldest first — the same visibility rule the trips list
// uses, so the export never reveals a trip the user can't see.
func (d exportDeps) userTripIDs(ctx context.Context, userID string) ([]string, error) {
	const q = `
		SELECT t.id::text
		  FROM trip.trips t
		  JOIN sharing.trip_memberships m ON m.trip_id = t.id
		 WHERE m.user_id = $1::uuid
		   AND t.status != 'archived'
		 ORDER BY t.start_date ASC`
	rows, err := d.pool.Query(ctx, q, userID)
	if err != nil {
		return nil, fmt.Errorf("export: list user trips: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("export: scan trip id: %w", err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// driveError maps Drive/auth failures to responses: a revoked or rejected grant
// becomes a 409 the UI turns into "reconnect"; anything else is a 502.
func driveError(ctx context.Context, stage string, err error) error {
	if errors.Is(err, auth.ErrDriveDisconnected) || errors.Is(err, gdrive.ErrUnauthorized) {
		return httpx.NewAPIError(http.StatusConflict, "drive_reconnect_required", "reconnect Google Drive to export")
	}
	platformlog.FromContext(ctx).Error("export: "+stage, "err", err.Error())
	return httpx.NewAPIError(http.StatusBadGateway, "drive_delivery_failed", "could not reach Google Drive")
}

// --- Drive adapters ---------------------------------------------------------

// driveWriter adapts *gdrive.Client to exportstore.DocWriter, translating the
// Drive not-found error into the store's sentinel (the store must not import
// gdrive).
type driveWriter struct{ c driveClient }

func (d driveWriter) CreateDoc(ctx context.Context, ts oauth2.TokenSource, name, folderID string, html []byte) (string, string, error) {
	return d.c.CreateDoc(ctx, ts, name, folderID, html)
}
func (d driveWriter) UpdateDoc(ctx context.Context, ts oauth2.TokenSource, fileID string, html []byte) error {
	err := d.c.UpdateDoc(ctx, ts, fileID, html)
	if errors.Is(err, gdrive.ErrDocMissing) {
		return exportstore.ErrDocMissing
	}
	return err
}

// folderCache adapts the auth module's Drive-connection folder cache to
// exportstore.FolderCache.
type folderCache struct{ m *auth.Module }

func (f folderCache) FolderID(ctx context.Context, userID string) (string, error) {
	return f.m.DriveFolderID(ctx, userID)
}
func (f folderCache) SetFolderID(ctx context.Context, userID, folderID string) error {
	return f.m.SetDriveFolderID(ctx, userID, folderID)
}

// --- GCS image fetcher ------------------------------------------------------

// maxPhotoFetchBytes bounds a single photo read from GCS. It matches the upload
// limit, so every stored photo fits.
const maxPhotoFetchBytes = 10 << 20

// gcsImageFetcher reads a photo's bytes from a gs:// object for inline embedding.
type gcsImageFetcher struct {
	client *storage.Client
	bucket string
}

func (f gcsImageFetcher) FetchImage(ctx context.Context, ref string) (string, []byte, error) {
	prefix := "gs://" + f.bucket + "/"
	if !strings.HasPrefix(ref, prefix) {
		return "", nil, fmt.Errorf("export: photo ref %q not in bucket %q", ref, f.bucket)
	}
	key := strings.TrimPrefix(ref, prefix)
	rc, err := f.client.Bucket(f.bucket).Object(key).NewReader(ctx)
	if err != nil {
		return "", nil, err
	}
	defer func() { _ = rc.Close() }()
	data, err := io.ReadAll(io.LimitReader(rc, maxPhotoFetchBytes+1))
	if err != nil {
		return "", nil, err
	}
	if len(data) > maxPhotoFetchBytes {
		// A truncated image is a broken one; leave it out instead.
		return "", nil, fmt.Errorf("export: photo %q is over %d bytes", key, maxPhotoFetchBytes)
	}
	return rc.Attrs.ContentType, data, nil
}

// --- export.Reader SQL adapter ----------------------------------------------

// exportReader implements export.Reader over the database. Authorization is the
// handler's responsibility (checked before this runs).
type exportReader struct {
	pool          *pgxpool.Pool
	userID        string // who is exporting: their private journal is included, others' are not
	budget        *budget.Module
	includeBudget bool
}

func (e exportReader) Header(ctx context.Context, tripID string) (export.Header, error) {
	const q = `SELECT name, destinations, start_date, end_date, base_currency FROM trip.trips WHERE id = $1::uuid`
	var h export.Header
	if err := e.pool.QueryRow(ctx, q, tripID).Scan(&h.Name, &h.Destinations, &h.StartDate, &h.EndDate, &h.Currency); err != nil {
		return export.Header{}, fmt.Errorf("export: header: %w", err)
	}
	return h, nil
}

func (e exportReader) Days(ctx context.Context, tripID string) ([]export.Day, error) {
	const q = `SELECT id::text, date, index, notes FROM trip.days WHERE trip_id = $1::uuid ORDER BY date`
	rows, err := e.pool.Query(ctx, q, tripID)
	if err != nil {
		return nil, fmt.Errorf("export: days: %w", err)
	}
	defer rows.Close()
	var out []export.Day
	for rows.Next() {
		var d export.Day
		if err := rows.Scan(&d.ID, &d.Date, &d.Index, &d.Notes); err != nil {
			return nil, fmt.Errorf("export: scan day: %w", err)
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (e exportReader) PlanItems(ctx context.Context, tripID string) ([]export.DayItem, error) {
	const q = `
		SELECT day_id::text, title, kind,
		       COALESCE(start_time::text, ''), COALESCE(location, ''),
		       CASE booking_status WHEN 'to_book' THEN 'to book' WHEN 'booked' THEN 'booked'
		            WHEN 'paid' THEN 'paid' ELSE '' END, cost,
		       COALESCE(origin, ''), COALESCE(destination, ''), COALESCE(arrive_time::text, ''),
		       COALESCE(note, ''), unplanned, sort_order, actual_order, status
		FROM trip.plan_items
		WHERE trip_id = $1::uuid AND day_id IS NOT NULL`
	rows, err := e.pool.Query(ctx, q, tripID)
	if err != nil {
		return nil, fmt.Errorf("export: plan items: %w", err)
	}
	defer rows.Close()
	var out []export.DayItem
	for rows.Next() {
		var di export.DayItem
		var it export.Item
		var cost *float64
		if err := rows.Scan(&di.DayID, &it.Title, &it.Kind, &it.StartTime, &it.Location,
			&it.BookingStatus, &cost, &it.Origin, &it.Destination, &it.ArriveTime,
			&it.Note, &di.Unplanned, &di.SortOrder, &di.ActualOrder, &it.Status); err != nil {
			return nil, fmt.Errorf("export: scan plan item: %w", err)
		}
		it.Cost = cost
		di.Item = it
		out = append(out, di)
	}
	return out, rows.Err()
}

func (e exportReader) Stays(ctx context.Context, tripID string) ([]export.DayStay, error) {
	// Map each day's date → id so a stay's nights can be assigned to days.
	dayByDate, err := e.dayIDsByDate(ctx, tripID)
	if err != nil {
		return nil, err
	}
	const q = `SELECT name, COALESCE(location, ''), check_in, check_out, cost, paid, COALESCE(link, '')
	           FROM trip.stays WHERE trip_id = $1::uuid`
	rows, err := e.pool.Query(ctx, q, tripID)
	if err != nil {
		return nil, fmt.Errorf("export: stays: %w", err)
	}
	defer rows.Close()
	var out []export.DayStay
	for rows.Next() {
		var s export.Stay
		if err := rows.Scan(&s.Name, &s.Location, &s.CheckIn, &s.CheckOut, &s.Cost, &s.Paid, &s.Link); err != nil {
			return nil, fmt.Errorf("export: scan stay: %w", err)
		}
		for _, dayID := range coveredDayIDs(s, dayByDate) {
			out = append(out, export.DayStay{DayID: dayID, Stay: s})
		}
	}
	return out, rows.Err()
}

func (e exportReader) Journals(ctx context.Context, tripID string) ([]export.DayJournal, error) {
	const q = `
		SELECT je.id::text, je.day_id::text, je.body
		FROM journal.journal_entries je
		JOIN trip.days d ON d.id = je.day_id
		WHERE d.trip_id = $1::uuid
		  AND (je.owner_id IS NULL OR je.owner_id = $2::uuid OR NOT EXISTS (
		        SELECT 1 FROM journal.private_journals pj
		        WHERE pj.trip_id = d.trip_id AND pj.user_id = je.owner_id))
		ORDER BY je.day_id, je.owner_id IS NOT NULL, je.created_at`
	rows, err := e.pool.Query(ctx, q, tripID, e.userID)
	if err != nil {
		return nil, fmt.Errorf("export: journals: %w", err)
	}
	defer rows.Close()

	type entry struct {
		id, dayID string
		j         export.Journal
	}
	var entries []entry
	for rows.Next() {
		var en entry
		var body []byte
		if err := rows.Scan(&en.id, &en.dayID, &body); err != nil {
			return nil, fmt.Errorf("export: scan journal: %w", err)
		}
		en.j.Text = journalText(body)
		entries = append(entries, en)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Load every entry's photos in one query (avoids an N+1 over the diary days).
	photosByEntry, err := e.photosByEntry(ctx, tripID)
	if err != nil {
		return nil, err
	}

	// A day can have a shared entry and one per person (a journal each): the
	// export shows one diary per day, so they are joined, shared one first.
	out := make([]export.DayJournal, 0, len(entries))
	at := map[string]int{}
	for _, en := range entries {
		en.j.Photos = photosByEntry[en.id]
		i, seen := at[en.dayID]
		if !seen {
			at[en.dayID] = len(out)
			out = append(out, export.DayJournal{DayID: en.dayID, Journal: en.j})
			continue
		}
		j := &out[i].Journal
		switch {
		case strings.TrimSpace(j.Text) == "":
			j.Text = en.j.Text
		case strings.TrimSpace(en.j.Text) != "":
			j.Text += "\n\n" + en.j.Text
		}
		j.Photos = append(j.Photos, en.j.Photos...)
	}
	return out, nil
}

func (e exportReader) Budget(ctx context.Context, tripID string, dayCount int) (export.Budget, error) {
	if !e.includeBudget {
		return export.Budget{}, nil
	}
	rollup, err := e.budget.TripRollup(ctx, tripID)
	if err != nil {
		return export.Budget{}, err
	}
	return mapBudget(rollup, dayCount), nil
}

// dayIDsByDate returns a map of YYYY-MM-DD → day id for the trip.
func (e exportReader) dayIDsByDate(ctx context.Context, tripID string) (map[string]string, error) {
	rows, err := e.pool.Query(ctx, `SELECT id::text, date FROM trip.days WHERE trip_id = $1::uuid`, tripID)
	if err != nil {
		return nil, fmt.Errorf("export: day dates: %w", err)
	}
	defer rows.Close()
	m := map[string]string{}
	for rows.Next() {
		var id string
		var date time.Time
		if err := rows.Scan(&id, &date); err != nil {
			return nil, fmt.Errorf("export: scan day date: %w", err)
		}
		m[date.Format("2006-01-02")] = id
	}
	return m, rows.Err()
}

// photosByEntry loads all of a trip's journal photos (the full images, each
// carrying a thumbnail reference; standalone thumbnail rows are skipped) in one
// query, grouped by journal entry id.
func (e exportReader) photosByEntry(ctx context.Context, tripID string) (map[string][]export.Photo, error) {
	const q = `
		SELECT p.journal_entry_id::text, p.storage_url, COALESCE(p.thumbnail_url, ''), COALESCE(p.caption, '')
		FROM journal.photos p
		JOIN journal.journal_entries je ON je.id = p.journal_entry_id
		JOIN trip.days d ON d.id = je.day_id
		WHERE d.trip_id = $1::uuid AND p.is_thumbnail = false
		ORDER BY p.created_at ASC`
	rows, err := e.pool.Query(ctx, q, tripID)
	if err != nil {
		return nil, fmt.Errorf("export: photos: %w", err)
	}
	defer rows.Close()
	byEntry := map[string][]export.Photo{}
	for rows.Next() {
		var entryID string
		var ph export.Photo
		if err := rows.Scan(&entryID, &ph.StorageURL, &ph.ThumbnailURL, &ph.Caption); err != nil {
			return nil, fmt.Errorf("export: scan photo: %w", err)
		}
		byEntry[entryID] = append(byEntry[entryID], ph)
	}
	return byEntry, rows.Err()
}

// coveredDayIDs returns the ids of the days a stay covers: each night from
// check-in up to (not including) check-out; when only a check-in is set, just
// that day. A stay with no dates covers nothing.
func coveredDayIDs(s export.Stay, dayByDate map[string]string) []string {
	if s.CheckIn == nil {
		return nil
	}
	end := s.CheckIn.AddDate(0, 0, 1)
	if s.CheckOut != nil && s.CheckOut.After(*s.CheckIn) {
		end = *s.CheckOut
	}
	var ids []string
	for day := *s.CheckIn; day.Before(end); day = day.AddDate(0, 0, 1) {
		if id, ok := dayByDate[day.Format("2006-01-02")]; ok {
			ids = append(ids, id)
		}
	}
	return ids
}

// journalText extracts the plain text from the journal body JSONB envelope
// ({"text":"..."}), tolerating an empty/legacy shape.
func journalText(body []byte) string {
	if len(body) == 0 {
		return ""
	}
	var env struct {
		Text string `json:"text"`
	}
	_ = json.Unmarshal(body, &env)
	return env.Text
}

// mapBudget composes a RollupResult into the export budget summary. Planned per
// category is the effective trip budget the app shows: the whole-trip lump, plus
// the per-day allowance times the day count, plus any single-day extras. Spent
// and Estimated come straight from the rollup.
func mapBudget(r budget.RollupResult, dayCount int) export.Budget {
	planned := map[string]float64{}
	for cat, v := range r.PlannedByCategory {
		planned[cat] += v
	}
	for cat, v := range r.DailyByCategory {
		planned[cat] += v * float64(dayCount)
	}
	for _, byCat := range r.PlannedByDayCategory {
		for cat, v := range byCat {
			planned[cat] += v
		}
	}

	names := map[string]bool{}
	for cat := range planned {
		names[cat] = true
	}
	for cat := range r.ByCategory {
		names[cat] = true
	}
	for cat := range r.EstimatedByCategory {
		names[cat] = true
	}
	cats := make([]string, 0, len(names))
	for cat := range names {
		cats = append(cats, cat)
	}
	sort.Strings(cats)

	out := export.Budget{Currency: "EUR"}
	var plannedTotal float64
	for _, cat := range cats {
		out.Categories = append(out.Categories, export.BudgetCategory{
			Name:      categoryLabel(cat),
			Planned:   planned[cat],
			Spent:     r.ByCategory[cat],
			Estimated: r.EstimatedByCategory[cat],
		})
		plannedTotal += planned[cat]
	}
	out.PlannedTotal = plannedTotal
	out.SpentTotal = r.TripTotal
	out.EstimatedTotal = r.EstimatedTripTotal
	return out
}

// categoryLabel title-cases a budget category key for display.
func categoryLabel(cat string) string {
	if cat == "" {
		return "Other"
	}
	return strings.ToUpper(cat[:1]) + cat[1:]
}
