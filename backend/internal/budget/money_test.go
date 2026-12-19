package budget

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/gmestre98/khiimori/backend/internal/platform/authn"
)

const (
	me       = "11111111-1111-1111-1111-111111111111"
	ana      = "22222222-2222-2222-2222-222222222222"
	stranger = "33333333-3333-3333-3333-333333333333"
	exp1     = "aaaaaaaa-0000-0000-0000-000000000001"
	item1    = "aaaaaaaa-0000-0000-0000-000000000002"
)

// --- fakes ---

type fakeMoneyStore struct {
	mode        string
	budgetOwner string
	private     []string
	owners      []CostOwner
	settlements []Settlement
}

func (f *fakeMoneyStore) MoneyMode(context.Context, string) (string, error) {
	if f.mode == "" {
		return ModeTogether, nil
	}
	return f.mode, nil
}
func (f *fakeMoneyStore) SetMoneyMode(_ context.Context, _, mode string) error {
	f.mode = mode
	return nil
}
func (f *fakeMoneyStore) BudgetOwner(context.Context, string) (string, error) {
	return f.budgetOwner, nil
}
func (f *fakeMoneyStore) SetBudgetOwner(_ context.Context, _, u string) error {
	f.budgetOwner = u
	return nil
}
func (f *fakeMoneyStore) PrivateUsers(context.Context, string) ([]string, error) {
	return append([]string{}, f.private...), nil
}
func (f *fakeMoneyStore) SetPrivate(_ context.Context, _, u string, p bool) error {
	f.private = slices.DeleteFunc(f.private, func(id string) bool { return id == u })
	if p {
		f.private = append(f.private, u)
	}
	return nil
}
func (f *fakeMoneyStore) ListOwners(context.Context, string) ([]CostOwner, error) {
	return append([]CostOwner{}, f.owners...), nil
}
func (f *fakeMoneyStore) SetOwner(_ context.Context, _ string, o CostOwner) error {
	f.owners = slices.DeleteFunc(f.owners, func(x CostOwner) bool { return x.Kind == o.Kind && x.ID == o.ID })
	f.owners = append(f.owners, o)
	return nil
}
func (f *fakeMoneyStore) ListSettlements(context.Context, string) ([]Settlement, error) {
	return append([]Settlement{}, f.settlements...), nil
}
func (f *fakeMoneyStore) AddSettlement(_ context.Context, _ string, s Settlement) (Settlement, error) {
	s.ID = "bbbbbbbb-0000-0000-0000-00000000000" + string(rune('0'+len(f.settlements)))
	s.CreatedAt = time.Now()
	f.settlements = append(f.settlements, s)
	return s, nil
}
func (f *fakeMoneyStore) DeleteSettlement(_ context.Context, _, id string) error {
	n := len(f.settlements)
	f.settlements = slices.DeleteFunc(f.settlements, func(s Settlement) bool { return s.ID == id })
	if len(f.settlements) == n {
		return errSettlementNotFound
	}
	return nil
}

// writersReader is a cost reader that also lists the trip's writers.
type writersReader struct {
	fakeCostReader
	writers []string
}

func (w writersReader) TripWriters(context.Context, string) ([]string, error) { return w.writers, nil }

// ownerAuthz: everyone allowed; only me owns the trip.
type ownerAuthz struct{ fakeAuthz }

func (ownerAuthz) CanManage(_ context.Context, u, _ string) (bool, error) { return u == me, nil }

