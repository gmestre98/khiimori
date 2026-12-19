package budget

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
)

// A trip keeps its money Together (one budget and one pot — the original
// behaviour) or Each person: everyone has their own budget (the trip's,
// split evenly), every cost can say who paid it and whom it was for (split
// equally unless it's for one person), and the app keeps a running count of
// who owes whom until they pay each other back. The app never moves money.
const (
	ModeTogether = "together"
	ModeEach     = "each"
)

// Manager is implemented by an Authorizer that can say who may change a trip's
// settings (the owner). Optional; without it nobody may change the mode.
type Manager interface {
	CanManage(ctx context.Context, userID, tripID string) (bool, error)
}

// WriterLister is implemented by a TripCostReader that can list who edits the
// trip — the people a shared cost is split between. Optional; without it
// nothing is split.
type WriterLister interface {
	TripWriters(ctx context.Context, tripID string) ([]string, error)
}

// CostOwner says who paid one cost of the trip and whom it was for.
type CostOwner struct {
	Kind    string // expense, plan_item, stay or package
	ID      string
	PaidBy  string // "" = not known / not paid yet
	ForUser string // "" = split equally between everyone who edits the trip
}

// Settlement is one person paying another back.
type Settlement struct {
	ID        string
	From      string
	To        string
	Amount    float64
	CreatedAt time.Time
}

type moneyStore interface {
	MoneyMode(ctx context.Context, tripID string) (string, error)
	SetMoneyMode(ctx context.Context, tripID, mode string) error
	// BudgetOwner is whose the whole budget is ("" = split evenly).
	BudgetOwner(ctx context.Context, tripID string) (string, error)
	SetBudgetOwner(ctx context.Context, tripID, userID string) error
	PrivateUsers(ctx context.Context, tripID string) ([]string, error)
	SetPrivate(ctx context.Context, tripID, userID string, private bool) error
	ListOwners(ctx context.Context, tripID string) ([]CostOwner, error)
	SetOwner(ctx context.Context, tripID string, o CostOwner) error
	ListSettlements(ctx context.Context, tripID string) ([]Settlement, error)
	AddSettlement(ctx context.Context, tripID string, s Settlement) (Settlement, error)
	DeleteSettlement(ctx context.Context, tripID, id string) error
}

var ownerKinds = map[string]bool{"expense": true, "plan_item": true, "stay": true, "package": true}

// --- store ---

type pgxMoneyStore struct{ pool *pgxpool.Pool }

func (s *pgxMoneyStore) MoneyMode(ctx context.Context, tripID string) (string, error) {
	var mode string
	err := s.pool.QueryRow(ctx, `SELECT mode FROM budget.trip_settings WHERE trip_id = $1::uuid`, tripID).Scan(&mode)
	if errors.Is(err, pgx.ErrNoRows) {
		return ModeTogether, nil
	}
	if err != nil {
		return "", fmt.Errorf("budget: money mode: %w", err)
	}
	return mode, nil
}

func (s *pgxMoneyStore) SetMoneyMode(ctx context.Context, tripID, mode string) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO budget.trip_settings (trip_id, mode) VALUES ($1::uuid, $2)
		ON CONFLICT (trip_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()`, tripID, mode)
	if err != nil {
		return fmt.Errorf("budget: set money mode: %w", err)
	}
	return nil
}

func (s *pgxMoneyStore) BudgetOwner(ctx context.Context, tripID string) (string, error) {
	var owner string
	err := s.pool.QueryRow(ctx,
		`SELECT COALESCE(budget_owner::text, '') FROM budget.trip_settings WHERE trip_id = $1::uuid`, tripID).Scan(&owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("budget: budget owner: %w", err)
	}
	return owner, nil
}

func (s *pgxMoneyStore) SetBudgetOwner(ctx context.Context, tripID, userID string) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO budget.trip_settings (trip_id, budget_owner) VALUES ($1::uuid, NULLIF($2, '')::uuid)
		ON CONFLICT (trip_id) DO UPDATE SET budget_owner = EXCLUDED.budget_owner, updated_at = now()`,
		tripID, userID)
	if err != nil {
		return fmt.Errorf("budget: set budget owner: %w", err)
	}
	return nil
}

