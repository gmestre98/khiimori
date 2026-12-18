package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gmestre98/khiimori/backend/internal/exportstore"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
)

func okRun(url string) func(context.Context) (exportResult, error) {
	return func(context.Context) (exportResult, error) { return exportResult{DocURL: url}, nil }
}

func awaitJob(t *testing.T, job *exportJob) {
	t.Helper()
	select {
	case <-job.done:
	case <-time.After(5 * time.Second):
		t.Fatal("job did not finish")
	}
}

func TestExportJobs_OutlivesTheRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	release := make(chan struct{})
	job := newExportJobs().start(ctx, "k", "o", "", func(ctx context.Context) (exportResult, error) {
		<-release
		return exportResult{DocURL: "doc"}, ctx.Err()
	})
	cancel() // the client's connection drops
	close(release)
	awaitJob(t, job)
	if job.err != nil || job.result.DocURL != "doc" {
		t.Errorf("result = %+v, err = %v; want the export to finish anyway", job.result, job.err)
	}
}

func TestExportJobs_JoinsRunningJobWithSameOptions(t *testing.T) {
	jobs := newExportJobs()
	release := make(chan struct{})
	var runs atomic.Int32
	run := func(context.Context) (exportResult, error) {
		runs.Add(1)
		<-release
		return exportResult{}, nil
	}
	first := jobs.start(context.Background(), "k", "photos", "", run)
	if again := jobs.start(context.Background(), "k", "photos", "", run); again != first {
		t.Error("a second export with the same options should join the running one")
	}

	// Different options queue behind it: never two writers on one document.
	other := jobs.start(context.Background(), "k", "no photos", "", func(context.Context) (exportResult, error) {
		if !first.finished() {
			t.Error("queued export ran alongside the first one")
		}
		return exportResult{}, nil
	})
	close(release)
	awaitJob(t, other)
	if runs.Load() != 1 {
		t.Errorf("first export ran %d times, want 1", runs.Load())
	}

	// Once finished, exporting again is a new run.
	if next := jobs.start(context.Background(), "k", "no photos", "", okRun("x")); next == other {
		t.Error("a finished job must not be reused for a new export")
	}
}

func TestExportJobs_PanicBecomesAnError(t *testing.T) {
	job := newExportJobs().start(context.Background(), "k", "o", "", func(context.Context) (exportResult, error) {
		panic("boom")
	})
	awaitJob(t, job)
	if job.err == nil {
		t.Error("want an error after a panic")
	}
}

func TestExportJobs_FindMatchesTheRun(t *testing.T) {
	jobs := newExportJobs()
	job := jobs.start(context.Background(), "k", "o", "t1", okRun("x"))
	if jobs.find("k", "t1") != job {
		t.Error("want the job started from t1")
	}
	// A poll for a newer run, executing elsewhere, must not get this old result.
	if jobs.find("k", "t2") != nil {
		t.Error("a different run must not match")
	}
}

func TestWriteWhenDone(t *testing.T) {
	get := func(job *exportJob, wait time.Duration) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		writeWhenDone(rec, httptest.NewRequest(http.MethodGet, "/", nil), job, wait)
		return rec
	}

	running := &exportJob{since: "t1", done: make(chan struct{})}
	rec := get(running, time.Millisecond)
	var body map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if rec.Code != http.StatusAccepted || body["since"] != "t1" {
		t.Errorf("running: %d %v, want 202 with since=t1", rec.Code, body)
	}

	done := make(chan struct{})
	close(done)
	rec = get(&exportJob{done: done, result: exportResult{DocURL: "doc"}}, time.Minute)
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if rec.Code != http.StatusOK || body["doc_url"] != "doc" {
		t.Errorf("done: %d %v, want 200 with the doc", rec.Code, body)
	}

	rec = get(&exportJob{done: done, err: httpx.NewAPIError(http.StatusConflict, "drive_reconnect_required", "x")}, time.Minute)
	if rec.Code != http.StatusConflict {
		t.Errorf("failed: %d, want the job's own status 409", rec.Code)
	}
}

// fakeMappings returns the old mapping until calls reaches doneAt.
type fakeMappings struct {
	calls, doneAt int
	err           error
}

func (f *fakeMappings) Get(context.Context, string, string) (exportstore.Mapping, error) {
	f.calls++
	if f.err != nil {
		return exportstore.Mapping{}, f.err
	}
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if f.doneAt > 0 && f.calls >= f.doneAt {
		at = at.Add(time.Hour)
	}
	return exportstore.Mapping{DocURL: "doc", FolderID: "f1", LastExportedAt: at}, nil
}

func TestWriteFromMapping_ServesAnotherInstancesResult(t *testing.T) {
	const since = "2026-01-01T00:00:00Z"
	poll := func(store mappingGetter, wait time.Duration) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		writeFromMapping(rec, httptest.NewRequest(http.MethodGet, "/", nil), store, "t", "u", since, wait, time.Millisecond)
		return rec
	}

	rec := poll(&fakeMappings{doneAt: 3}, 5*time.Second)
	var got exportResult
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	if rec.Code != http.StatusOK || got.DocURL != "doc" || got.FolderURL != exportstore.FolderURL("f1") {
		t.Errorf("finished elsewhere: %d %+v", rec.Code, got)
	}
	if rec := poll(&fakeMappings{}, 5*time.Millisecond); rec.Code != http.StatusAccepted {
		t.Errorf("still running elsewhere: %d, want 202", rec.Code)
	}
	if rec := poll(&fakeMappings{err: errors.New("db down")}, time.Second); rec.Code != http.StatusInternalServerError {
		t.Errorf("db error: %d, want 500", rec.Code)
	}
}

func TestExportedSince_NeverExported(t *testing.T) {
	since, _, err := exportedSince(context.Background(), &fakeMappings{err: exportstore.ErrNoMapping}, "t", "u")
	if err != nil || since != "" {
		t.Errorf("since = %q, err = %v; want empty and no error", since, err)
	}
}
