// Command api is the entrypoint for the Khiimori backend.
//
// It boots a single HTTP server for the whole modular monolith: it loads typed
// configuration, builds the structured logger, opens the database pool, binds
// the configured port, and serves until interrupted, draining in-flight requests
// on SIGINT/SIGTERM (important for Cloud Run). The root router is assembled here
// so the domain modules mount through their interfaces and the health probes
// (/healthz, /readyz) share the middleware chain. net/http for serving; pgx for
// the database.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"cloud.google.com/go/storage"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gmestre98/khiimori/backend/internal/auth"
	"github.com/gmestre98/khiimori/backend/internal/budget"
	"github.com/gmestre98/khiimori/backend/internal/export"
	"github.com/gmestre98/khiimori/backend/internal/exportstore"
	"github.com/gmestre98/khiimori/backend/internal/gdrive"
	"github.com/gmestre98/khiimori/backend/internal/geo"
	"github.com/gmestre98/khiimori/backend/internal/journal"
	"github.com/gmestre98/khiimori/backend/internal/packing"
	"github.com/gmestre98/khiimori/backend/internal/platform/config"
	"github.com/gmestre98/khiimori/backend/internal/platform/db"
	"github.com/gmestre98/khiimori/backend/internal/platform/health"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
	"github.com/gmestre98/khiimori/backend/internal/sharing"
	"github.com/gmestre98/khiimori/backend/internal/translate"
	"github.com/gmestre98/khiimori/backend/internal/trip"
)

// shutdownTimeout bounds how long a graceful shutdown waits for in-flight
// requests to drain before the process exits.
const shutdownTimeout = 15 * time.Second

// startupDBTimeout bounds the eager connectivity check at boot. It is generous
// enough to absorb a Neon cold-start wake-up but still fails fast if the
// database is genuinely unreachable.
const startupDBTimeout = 10 * time.Second

func main() {
	if err := run(); err != nil {
		os.Exit(1)
	}
}

// run wires config + logger and serves HTTP with graceful shutdown. It returns a
// non-nil error (already logged) when startup or shutdown fails, so main can map
// that to a non-zero exit code.
func run() error {
	cfg, err := config.Load()
	if err != nil {
		// No configured logger yet — report the failure as JSON on stderr.
		platformlog.New(config.Config{LogLevel: config.LevelError}, os.Stderr).
			Error("loading config", "err", err.Error())
		return err
	}

	logger := platformlog.NewStdout(cfg)

	// The service can't do anything useful without its database, so connect
	// eagerly and fail fast: a missing DSN (db.Open) or an unreachable database
	// (the startup Ping) is a hard startup error, surfaced now rather than at
	// request time. The pool is closed on shutdown.
	database, err := db.Open(context.Background(), cfg)
	if err != nil {
		logger.Error("opening database", "err", err.Error())
		return err
	}
	defer database.Close()

	pingCtx, cancelPing := context.WithTimeout(context.Background(), startupDBTimeout)
	pingErr := database.Ping(pingCtx)
	cancelPing()
	if pingErr != nil {
		logger.Error("database unreachable at startup", "err", pingErr.Error())
		return pingErr
	}
	logger.Info("database connected", "pooled", cfg.DBPooled)

	// Cloud Storage client for journal photo uploads (M06.2). Uses ADC
	// (Application Default Credentials) — on Cloud Run the runtime service
	// account is used automatically. When MEDIA_BUCKET_NAME is unset (e.g.
	// local dev without GCS configured) we skip creating the client and pass a
	// no-op MediaStore so the service boots without requiring GCS credentials;
	// photo endpoints will return 503 at call time rather than failing startup.
	var mediaStore journal.MediaStore = journal.NoopMediaStore{}
	// imageFetcher reads photo bytes from GCS for inline export embedding (M13.3);
	// nil when GCS is unconfigured, so exports run text-only.
	var imageFetcher export.ImageFetcher
	if cfg.MediaBucketName != "" {
		gcsClient, gcsErr := storage.NewClient(context.Background())
		if gcsErr != nil {
			logger.Error("creating GCS client", "err", gcsErr.Error())
			return gcsErr
		}
		defer func() { _ = gcsClient.Close() }()
		mediaStore = journal.NewGCSMediaStore(gcsClient, cfg.MediaBucketName)
		imageFetcher = gcsImageFetcher{client: gcsClient, bucket: cfg.MediaBucketName}
	} else {
		logger.Info("MEDIA_BUCKET_NAME unset: photo upload disabled (no GCS client)")
	}

	addr := net.JoinHostPort("", strconv.Itoa(cfg.Port))
	// Apply the shared middleware chain once at the root so every module
	// inherits request ids, access logging, panic recovery, and CORS. RequestID
	// is outermost so the id is available to logging and recovery; CORS sits
	// above the rest so cross-origin headers land on every response (including a
	// 500) and a preflight short-circuits before the handlers; Recovery is
	// innermost so a handler panic becomes a 500 the access log can observe.
	handler := httpx.Chain(newRouter(database, database.Pool(), cfg, mediaStore, imageFetcher),
		httpx.RequestIDMiddleware(),
		httpx.CORS(cfg.CORSAllowedOrigins),
		httpx.Logging(logger, cfg.GCPProject),
		httpx.Recovery(),
	)

	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	logger.Info("starting", "env", string(cfg.Env), "addr", addr)

	// Bind before serving so a failed bind is reported synchronously as a
	// non-zero exit rather than racing the shutdown select below.
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		logger.Error("listen failed", "addr", addr, "err", err.Error())
		return err
	}
	logger.Info("listening", "addr", ln.Addr().String())

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	serveErr := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
			return
		}
		serveErr <- nil
	}()

	select {
	case err := <-serveErr:
		// The server stopped on its own (e.g. the listener failed); a clean
		// close from Shutdown reports nil here.
		if err != nil {
			logger.Error("serve failed", "err", err.Error())
			return err
		}
		return nil
	case <-ctx.Done():
		logger.Info("shutting down", "timeout", shutdownTimeout.String())
		// Restore default signal handling so a second signal force-quits a
		// shutdown that is taking too long.
		stop()

		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			logger.Error("graceful shutdown failed", "err", err.Error())
			return err
		}
		logger.Info("stopped")
		return nil
	}
}