func moneyServer(t *testing.T, store *fakeBudgetStore, money *fakeMoneyStore, costs []ExternalCost) *httptest.Server {
	t.Helper()
	m := &Module{
		store: store, authz: ownerAuthz{fakeAuthz{allow: true}}, money: money,
		costReader: writersReader{fakeCostReader{costs: costs}, []string{me, ana}},
		requireAuth: func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				id := r.Header.Get("X-User")
				if id == "" {
					id = me
				}
				next.ServeHTTP(w, r.WithContext(authn.WithPrincipal(r.Context(), authn.Principal{UserID: id})))
			})
		},
	}
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func call(t *testing.T, srv *httptest.Server, user, method, path string, body any) *http.Response {
	t.Helper()
	var b []byte
	if body != nil {
		b, _ = json.Marshal(body)
	}
	req, _ := http.NewRequest(method, srv.URL+path, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-User", user)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

type moneyBody struct {
	Mode     string        `json:"mode"`
	Items    []moneyItem   `json:"items"`
	People   []personMoney `json:"people"`
	Balances []balanceOwed `json:"balances"`
}

func getMoney(t *testing.T, srv *httptest.Server, user string) moneyBody {
	t.Helper()
	var out moneyBody
	if err := json.NewDecoder(call(t, srv, user, "GET", "/trips/trip-1/money", nil).Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return out
}

// --- the split ---

func TestComputeSplit_SharesPaidAndWhoOwesWhom(t *testing.T) {
	t.Parallel()
	items := []moneyItem{
		{Kind: "expense", ID: "e1", Category: "Food", Amount: 86, PaidBy: me},                      // split: Ana owes me 43
		{Kind: "expense", ID: "e2", Category: "Activities", Amount: 35, PaidBy: ana, ForUser: ana}, // hers alone
		{Kind: "plan_item", ID: "p1", Category: "Transport", Amount: 14.2, PaidBy: ana},            // split: I owe Ana 7.10
		{Kind: "stay", ID: "s1", Category: "Stays", Amount: 100},                                   // not paid yet: shares only
	}
	people, balances := computeSplit(items, []string{me, ana}, nil, 1800, map[string]float64{"Food": 300}, "")
	mine, hers := people[0], people[1]
	if mine.Share != 43+7.1+50 || mine.Paid != 86 || mine.Budget != 900 || mine.BudgetByCategory["Food"] != 150 {
		t.Fatalf("mine: %+v", mine)
	}
	if hers.Share != 43+35+7.1+50 || hers.Paid != 49.2 {
		t.Fatalf("hers: %+v", hers)
	}
	if len(balances) != 1 || balances[0] != (balanceOwed{From: ana, To: me, Amount: 35.9}) {
		t.Fatalf("balances: %+v", balances)
	}

	// Ana pays back 30: 5.90 left. Paying back more flips it.
	_, balances = computeSplit(items, []string{me, ana}, []Settlement{{From: ana, To: me, Amount: 30}}, 0, nil, "")
	if len(balances) != 1 || balances[0] != (balanceOwed{From: ana, To: me, Amount: 5.9}) {
		t.Fatalf("after paying back: %+v", balances)
	}
	_, balances = computeSplit(items, []string{me, ana}, []Settlement{{From: ana, To: me, Amount: 35.9}}, 0, nil, "")
	if len(balances) != 0 {
		t.Fatalf("settled: %+v", balances)
	}

	// The whole budget one person's.
	people, _ = computeSplit(items, []string{me, ana}, nil, 1800, map[string]float64{"Food": 300}, ana)
	if people[0].Budget != 0 || people[1].Budget != 1800 || people[1].BudgetByCategory["Food"] != 300 {
		t.Fatalf("budget all hers: %+v", people)
	}
}

// --- endpoints ---

func TestMoney_SplitEndpointLeavesOutPrivateSpending(t *testing.T) {
	t.Parallel()
	store := &fakeBudgetStore{listEntries: []CostEntry{
		{ID: exp1, Category: CategoryFood, Amount: 20, Note: "Tea for two"},
		{ID: "aaaaaaaa-0000-0000-0000-000000000009", Category: CategoryOther, Amount: 9, Note: "Her book"},
	}}
	money := &fakeMoneyStore{mode: ModeEach, owners: []CostOwner{
		{Kind: "expense", ID: exp1, PaidBy: ana},
		{Kind: "expense", ID: "aaaaaaaa-0000-0000-0000-000000000009", PaidBy: ana, ForUser: ana},
	}}
	costs := []ExternalCost{{Kind: "plan_item", ID: item1, Label: "Tea ceremony", Category: CategoryActivities, Amount: 58}}
	srv := moneyServer(t, store, money, costs)

	body := getMoney(t, srv, me)
	if body.Mode != ModeEach || len(body.Items) != 3 || len(body.People) != 2 {
		t.Fatalf("before private: %+v", body)
	}
	if len(body.Balances) != 1 || body.Balances[0] != (balanceOwed{From: me, To: ana, Amount: 10}) {
		t.Fatalf("balances: %+v", body.Balances)
	}

	call(t, srv, ana, "PUT", "/trips/trip-1/money/privacy", map[string]bool{"private": true})
	body = getMoney(t, srv, me)
	var labels []string
	for _, it := range body.Items {
		labels = append(labels, it.Label)
	}
	if slices.Contains(labels, "Her book") || len(body.People) != 1 || body.People[0].UserID != me {
		t.Fatalf("private: items %v people %+v", labels, body.People)
	}
	if len(body.Balances) != 1 { // shared costs still count
		t.Fatalf("private balances: %+v", body.Balances)
	}
	if got := getMoney(t, srv, ana); len(got.Items) != 3 || len(got.People) != 2 {
		t.Fatalf("she sees her own: %+v", got)
	}
}

func TestMoney_WhoPaidAndWhomFor(t *testing.T) {
	t.Parallel()
	money := &fakeMoneyStore{}
	costs := []ExternalCost{{Kind: "plan_item", ID: item1, Label: "Tea ceremony", Category: CategoryActivities, Amount: 58}}
	srv := moneyServer(t, &fakeBudgetStore{}, money, costs)

	if r := call(t, srv, me, "PUT", "/trips/trip-1/money/owners", map[string]string{"kind": "plan_item", "id": item1, "paid_by": me}); r.StatusCode != http.StatusOK {
		t.Fatalf("set owner: %d", r.StatusCode)
	}
	if got := getMoney(t, srv, me).Balances; len(got) != 1 || got[0] != (balanceOwed{From: ana, To: me, Amount: 29}) {
		t.Fatalf("balances: %+v", got)
	}
	if r := call(t, srv, me, "PUT", "/trips/trip-1/money/owners", map[string]string{"kind": "plan_item", "id": item1, "paid_by": stranger}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("stranger paid: want 422, got %d", r.StatusCode)
	}
	if r := call(t, srv, me, "PUT", "/trips/trip-1/money/owners", map[string]string{"kind": "stay", "id": item1}); r.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown cost: want 404, got %d", r.StatusCode)
	}
	if r := call(t, srv, me, "PUT", "/trips/trip-1/money/owners", map[string]string{"kind": "car", "id": item1}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("bad kind: want 422, got %d", r.StatusCode)
	}
}

func TestMoney_LogExpenseWithWhoPaid(t *testing.T) {
	t.Parallel()
	store := &fakeBudgetStore{createOut: CostEntry{ID: exp1, Category: CategoryFood, Amount: 86}}
	money := &fakeMoneyStore{mode: ModeEach}
	srv := moneyServer(t, store, money, nil)
	r := call(t, srv, me, "POST", "/trips/trip-1/cost-entries", map[string]any{
		"category": "Food", "amount": 86, "note": "Ryokan dinner", "paid_by": me, "for_user": "",
	})
	if r.StatusCode != http.StatusCreated {
		t.Fatalf("create: %d", r.StatusCode)
	}
	if len(money.owners) != 1 || money.owners[0] != (CostOwner{Kind: "expense", ID: exp1, PaidBy: me}) {
		t.Fatalf("owner: %+v", money.owners)
	}
	r = call(t, srv, me, "POST", "/trips/trip-1/cost-entries", map[string]any{
		"category": "Food", "amount": 5, "paid_by": stranger,
	})
	if r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("stranger paid: want 422, got %d", r.StatusCode)
	}
}

func TestMoney_PayingBack(t *testing.T) {
	t.Parallel()
	money := &fakeMoneyStore{}
	srv := moneyServer(t, &fakeBudgetStore{}, money, nil)
	r := call(t, srv, ana, "POST", "/trips/trip-1/money/settlements", map[string]any{"from": ana, "to": me, "amount": 42})
	if r.StatusCode != http.StatusCreated {
		t.Fatalf("settle: %d", r.StatusCode)
	}
	var st settlementResponse
	_ = json.NewDecoder(r.Body).Decode(&st)
	if st.From != ana || st.To != me || st.Amount != 42 {
		t.Fatalf("settlement: %+v", st)
	}
	for _, bad := range []map[string]any{
		{"from": ana, "to": ana, "amount": 5},
		{"from": ana, "to": stranger, "amount": 5},
		{"from": ana, "to": me, "amount": 0},
	} {
		if r := call(t, srv, me, "POST", "/trips/trip-1/money/settlements", bad); r.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("%v: want 422, got %d", bad, r.StatusCode)
		}
	}
	if r := call(t, srv, me, "DELETE", "/trips/trip-1/money/settlements/"+st.ID, nil); r.StatusCode != http.StatusNoContent {
		t.Fatalf("delete: %d", r.StatusCode)
	}
	if r := call(t, srv, me, "DELETE", "/trips/trip-1/money/settlements/"+st.ID, nil); r.StatusCode != http.StatusNotFound {
		t.Fatalf("delete again: %d", r.StatusCode)
	}
}

