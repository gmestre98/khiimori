package budget

import (
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
)

// Module is the budget module's public surface. It satisfies httpx.RouteRegistrar
// so cmd/api can mount the module's routes without reaching into its internals.
type Module struct {
	store       budgetStore
	authz       Authorizer
	requireAuth httpx.Middleware
	costReader  TripCostReader
	// money: who paid what, paying back, and Together / Each person.
	money moneyStore
}

// New constructs the budget module wired to the database pool, auth middleware,
// authorizer, and trip cost reader. The Authorizer and TripCostReader are
// consumer-side interfaces; the composition root passes concrete adapters so
// the budget module never imports trip or sharing.
func New(pool *pgxpool.Pool, requireAuth httpx.Middleware, authz Authorizer, costReader TripCostReader) *Module {
	return &Module{
		store:       &pgxBudgetStore{pool: pool},
		authz:       authz,
		requireAuth: requireAuth,
		costReader:  costReader,
		money:       &pgxMoneyStore{pool: pool},
	}
}

// RegisterRoutes mounts the budget module's HTTP routes onto mux.
func (m *Module) RegisterRoutes(mux *http.ServeMux) {
	// Trip-level budget line: PUT /trips/{tripID}/budget-lines
	mux.Handle("PUT /trips/{tripID}/budget-lines",
		m.requireAuth(http.HandlerFunc(m.handleSetTripBudgetLine)))

	// Per-day budget line: PUT /trips/{tripID}/days/{dayID}/budget-lines
	mux.Handle("PUT /trips/{tripID}/days/{dayID}/budget-lines",
		m.requireAuth(http.HandlerFunc(m.handleSetDayBudgetLine)))

	// Cost entries: GET / POST / PATCH / DELETE
	mux.Handle("GET /trips/{tripID}/cost-entries",
		m.requireAuth(http.HandlerFunc(m.handleListCostEntries)))
	mux.Handle("POST /trips/{tripID}/cost-entries",
		m.requireAuth(http.HandlerFunc(m.handleCreateCostEntry)))
	mux.Handle("PATCH /trips/{tripID}/cost-entries/{entryID}",
		m.requireAuth(http.HandlerFunc(m.handleUpdateCostEntry)))
	mux.Handle("DELETE /trips/{tripID}/cost-entries/{entryID}",
		m.requireAuth(http.HandlerFunc(m.handleDeleteCostEntry)))

	// Packages: one price covering several days (a tour), with what it covers.
	mux.Handle("GET /trips/{tripID}/packages",
		m.requireAuth(http.HandlerFunc(m.handleListPackages)))
	mux.Handle("POST /trips/{tripID}/packages",
		m.requireAuth(http.HandlerFunc(m.handleCreatePackage)))
	mux.Handle("PATCH /trips/{tripID}/packages/{packageID}",
		m.requireAuth(http.HandlerFunc(m.handleUpdatePackage)))
	mux.Handle("DELETE /trips/{tripID}/packages/{packageID}",
		m.requireAuth(http.HandlerFunc(m.handleDeletePackage)))

	// Roll-up: GET /trips/{tripID}/budget/rollup
	// Money Together or Each person: settings, who paid what, paying back.
	mux.Handle("GET /trips/{tripID}/money", m.requireAuth(http.HandlerFunc(m.handleGetMoney)))
	mux.Handle("GET /trips/{tripID}/money/settings", m.requireAuth(http.HandlerFunc(m.handleGetMoneySettings)))
	mux.Handle("PUT /trips/{tripID}/money/settings", m.requireAuth(http.HandlerFunc(m.handleSetMoneyMode)))
	mux.Handle("PUT /trips/{tripID}/money/privacy", m.requireAuth(http.HandlerFunc(m.handleSetMoneyPrivacy)))
	mux.Handle("PUT /trips/{tripID}/money/owners", m.requireAuth(http.HandlerFunc(m.handleSetOwner)))
	mux.Handle("POST /trips/{tripID}/money/settlements", m.requireAuth(http.HandlerFunc(m.handleAddSettlement)))
	mux.Handle("DELETE /trips/{tripID}/money/settlements/{settlementID}",
		m.requireAuth(http.HandlerFunc(m.handleDeleteSettlement)))

	mux.Handle("GET /trips/{tripID}/budget/rollup",
		m.requireAuth(http.HandlerFunc(m.handleGetRollup)))
}

// Compile-time check that *Module implements the route-mounting contract.
var _ httpx.RouteRegistrar = (*Module)(nil)