// newRouter builds the service's root HTTP router: the health probes plus every
// domain module mounted through the shared httpx.RouteRegistrar contract.
// Adding or removing a module is a single edit to this list — the composition
// root — and no module reaches into another's internals.
//
// dbPinger is the database handle whose connectivity backs the readiness probe;
// it is the narrow db.Pinger seam so the router doesn't depend on the concrete
// pool. pool is the same database's connection pool, handed to the modules that
// run queries (auth provisioning); it is kept separate from dbPinger so the
// readiness seam stays narrow.
// buildTranslator returns the Cloud Translation client when running on Cloud
// Run (K_SERVICE is set there), where the runtime service account has
// roles/cloudtranslate.user. Elsewhere (local dev, tests) there is no
// translator and POST /translate answers 503.
func buildTranslator() translate.Translator {
	if os.Getenv("K_SERVICE") == "" {
		return nil
	}
	return translate.NewGoogleTranslator(&http.Client{Timeout: 20 * time.Second})
}

func newRouter(dbPinger db.Pinger, pool *pgxpool.Pool, cfg config.Config, mediaStore journal.MediaStore, imageFetcher export.ImageFetcher) http.Handler {
	mux := http.NewServeMux()

	// Health probes are mounted on the root router so they inherit the shared
	// middleware chain. Liveness is dependency-free; readiness aggregates the
	// checks registered below.
	mux.HandleFunc(health.LivenessPath, health.Healthz)

	readiness := health.NewReadiness()
	// Readiness reflects real database connectivity: the check pings through the
	// (pooled) connection real traffic uses, under the registry's bounded
	// timeout. /readyz returns 503 naming "db" when it fails.
	readiness.Register("db", dbPinger.Ping)
	mux.HandleFunc(health.ReadinessPath, readiness.Handler)

	// The auth module owns the session-validation material, so its RequireAuth is
	// the single authentication hook; other modules receive it here (as an
	// httpx.Middleware) rather than importing auth, preserving the module
	// boundary. The sharing membership writer is handed to trip the same way, so
	// trip writes the Owner membership transactionally without importing sharing.
	authModule := auth.New(cfg, pool)
	tripAuthz := sharing.NewMembershipAuthorizer(pool)
	// Held in a variable (not just the modules slice) so the export endpoint can
	// reuse its trip budget rollup (M13.3 S4).
	budgetModule := budget.New(pool, authModule.RequireAuth, membershipBudgetAuthzAdapter{tripAuthz}, tripCostReaderAdapter{pool: pool})
	// Held in a variable so we can kick off the one-time preview backfill below.
	journalModule := journal.New(pool, authModule.RequireAuth, membershipJournalAuthzAdapter{tripAuthz}, mediaStore)
	modules := []httpx.RouteRegistrar{
		authModule,
		trip.New(pool, authModule.RequireAuth, sharing.NewMemberships(pool), membershipAuthzAdapter{tripAuthz}, mediaStore),
		budgetModule,
		journalModule,
		packing.New(pool, authModule.RequireAuth, membershipPackingAuthzAdapter{tripAuthz}),
		sharing.New(pool, sharing.Options{
			Authz:          tripAuthz,
			EmailSender:    sharing.NewResendSender(cfg.ResendAPIKey, "Khiimori <noreply@mail.khiimori.app>"),
			RequireAuth:    authModule.RequireAuth,
			RequireAdmin:   authModule.RequireAdmin,
			WebAppURL:      cfg.WebAppURL,
			TripNames:      &pgxTripNameReader{pool: pool},
			InviterNames:   &pgxUserNameReader{pool: pool},
			UserEmails:     &pgxUserEmailReader{pool: pool},
			MemberProfiles: &pgxUserProfileReader{pool: pool},
			// Expose invitation accept tokens on the owner-only list ONLY on an
			// E2E-targeted environment — gated on the same secret as test-login so
			// the role E2E (M10.2) can drive the real invite→accept flow without an
			// email inbox. Empty (production) leaves tokens email-only.
			ExposeInviteTokens: cfg.E2ELoginSecret != "",
		}),
		func() httpx.RouteRegistrar {
			var cache translate.Cache
			if pool != nil {
				cache = translate.NewPgxCache(pool)
			}
			return translate.New(buildTranslator(), cache, authModule.RequireAuth)
		}(),
		func() httpx.RouteRegistrar {
			geoProvider := buildGeoProvider(cfg.MapsAPIKey)
			return geo.New(geoProvider, geo.BuildGeocoder(pool, geoProvider), authModule.RequireAuth)
		}(),
	}
	for _, m := range modules {
		m.RegisterRoutes(mux)
	}

	// One-time preview backfill for photos uploaded before the inline blur-up
	// preview existed. Runs in the background off real GCS thumbnails, so it is
	// gated on a configured media bucket and a live pool (skips unit tests, which
	// pass a nil pool / no bucket). Idempotent — only touches rows with preview NULL.
	if pool != nil && cfg.MediaBucketName != "" {
		go journalModule.BackfillPreviews(context.Background())
	}

	// Trip export to Google Docs (M13.3 S4). Lives in the composition root because
	// it ties together auth (Drive token + folder cache), sharing (authz), budget
	// (rollup), the trip/journal data (SQL reader), GCS (photo bytes), the Drive
	// client, and the export mapping store — modules that must not import each
	// other. Registered only when the Drive integration is configured.
	registerExportRoutes(mux, authModule.RequireAuth, authModule.DriveConfigured(), exportDeps{
		pool:         pool,
		authz:        tripAuthz,
		tokens:       authModule,
		folders:      folderCache{authModule},
		budget:       budgetModule,
		drive:        gdrive.NewClient(),
		mappings:     exportstore.New(pool),
		userMappings: exportstore.NewUserStore(pool),
		imageFetcher: imageFetcher,
	})

	// Guarded test-only endpoint for end-to-end alert verification (M01.7 S5).
	// Disabled by default; enabled only when DEBUG_ERROR_TRIGGER=true is set.
	// Returns 404 when disabled so the path is not publicly discoverable.
	// Remove the env var once the alert drill is complete.
	if cfg.DebugErrorTrigger {
		mux.HandleFunc("/debug/trigger-error", debugTriggerError)
	}

	// Expose every route under an `/api` prefix in addition to the root, so the
	// same handlers answer both `/me` and `/api/me`. This lets the web app reach
	// the API same-origin: Firebase Hosting rewrites `/api/**` to this service, so
	// from the browser's perspective the API lives on the web app's own origin and
	// the session cookie the OAuth callback sets is FIRST-party — not the
	// cross-site third-party cookie that Safari (and increasingly Chrome/Firefox)
	// drop by default, which silently signed users back out (the /me 401 → back to
	// sign-in loop). The root routes stay registered so the Cloud Run health probes
	// and the deployed E2E/smoke checks can keep hitting the service URL directly.
	// `/api/` is a more specific pattern than `/`, so ServeMux routes prefixed
	// requests here and everything else falls through to the bare mux.
	root := http.NewServeMux()
	root.Handle("/", mux)
	root.Handle("/api/", http.StripPrefix("/api", mux))

	return root
}