func TestMoney_OnlyTheOwnerChangesTheMode(t *testing.T) {
	t.Parallel()
	money := &fakeMoneyStore{}
	srv := moneyServer(t, &fakeBudgetStore{}, money, nil)
	if r := call(t, srv, ana, "PUT", "/trips/trip-1/money/settings", map[string]string{"mode": "each"}); r.StatusCode != http.StatusForbidden {
		t.Fatalf("editor: want 403, got %d", r.StatusCode)
	}
	if r := call(t, srv, me, "PUT", "/trips/trip-1/money/settings", map[string]string{"mode": "x"}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("bad mode: want 422, got %d", r.StatusCode)
	}
	if r := call(t, srv, me, "PUT", "/trips/trip-1/money/settings", map[string]string{"mode": "each"}); r.StatusCode != http.StatusOK || money.mode != ModeEach {
		t.Fatalf("owner: %d %q", r.StatusCode, money.mode)
	}
}

func TestMoney_SwitchingWithEverythingSoFarOnePersons(t *testing.T) {
	t.Parallel()
	const stay = "aaaaaaaa-0000-0000-0000-000000000003"
	store := &fakeBudgetStore{listEntries: []CostEntry{{ID: exp1, Category: CategoryFood, Amount: 40, Note: "Dinner"}}}
	// The stay was already said to be paid by Ana: that stays as it is.
	money := &fakeMoneyStore{owners: []CostOwner{{Kind: "stay", ID: stay, PaidBy: ana}}}
	costs := []ExternalCost{
		{Kind: "plan_item", ID: item1, Label: "Tea ceremony", Category: CategoryActivities, Amount: 58},
		{Kind: "stay", ID: stay, Label: "Ryokan", Category: CategoryStays, Amount: 300},
	}
	srv := moneyServer(t, store, money, costs)

	r := call(t, srv, me, "PUT", "/trips/trip-1/money/settings", map[string]any{"mode": "each", "existing_for": me, "budget_for": me})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("switch: %d", r.StatusCode)
	}
	var s moneySettingsResponse
	_ = json.NewDecoder(r.Body).Decode(&s)
	if s.Mode != ModeEach || s.BudgetFor != me {
		t.Fatalf("settings: %+v", s)
	}
	got := map[string]CostOwner{}
	for _, o := range money.owners {
		got[o.ID] = o
	}
	if got[exp1] != (CostOwner{Kind: "expense", ID: exp1, PaidBy: me, ForUser: me}) ||
		got[item1] != (CostOwner{Kind: "plan_item", ID: item1, PaidBy: me, ForUser: me}) ||
		got[stay] != (CostOwner{Kind: "stay", ID: stay, PaidBy: ana}) {
		t.Fatalf("owners: %+v", got)
	}
	if r := call(t, srv, me, "PUT", "/trips/trip-1/money/settings", map[string]any{"mode": "each", "budget_for": stranger}); r.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("stranger's budget: want 422, got %d", r.StatusCode)
	}
	// Back to splitting the budget evenly.
	call(t, srv, me, "PUT", "/trips/trip-1/money/settings", map[string]any{"mode": "each", "budget_for": ""})
	if money.budgetOwner != "" {
		t.Fatalf("budget owner: %q", money.budgetOwner)
	}
}