func (s *pgxMoneyStore) PrivateUsers(ctx context.Context, tripID string) ([]string, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT user_id::text FROM budget.private_spending WHERE trip_id = $1::uuid ORDER BY user_id`, tripID)
	if err != nil {
		return nil, fmt.Errorf("budget: private users: %w", err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("budget: scan private user: %w", err)
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (s *pgxMoneyStore) SetPrivate(ctx context.Context, tripID, userID string, private bool) error {
	var err error
	if private {
		_, err = s.pool.Exec(ctx, `INSERT INTO budget.private_spending (trip_id, user_id)
			VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING`, tripID, userID)
	} else {
		_, err = s.pool.Exec(ctx,
			`DELETE FROM budget.private_spending WHERE trip_id = $1::uuid AND user_id = $2::uuid`, tripID, userID)
	}
	if err != nil {
		return fmt.Errorf("budget: set private: %w", err)
	}
	return nil
}

func (s *pgxMoneyStore) ListOwners(ctx context.Context, tripID string) ([]CostOwner, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT item_kind, item_id::text, COALESCE(paid_by::text, ''), COALESCE(for_user::text, '')
		FROM budget.cost_owners WHERE trip_id = $1::uuid`, tripID)
	if err != nil {
		return nil, fmt.Errorf("budget: list cost owners: %w", err)
	}
	defer rows.Close()
	var out []CostOwner
	for rows.Next() {
		var o CostOwner
		if err := rows.Scan(&o.Kind, &o.ID, &o.PaidBy, &o.ForUser); err != nil {
			return nil, fmt.Errorf("budget: scan cost owner: %w", err)
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (s *pgxMoneyStore) SetOwner(ctx context.Context, tripID string, o CostOwner) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO budget.cost_owners (trip_id, item_kind, item_id, paid_by, for_user)
		VALUES ($1::uuid, $2, $3::uuid, NULLIF($4, '')::uuid, NULLIF($5, '')::uuid)
		ON CONFLICT (trip_id, item_kind, item_id) DO UPDATE
		SET paid_by = EXCLUDED.paid_by, for_user = EXCLUDED.for_user, updated_at = now()`,
		tripID, o.Kind, o.ID, o.PaidBy, o.ForUser)
	if err != nil {
		return fmt.Errorf("budget: set cost owner: %w", err)
	}
	return nil
}

func (s *pgxMoneyStore) ListSettlements(ctx context.Context, tripID string) ([]Settlement, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, from_user::text, to_user::text, amount::float8, created_at
		FROM budget.settlements WHERE trip_id = $1::uuid ORDER BY created_at`, tripID)
	if err != nil {
		return nil, fmt.Errorf("budget: list settlements: %w", err)
	}
	defer rows.Close()
	out := []Settlement{}
	for rows.Next() {
		var st Settlement
		if err := rows.Scan(&st.ID, &st.From, &st.To, &st.Amount, &st.CreatedAt); err != nil {
			return nil, fmt.Errorf("budget: scan settlement: %w", err)
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *pgxMoneyStore) AddSettlement(ctx context.Context, tripID string, st Settlement) (Settlement, error) {
	err := s.pool.QueryRow(ctx, `
		INSERT INTO budget.settlements (trip_id, from_user, to_user, amount)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4)
		RETURNING id::text, created_at`, tripID, st.From, st.To, st.Amount).Scan(&st.ID, &st.CreatedAt)
	if err != nil {
		return Settlement{}, fmt.Errorf("budget: add settlement: %w", err)
	}
	return st, nil
}

var errSettlementNotFound = errors.New("budget: settlement not found")

func (s *pgxMoneyStore) DeleteSettlement(ctx context.Context, tripID, id string) error {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM budget.settlements WHERE id = $1::uuid AND trip_id = $2::uuid`, id, tripID)
	if err != nil {
		return fmt.Errorf("budget: delete settlement: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errSettlementNotFound
	}
	return nil
}

// --- the split ---

// moneyItem is one cost of the trip with who paid it and whom it was for.
type moneyItem struct {
	Kind     string  `json:"kind"`
	ID       string  `json:"id"`
	Label    string  `json:"label"`
	Category string  `json:"category"`
	DayID    string  `json:"day_id"`
	Amount   float64 `json:"amount"`
	Happened bool    `json:"happened"`
	PaidBy   string  `json:"paid_by"`
	ForUser  string  `json:"for_user"`
}

type personMoney struct {
	UserID           string             `json:"user_id"`
	Share            float64            `json:"share"`  // what's theirs: own costs + their part of shared ones
	Paid             float64            `json:"paid"`   // what left their wallet
	Budget           float64            `json:"budget"` // the trip budget: split evenly, or all one person's
	ShareByCategory  map[string]float64 `json:"share_by_category"`
	BudgetByCategory map[string]float64 `json:"budget_by_category"`
}

type balanceOwed struct {
	From   string  `json:"from"`
	To     string  `json:"to"`
	Amount float64 `json:"amount"`
}

func cents(v float64) float64 { return math.Round(v*100) / 100 }

// computeSplit works out each writer's share, what they paid and their
// budget (the trip's split evenly, or all budgetOwner's when set), and who
// owes whom after the paying back recorded so far.
func computeSplit(items []moneyItem, writers []string, settlements []Settlement,
	plannedTotal float64, plannedByCategory map[string]float64, budgetOwner string,
) ([]personMoney, []balanceOwed) {
	people := map[string]*personMoney{}
	n := float64(len(writers))
	if budgetOwner != "" && !slices.Contains(writers, budgetOwner) {
		budgetOwner = ""
	}
	for _, w := range writers {
		p := &personMoney{UserID: w, ShareByCategory: map[string]float64{}, BudgetByCategory: map[string]float64{}}
		part := 0.0
		switch {
		case budgetOwner == w:
			part = 1
		case budgetOwner == "" && n > 0:
			part = 1 / n
		}
		p.Budget = plannedTotal * part
		for c, v := range plannedByCategory {
			p.BudgetByCategory[c] = cents(v * part)
		}
		people[w] = p
	}
	owes := map[string]map[string]float64{} // owes[a][b]: a owes b
	addOwe := func(a, b string, v float64) {
		if owes[a] == nil {
			owes[a] = map[string]float64{}
		}
		owes[a][b] += v
	}
	for _, it := range items {
		var forWhom []string
		if it.ForUser != "" {
			forWhom = []string{it.ForUser}
		} else {
			forWhom = writers
		}
		if len(forWhom) == 0 {
			continue
		}
		part := it.Amount / float64(len(forWhom))
		for _, b := range forWhom {
			if p := people[b]; p != nil {
				p.Share += part
				p.ShareByCategory[it.Category] += part
			}
			if it.PaidBy != "" && b != it.PaidBy {
				addOwe(b, it.PaidBy, part)
			}
		}
		if p := people[it.PaidBy]; p != nil {
			p.Paid += it.Amount
		}
	}
	for _, st := range settlements {
		addOwe(st.From, st.To, -st.Amount)
	}

	out := make([]personMoney, 0, len(writers))
	for _, w := range writers {
		p := people[w]
		p.Share, p.Paid, p.Budget = cents(p.Share), cents(p.Paid), cents(p.Budget)
		for c, v := range p.ShareByCategory {
			p.ShareByCategory[c] = cents(v)
		}
		out = append(out, *p)
	}

	// Net each pair: one balance per pair, from whoever owes on balance.
	seen := map[[2]string]bool{}
	var balances []balanceOwed
	for a, row := range owes {
		for b := range row {
			key := [2]string{a, b}
			if a > b {
				key = [2]string{b, a}
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			net := cents(owes[a][b] - owes[b][a])
			switch {
			case net > 0:
				balances = append(balances, balanceOwed{From: a, To: b, Amount: net})
			case net < 0:
				balances = append(balances, balanceOwed{From: b, To: a, Amount: -net})
			}
		}
	}
	sort.Slice(balances, func(i, j int) bool {
		if balances[i].Amount != balances[j].Amount {
			return balances[i].Amount > balances[j].Amount
		}
		return balances[i].From+balances[i].To < balances[j].From+balances[j].To
	})
	return out, balances
}

// --- handlers ---

func (m *Module) internalError(w http.ResponseWriter, r *http.Request, msg string, err error) {
	platformlog.FromContext(r.Context()).Error(msg, "err", err.Error())
	httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "internal_error", "internal error"))
}

func (m *Module) writers(ctx context.Context, tripID string) ([]string, error) {
	if wl, ok := m.costReader.(WriterLister); ok {
		ws, err := wl.TripWriters(ctx, tripID)
		if ws == nil {
			ws = []string{}
		}
		return ws, err
	}
	return []string{}, nil
}

type moneySettingsResponse struct {
	Mode         string   `json:"mode"`
	Private      bool     `json:"private"`
	PrivateUsers []string `json:"private_users"`
	// BudgetFor is whose the whole budget is ("" = split evenly).
	BudgetFor string `json:"budget_for"`
}

func (m *Module) moneySettings(ctx context.Context, tripID, userID string) (moneySettingsResponse, error) {
	mode, err := m.money.MoneyMode(ctx, tripID)
	if err != nil {
		return moneySettingsResponse{}, err
	}
	private, err := m.money.PrivateUsers(ctx, tripID)
	if err != nil {
		return moneySettingsResponse{}, err
	}
	owner, err := m.money.BudgetOwner(ctx, tripID)
	if err != nil {
		return moneySettingsResponse{}, err
	}
	return moneySettingsResponse{Mode: mode, Private: slices.Contains(private, userID), PrivateUsers: private, BudgetFor: owner}, nil
}

func principalOr401(w http.ResponseWriter, r *http.Request) (authn.Principal, bool) {
	p, ok := authn.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnauthorized, "unauthorized", "unauthorized"))
	}
	return p, ok
}

// handleGetMoneySettings handles GET /trips/{tripID}/money/settings.
func (m *Module) handleGetMoneySettings(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkReadAccess(r.Context(), p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	out, err := m.moneySettings(r.Context(), tripID, p.UserID)
	if err != nil {
		m.internalError(w, r, "budget: money settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleSetMoneyMode handles PUT /trips/{tripID}/money/settings (owner only).
func (m *Module) handleSetMoneyMode(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkReadAccess(r.Context(), p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	forbidden := httpx.NewAPIError(http.StatusForbidden, "forbidden", "only the trip owner can change this")
	mgr, isManager := m.authz.(Manager)
	if !isManager {
		httpx.WriteError(w, r, forbidden)
		return
	}
	allowed, err := mgr.CanManage(r.Context(), p.UserID, tripID)
	if err != nil {
		m.internalError(w, r, "budget: can manage", err)
		return
	}
	if !allowed {
		httpx.WriteError(w, r, forbidden)
		return
	}
	var req struct {
		Mode string `json:"mode"`
		// When switching to Each person: whose the costs so far are — all one
		// person's (they paid them and they're theirs), or omitted / "" to
		// split them equally.
		ExistingFor *string `json:"existing_for"`
		// Whose the whole budget is ("" = split evenly); omitted = unchanged.
		BudgetFor *string `json:"budget_for"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", "invalid JSON"))
		return
	}
	if req.Mode != ModeTogether && req.Mode != ModeEach {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", `mode must be "together" or "each"`))
		return
	}
	ctx := r.Context()
	if req.ExistingFor != nil || req.BudgetFor != nil {
		writers, err := m.writers(ctx, tripID)
		if err != nil {
			m.internalError(w, r, "budget: trip writers", err)
			return
		}
		for _, who := range []*string{req.ExistingFor, req.BudgetFor} {
			if who != nil && checkPerson(*who, writers, true) != nil {
				httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", errNotWriter.Error()))
				return
			}
		}
	}
	if err := m.money.SetMoneyMode(ctx, tripID, req.Mode); err != nil {
		m.internalError(w, r, "budget: set money mode", err)
		return
	}
	if req.BudgetFor != nil {
		if err := m.money.SetBudgetOwner(ctx, tripID, *req.BudgetFor); err != nil {
			m.internalError(w, r, "budget: set budget owner", err)
			return
		}
	}
	// The costs so far all one person's: each one nobody has said anything
	// about yet becomes theirs, paid by them.
	if req.Mode == ModeEach && req.ExistingFor != nil && *req.ExistingFor != "" {
		items, err := m.tripItems(ctx, tripID)
		if err != nil {
			m.internalError(w, r, "budget: trip items", err)
			return
		}
		for _, it := range items {
			if it.PaidBy != "" || it.ForUser != "" {
				continue
			}
			o := CostOwner{Kind: it.Kind, ID: it.ID, PaidBy: *req.ExistingFor, ForUser: *req.ExistingFor}
			if err := m.money.SetOwner(ctx, tripID, o); err != nil {
				m.internalError(w, r, "budget: set owner", err)
				return
			}
		}
	}
	out, err := m.moneySettings(ctx, tripID, p.UserID)
	if err != nil {
		m.internalError(w, r, "budget: money settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// handleSetMoneyPrivacy handles PUT /trips/{tripID}/money/privacy.
func (m *Module) handleSetMoneyPrivacy(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkWriteAccess(r.Context(), p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var req struct {
		Private *bool `json:"private"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil || req.Private == nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", `body must be {"private": true|false}`))
		return
	}
	if err := m.money.SetPrivate(r.Context(), tripID, p.UserID, *req.Private); err != nil {
		m.internalError(w, r, "budget: set privacy", err)
		return
	}
	out, err := m.moneySettings(r.Context(), tripID, p.UserID)
	if err != nil {
		m.internalError(w, r, "budget: money settings", err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// tripItems lists every cost of the trip with who paid it and whom it's for.
func (m *Module) tripItems(ctx context.Context, tripID string) ([]moneyItem, error) {
	external, err := m.costReader.GetTripCosts(ctx, tripID)
	if err != nil {
		return nil, err
	}
	entries, err := m.store.ListCostEntries(ctx, tripID)
	if err != nil {
		return nil, err
	}
	packages, err := m.store.ListPackages(ctx, tripID)
	if err != nil {
		return nil, err
	}
	owners, err := m.money.ListOwners(ctx, tripID)
	if err != nil {
		return nil, err
	}
	who := map[string]CostOwner{}
	for _, o := range owners {
		who[o.Kind+"/"+o.ID] = o
	}
	var items []moneyItem
	add := func(it moneyItem) {
		o := who[it.Kind+"/"+it.ID]
		it.PaidBy, it.ForUser = o.PaidBy, o.ForUser
		items = append(items, it)
	}
	for _, c := range external {
		if c.Kind == "" || c.ID == "" {
			continue
		}
		add(moneyItem{Kind: c.Kind, ID: c.ID, Label: c.Label, Category: string(c.Category), DayID: c.DayID, Amount: c.Amount, Happened: c.Happened})
	}
	for _, e := range entries {
		label := e.Note
		if label == "" {
			label = string(e.Category)
		}
		add(moneyItem{Kind: "expense", ID: e.ID, Label: label, Category: string(e.Category), DayID: e.DayID, Amount: e.Amount, Happened: true})
	}
	for _, pk := range packages {
		add(moneyItem{Kind: "package", ID: pk.ID, Label: pk.Name, Category: string(pk.Category), Amount: pk.TotalCost, Happened: pk.PaidAmount >= pk.TotalCost})
	}
	return items, nil
}

type settlementResponse struct {
	ID        string  `json:"id"`
	From      string  `json:"from"`
	To        string  `json:"to"`
	Amount    float64 `json:"amount"`
	CreatedAt string  `json:"created_at"`
}

// handleGetMoney handles GET /trips/{tripID}/money: the trip's money split by
// person — each one's share, what they paid and their budget; who owes whom;
// every cost with who paid it; and the paying back so far. Spending someone
// keeps private (their own costs, paid by them) is left out for the others.
func (m *Module) handleGetMoney(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	ctx := r.Context()
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkReadAccess(ctx, p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	settings, err := m.moneySettings(ctx, tripID, p.UserID)
	if err != nil {
		m.internalError(w, r, "budget: money settings", err)
		return
	}
	writers, err := m.writers(ctx, tripID)
	if err != nil {
		m.internalError(w, r, "budget: trip writers", err)
		return
	}
	items, err := m.tripItems(ctx, tripID)
	if err != nil {
		m.internalError(w, r, "budget: trip items", err)
		return
	}
	settlements, err := m.money.ListSettlements(ctx, tripID)
	if err != nil {
		m.internalError(w, r, "budget: settlements", err)
		return
	}
	lines, err := m.store.ListBudgetLines(ctx, tripID)
	if err != nil {
		m.internalError(w, r, "budget: budget lines", err)
		return
	}
	planned := computeRollup(nil, nil, lines, nil)
	people, balances := computeSplit(items, writers, settlements, planned.PlannedTripTotal, planned.PlannedByCategory, settings.BudgetFor)

	hidden := map[string]bool{}
	for _, id := range settings.PrivateUsers {
		if id != p.UserID {
			hidden[id] = true
		}
	}
	shownItems := []moneyItem{}
	for _, it := range items {
		if hidden[it.ForUser] && (it.PaidBy == "" || it.PaidBy == it.ForUser) {
			continue
		}
		shownItems = append(shownItems, it)
	}
	shownPeople := []personMoney{}
	for _, pm := range people {
		if !hidden[pm.UserID] {
			shownPeople = append(shownPeople, pm)
		}
	}
	if balances == nil {
		balances = []balanceOwed{}
	}
	sts := make([]settlementResponse, len(settlements))
	for i, st := range settlements {
		sts[i] = settlementResponse{ID: st.ID, From: st.From, To: st.To, Amount: st.Amount, CreatedAt: st.CreatedAt.UTC().Format(time.RFC3339)}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"mode":          settings.Mode,
		"private":       settings.Private,
		"private_users": settings.PrivateUsers,
		"writers":       writers,
		"items":         shownItems,
		"people":        shownPeople,
		"balances":      balances,
		"settlements":   sts,
	})
}

var errNotWriter = errors.New("budget: that person can't edit this trip")

// checkPerson checks that id ("" allowed when blankOK) edits the trip.
func checkPerson(id string, writers []string, blankOK bool) error {
	if id == "" && blankOK {
		return nil
	}
	if !slices.Contains(writers, id) {
		return errNotWriter
	}
	return nil
}

// handleSetOwner handles PUT /trips/{tripID}/money/owners
// {"kind","id","paid_by","for_user"}: who paid one cost, and whom it was for.
func (m *Module) handleSetOwner(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	ctx := r.Context()
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkWriteAccess(ctx, p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var req struct {
		Kind    string `json:"kind"`
		ID      string `json:"id"`
		PaidBy  string `json:"paid_by"`
		ForUser string `json:"for_user"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", "invalid JSON"))
		return
	}
	invalid := func(msg string) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", msg))
	}
	if !ownerKinds[req.Kind] || !uuidRe.MatchString(req.ID) {
		invalid("kind must be expense, plan_item, stay or package, with its id")
		return
	}
	writers, err := m.writers(ctx, tripID)
	if err != nil {
		m.internalError(w, r, "budget: trip writers", err)
		return
	}
	if checkPerson(req.PaidBy, writers, true) != nil || checkPerson(req.ForUser, writers, true) != nil {
		invalid(errNotWriter.Error())
		return
	}
	items, err := m.tripItems(ctx, tripID)
	if err != nil {
		m.internalError(w, r, "budget: trip items", err)
		return
	}
	if !slices.ContainsFunc(items, func(it moneyItem) bool { return it.Kind == req.Kind && it.ID == req.ID }) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "cost_not_found", "no such cost on this trip"))
		return
	}
	o := CostOwner{Kind: req.Kind, ID: req.ID, PaidBy: req.PaidBy, ForUser: req.ForUser}
	if err := m.money.SetOwner(ctx, tripID, o); err != nil {
		m.internalError(w, r, "budget: set owner", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"kind": o.Kind, "id": o.ID, "paid_by": o.PaidBy, "for_user": o.ForUser})
}

// handleAddSettlement handles POST /trips/{tripID}/money/settlements
// {"from","to","amount"}: from paid to back.
func (m *Module) handleAddSettlement(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	ctx := r.Context()
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkWriteAccess(ctx, p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var req struct {
		From   string  `json:"from"`
		To     string  `json:"to"`
		Amount float64 `json:"amount"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusBadRequest, "invalid_json", "invalid JSON"))
		return
	}
	writers, err := m.writers(ctx, tripID)
	if err != nil {
		m.internalError(w, r, "budget: trip writers", err)
		return
	}
	if checkPerson(req.From, writers, false) != nil || checkPerson(req.To, writers, false) != nil ||
		req.From == req.To || !(req.Amount > 0) || req.Amount > 1e9 {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error",
			"from and to must be two different people on the trip, and amount more than zero"))
		return
	}
	st, err := m.money.AddSettlement(ctx, tripID, Settlement{From: req.From, To: req.To, Amount: cents(req.Amount)})
	if err != nil {
		m.internalError(w, r, "budget: add settlement", err)
		return
	}
	writeJSON(w, http.StatusCreated, settlementResponse{ID: st.ID, From: st.From, To: st.To, Amount: st.Amount, CreatedAt: st.CreatedAt.UTC().Format(time.RFC3339)})
}

// handleDeleteSettlement handles DELETE /trips/{tripID}/money/settlements/{id}.
func (m *Module) handleDeleteSettlement(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripID")
	id := r.PathValue("settlementID")
	p, ok := principalOr401(w, r)
	if !ok {
		return
	}
	if err := m.checkWriteAccess(r.Context(), p.UserID, tripID); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if !uuidRe.MatchString(id) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "settlement_not_found", "not found"))
		return
	}
	if err := m.money.DeleteSettlement(r.Context(), tripID, id); errors.Is(err, errSettlementNotFound) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusNotFound, "settlement_not_found", "not found"))
		return
	} else if err != nil {
		m.internalError(w, r, "budget: delete settlement", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// setExpenseOwner records who paid an expense and whom it was for, when the
// request said so (either field present).
func (m *Module) setExpenseOwner(ctx context.Context, tripID, entryID string, paidBy, forUser *string) error {
	if m.money == nil || (paidBy == nil && forUser == nil) {
		return nil
	}
	writers, err := m.writers(ctx, tripID)
	if err != nil {
		return err
	}
	o := CostOwner{Kind: "expense", ID: entryID}
	// Keep what was there for the field not sent.
	if paidBy == nil || forUser == nil {
		owners, err := m.money.ListOwners(ctx, tripID)
		if err != nil {
			return err
		}
		for _, ex := range owners {
			if ex.Kind == "expense" && ex.ID == entryID {
				o = ex
			}
		}
	}
	if paidBy != nil {
		o.PaidBy = *paidBy
	}
	if forUser != nil {
		o.ForUser = *forUser
	}
	if checkPerson(o.PaidBy, writers, true) != nil || checkPerson(o.ForUser, writers, true) != nil {
		return errNotWriter
	}
	return m.money.SetOwner(ctx, tripID, o)
}

// ownerError answers a bad payer or person with 422, anything else with 500.
// The expense itself is already saved.
func (m *Module) ownerError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, errNotWriter) {
		httpx.WriteError(w, r, httpx.NewAPIError(http.StatusUnprocessableEntity, "validation_error", err.Error()))
		return
	}
	m.internalError(w, r, "budget: set expense owner", err)
}