// membershipAuthzAdapter adapts *sharing.MembershipAuthorizer to trip.Authorizer.
// It translates trip.Action to the string action the MembershipAuthorizer expects.
type membershipAuthzAdapter struct {
	inner *sharing.MembershipAuthorizer
}

func (a membershipAuthzAdapter) Can(ctx context.Context, userID string, action trip.Action, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(action), tripID)
}

// membershipJournalAuthzAdapter adapts *sharing.MembershipAuthorizer to journal.Authorizer.
// CanRead allows Owner/Editor/Viewer; CanWrite allows Owner/Editor only.
type membershipJournalAuthzAdapter struct {
	inner *sharing.MembershipAuthorizer
}

func (a membershipJournalAuthzAdapter) CanRead(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionRead), tripID)
}

func (a membershipJournalAuthzAdapter) CanWrite(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionWrite), tripID)
}

// CanManage (journal.Manager): only the trip owner chooses Together or Each person.
func (a membershipJournalAuthzAdapter) CanManage(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionManage), tripID)
}

// membershipBudgetAuthzAdapter adapts *sharing.MembershipAuthorizer to budget.Authorizer.
// CanRead allows Owner/Editor/Viewer; CanWrite allows Owner/Editor only.
type membershipBudgetAuthzAdapter struct {
	inner *sharing.MembershipAuthorizer
}

func (a membershipBudgetAuthzAdapter) CanRead(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionRead), tripID)
}

func (a membershipBudgetAuthzAdapter) CanWrite(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionWrite), tripID)
}

// CanManage (budget.Manager): only the trip owner chooses Together or Each person.
func (a membershipBudgetAuthzAdapter) CanManage(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionManage), tripID)
}

// membershipPackingAuthzAdapter adapts *sharing.MembershipAuthorizer to packing.Authorizer.
// CanRead allows Owner/Editor/Viewer; CanWrite allows Owner/Editor only.
type membershipPackingAuthzAdapter struct {
	inner *sharing.MembershipAuthorizer
}

func (a membershipPackingAuthzAdapter) CanRead(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionRead), tripID)
}

func (a membershipPackingAuthzAdapter) CanWrite(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionWrite), tripID)
}

// CanManage (packing.Manager): only the trip owner chooses Together or Each person.
func (a membershipPackingAuthzAdapter) CanManage(ctx context.Context, userID, tripID string) (bool, error) {
	return a.inner.Can(ctx, userID, string(trip.ActionManage), tripID)
}

// tripCostReaderAdapter implements budget.TripCostReader by querying trip.stays
// and trip.plan_items directly. It lives in the composition root (not in the
// budget module) so the budget module never imports trip — the cross-module
// boundary rule is preserved.
//
// Category mapping:
//
//	stay         → Stays
//	plan item type "transport"   → Transport
//	plan item type "food"        → Food
//	plan item type "activity"    → Activities
//	plan item type "stay"/"hotel"→ Stays
//	plan item type "other"       → Other
//	no (or unknown) type         → from the item's kind (activity → Activities,
//	                               food → Food, transport → Transport, else Other)
type tripCostReaderAdapter struct {
	pool *pgxpool.Pool
}

func (a tripCostReaderAdapter) GetTripCosts(ctx context.Context, tripID string) ([]budget.ExternalCost, error) {
	var out []budget.ExternalCost

	// --- Stays → CategoryStays, trip-level (no day) ---
	// A stay's cost is only spent once its booking is paid (stays.paid mirrors
	// booking_status = 'paid'); otherwise it's an upcoming estimate.
	stayRows, err := a.pool.Query(ctx,
		`SELECT id::text, name, COALESCE(cost, 0), paid FROM trip.stays WHERE trip_id = $1::uuid AND cost IS NOT NULL AND cost > 0`,
		tripID)
	if err != nil {
		return nil, fmt.Errorf("tripCostReader: query stays: %w", err)
	}
	defer stayRows.Close()
	for stayRows.Next() {
		var id, name string
		var amount float64
		var paid bool
		if err := stayRows.Scan(&id, &name, &amount, &paid); err != nil {
			return nil, fmt.Errorf("tripCostReader: scan stay: %w", err)
		}
		out = append(out, budget.ExternalCost{
			Kind:     "stay",
			ID:       id,
			Label:    name,
			DayID:    "", // trip-level — stays span multiple days
			Category: budget.CategoryStays,
			Amount:   amount,
			Happened: paid,
		})
	}
	if err := stayRows.Err(); err != nil {
		return nil, fmt.Errorf("tripCostReader: stays rows: %w", err)
	}

	// --- Plan items → category mapped from type field ---
	// A plan item's cost is spent once it's paid or done (done without paid =
	// paid on the spot); otherwise it's an upcoming estimate. A skipped or
	// cancelled item drops out of the budget unless it was paid: money already
	// paid is spent either way.
	itemRows, err := a.pool.Query(ctx,
		`SELECT id::text, title, COALESCE(day_id::text, ''), COALESCE(type, ''), COALESCE(kind, ''), COALESCE(cost, 0), status, booking_status
		 FROM trip.plan_items
		 WHERE trip_id = $1::uuid AND cost IS NOT NULL AND cost > 0
		   AND (status NOT IN ('skipped', 'cancelled') OR booking_status = 'paid')`,
		tripID)
	if err != nil {
		return nil, fmt.Errorf("tripCostReader: query plan items: %w", err)
	}
	defer itemRows.Close()
	for itemRows.Next() {
		var id, title, dayID, itemType, kind, status, booking string
		var amount float64
		if err := itemRows.Scan(&id, &title, &dayID, &itemType, &kind, &amount, &status, &booking); err != nil {
			return nil, fmt.Errorf("tripCostReader: scan plan item: %w", err)
		}
		out = append(out, budget.ExternalCost{
			Kind:     "plan_item",
			ID:       id,
			Label:    title,
			DayID:    dayID,
			Category: planItemCategory(itemType, kind),
			Amount:   amount,
			Happened: status == "done" || booking == "paid",
		})
	}
	if err := itemRows.Err(); err != nil {
		return nil, fmt.Errorf("tripCostReader: plan item rows: %w", err)
	}

	return out, nil
}

// TripWriters (budget.WriterLister) lists who can edit the trip — the people a
// shared cost is split between.
func (a tripCostReaderAdapter) TripWriters(ctx context.Context, tripID string) ([]string, error) {
	rows, err := a.pool.Query(ctx,
		`SELECT user_id::text FROM sharing.trip_memberships
		 WHERE trip_id = $1::uuid AND role IN ('owner', 'editor')
		 ORDER BY created_at, user_id`, tripID)
	if err != nil {
		return nil, fmt.Errorf("tripCostReader: trip writers: %w", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("tripCostReader: scan writer: %w", err)
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// planItemCategory maps a plan item's type string to one of the five fixed
// budget categories. The UI now sends a canonical category name (e.g. "Transport"),
// but the match is case-insensitive and keeps the older free-text keyword aliases
// ("flight", "hotel", …) so historical items still categorise correctly. An
// item with no category (or an unknown one) counts under the category its kind
// suggests, so an activity added without picking a category is an Activity,
// not Other.
func planItemCategory(itemType, kind string) budget.Category {
	switch strings.ToLower(strings.TrimSpace(itemType)) {
	case "transport", "flight", "train", "bus", "car", "ferry":
		return budget.CategoryTransport
	case "food", "restaurant", "cafe", "meal", "drink":
		return budget.CategoryFood
	case "activities", "activity", "tour", "sightseeing", "museum", "entertainment":
		return budget.CategoryActivities
	case "stays", "stay", "hotel", "accommodation", "hostel", "airbnb":
		return budget.CategoryStays
	case "other":
		return budget.CategoryOther
	}
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "activity":
		return budget.CategoryActivities
	case "food":
		return budget.CategoryFood
	case "transport":
		return budget.CategoryTransport
	default:
		return budget.CategoryOther
	}
}

// debugTriggerError deliberately returns a 500 so the error-rate metric spikes
// and the S4 alert can be verified end-to-end. It is only registered when
// DEBUG_ERROR_TRIGGER=true and must not be left enabled in normal operation.
func debugTriggerError(w http.ResponseWriter, r *http.Request) {
	httpx.WriteError(w, r, httpx.NewAPIError(
		http.StatusInternalServerError,
		"debug_error_trigger",
		"deliberate error for alert verification (M01.7 S5)",
	))
}

// pgxTripNameReader resolves a trip's display name from trip.trips for use in
// invitation emails. It lives in the composition root so the sharing module
// never imports the trip module.
type pgxTripNameReader struct{ pool *pgxpool.Pool }

func (r *pgxTripNameReader) NameByID(ctx context.Context, tripID string) (string, error) {
	var name string
	err := r.pool.QueryRow(ctx, `SELECT name FROM trip.trips WHERE id = $1::uuid`, tripID).Scan(&name)
	if err != nil {
		return "", fmt.Errorf("trip name by id: %w", err)
	}
	return name, nil
}

// pgxUserNameReader resolves a user's display name from auth.users for use in
// invitation emails. It lives in the composition root so the sharing module
// never imports the auth module.
type pgxUserNameReader struct{ pool *pgxpool.Pool }

func (r *pgxUserNameReader) NameByID(ctx context.Context, userID string) (string, error) {
	var name string
	err := r.pool.QueryRow(ctx, `SELECT name FROM auth.users WHERE id = $1::uuid`, userID).Scan(&name)
	if err != nil {
		return "", fmt.Errorf("user name by id: %w", err)
	}
	return name, nil
}

// pgxUserEmailReader resolves a user's verified email from auth.users for the
// invitation accept flow. Lives in the composition root to keep sharing decoupled
// from the auth module.
type pgxUserEmailReader struct{ pool *pgxpool.Pool }

func (r *pgxUserEmailReader) EmailByID(ctx context.Context, userID string) (string, error) {
	var email string
	err := r.pool.QueryRow(ctx, `SELECT email FROM auth.users WHERE id = $1::uuid`, userID).Scan(&email)
	if err != nil {
		return "", fmt.Errorf("user email by id: %w", err)
	}
	return email, nil
}

// pgxUserProfileReader batch-resolves member display identities (email, name,
// avatar) from auth.users for the sharing members list. It lives in the
// composition root so the sharing module never imports the auth module. The
// avatar mirrors the profile module's precedence: a custom uploaded avatar
// (stored in prefs, surviving the Google identity refresh) wins over the
// Google-sourced avatar column.
type pgxUserProfileReader struct{ pool *pgxpool.Pool }

func (r *pgxUserProfileReader) ProfilesByIDs(ctx context.Context, userIDs []string) (map[string]sharing.MemberProfile, error) {
	out := make(map[string]sharing.MemberProfile, len(userIDs))
	if len(userIDs) == 0 {
		return out, nil
	}
	rows, err := r.pool.Query(ctx,
		`SELECT id::text, email, name, avatar, prefs FROM auth.users WHERE id = ANY($1::uuid[])`,
		userIDs)
	if err != nil {
		return nil, fmt.Errorf("user profiles by ids: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, email, name, avatar string
		var prefs []byte
		if err := rows.Scan(&id, &email, &name, &avatar, &prefs); err != nil {
			return nil, fmt.Errorf("scan user profile: %w", err)
		}
		if custom := customAvatarFromPrefs(prefs); custom != "" {
			avatar = custom
		}
		out[id] = sharing.MemberProfile{Email: email, Name: name, Avatar: avatar}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("user profiles rows: %w", err)
	}
	return out, nil
}

// customAvatarFromPrefs reads a user-uploaded avatar out of the prefs JSONB
// (empty when unset). Mirrors the auth profile module's avatarFromPrefs.
func customAvatarFromPrefs(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	var p struct {
		Avatar string `json:"avatar"`
	}
	_ = json.Unmarshal(raw, &p)
	return p.Avatar
}

// buildGeoProvider constructs the server-side MapProvider from the Maps API key.
// Returns nil when the key is empty — the geo module handles the nil case by
// returning 503 on proxy requests, so the service boots without a key (optional
// at startup per config.MapsAPIKey).
func buildGeoProvider(mapsAPIKey string) geo.MapProvider {
	if mapsAPIKey == "" {
		return nil
	}
	p, err := geo.NewGoogleProvider(mapsAPIKey)
	if err != nil {
		// Key was non-empty but invalid (should not happen in practice since
		// NewGoogleProvider only rejects empty keys). Return nil to keep the
		// service alive; the geo endpoints will 503 until the key is fixed.
		return nil
	}
	return p
}
