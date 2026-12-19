package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/gmestre98/khiimori/backend/internal/exportstore"
	"github.com/gmestre98/khiimori/backend/internal/platform/httpx"
	platformlog "github.com/gmestre98/khiimori/backend/internal/platform/log"
)

// A photo-heavy trip takes longer to export than one HTTP request may last:
// Firebase Hosting, which fronts the API, gives up after 60 seconds, and Google
// alone can need that long to convert the document. So an export runs as a job
// detached from the request that started it. The POST waits a while for it, and
// answers 202 when it is still running; the client then long-polls with GET
// until it ends. Cloud Run only guarantees CPU while a request is in flight,
// which the long-polling also provides.
const (
	// exportWait is how long one request waits for the job. It leaves room under
	// the 60-second limit for a cold start.
	exportWait = 40 * time.Second
	// exportWriteGrace is the time left to write the response after the wait.
	exportWriteGrace = 15 * time.Second
	// exportJobTimeout bounds a whole export.
	exportJobTimeout = 5 * time.Minute
	// exportJobRetention keeps a finished job's outcome for the next poll.
	exportJobRetention = 10 * time.Minute
	// exportMappingPoll is how often a poll that reached an instance not running
	// the job checks the database for its result.
	exportMappingPoll = 2 * time.Second
)

// exportResult is the JSON body of a finished export.
type exportResult struct {
	DocURL     string `json:"doc_url"`
	FolderURL  string `json:"folder_url"`
	ExportedAt string `json:"exported_at"`
}

// exportJob is one run. since identifies it across instances: it is the
// last_exported_at the document had before the run ("" when never exported).
type exportJob struct {
	since   string
	options string
	done    chan struct{} // closed once result/err are set
	result  exportResult
	err     error
}

// exportJobs tracks this instance's export jobs, at most one current job per
// document.
type exportJobs struct {
	mu   sync.Mutex
	jobs map[string]*exportJob
}

func newExportJobs() *exportJobs {
	return &exportJobs{jobs: map[string]*exportJob{}}
}

// start runs an export for key, or joins the one already running with the same
// options. With different options it queues behind the running one, so two runs
// never write the same document at once. ctx supplies values (logger, request
// id) but not cancellation: the job outlives the request.
func (j *exportJobs) start(ctx context.Context, key, options, since string, run func(context.Context) (exportResult, error)) *exportJob {
	j.mu.Lock()
	defer j.mu.Unlock()

	prev := j.jobs[key]
	if prev != nil && !prev.finished() && prev.options == options {
		return prev
	}
	job := &exportJob{since: since, options: options, done: make(chan struct{})}
	j.jobs[key] = job

	ctx = context.WithoutCancel(ctx)
	go func() {
		if prev != nil {
			<-prev.done
		}
		runCtx, cancel := context.WithTimeout(ctx, exportJobTimeout)
		defer cancel()
		job.run(runCtx, run)
		time.AfterFunc(exportJobRetention, func() { j.forget(key, job) })
	}()
	return job
}

// run executes the export and records its outcome. The HTTP recovery middleware
// doesn't cover this goroutine, so a panic is turned into a failed export here
// instead of taking the whole service down.
func (job *exportJob) run(ctx context.Context, run func(context.Context) (exportResult, error)) {
	defer close(job.done)
	defer func() {
		if rec := recover(); rec != nil {
			platformlog.FromContext(ctx).Error("export: panic", "panic", rec)
			job.err = httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not export")
		}
	}()
	job.result, job.err = run(ctx)
}

func (job *exportJob) finished() bool {
	select {
	case <-job.done:
		return true
	default:
		return false
	}
}

// find returns the job for key started from the given since, or nil when this
// instance doesn't have it.
func (j *exportJobs) find(key, since string) *exportJob {
	j.mu.Lock()
	defer j.mu.Unlock()
	if job := j.jobs[key]; job != nil && job.since == since {
		return job
	}
	return nil
}

func (j *exportJobs) forget(key string, job *exportJob) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.jobs[key] == job {
		delete(j.jobs, key)
	}
}

// mappingGetter reads the export record of a document; both export stores
// satisfy it.
type mappingGetter interface {
	Get(ctx context.Context, tripID, userID string) (exportstore.Mapping, error)
}

// exportedSince returns the document's last_exported_at as the since token, and
// the mapping itself. A document never exported has the token "".
func exportedSince(ctx context.Context, store mappingGetter, tripID, userID string) (string, exportstore.Mapping, error) {
	m, err := store.Get(ctx, tripID, userID)
	if errors.Is(err, exportstore.ErrNoMapping) {
		return "", m, nil
	}
	if err != nil {
		return "", m, err
	}
	return m.LastExportedAt.UTC().Format(time.RFC3339Nano), m, nil
}

// extendWriteDeadline lifts the server-wide write timeout for an export request,
// which would otherwise cut the connection while it waits for the job.
func extendWriteDeadline(w http.ResponseWriter) {
	// Unsupported only for test recorders, which have no deadline to extend.
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(exportWait + exportWriteGrace))
}

// writeWhenDone waits up to wait for the job and writes its outcome, or 202 when
// it is still running.
func writeWhenDone(w http.ResponseWriter, r *http.Request, job *exportJob, wait time.Duration) {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-job.done:
		if job.err != nil {
			httpx.WriteError(w, r, job.err)
			return
		}
		writeExportJSON(w, http.StatusOK, job.result)
	case <-timer.C:
		writeExportRunning(w, job.since)
	case <-r.Context().Done(): // the client left; the job carries on
	}
}

// writeFromMapping serves a poll that reached an instance without the job (it
// runs on another one): the job is done once the stored export time moves on. A
// failure isn't visible from here, so the client gives up after its own limit.
func writeFromMapping(w http.ResponseWriter, r *http.Request, store mappingGetter, tripID, userID, since string, wait, every time.Duration) {
	deadline := time.Now().Add(wait)
	for {
		current, m, err := exportedSince(r.Context(), store, tripID, userID)
		if err != nil {
			if r.Context().Err() != nil {
				return
			}
			platformlog.FromContext(r.Context()).Error("export: read mapping", "err", err.Error())
			httpx.WriteError(w, r, httpx.NewAPIError(http.StatusInternalServerError, "server_error", "could not read the export"))
			return
		}
		if current != since {
			writeExportJSON(w, http.StatusOK, exportResult{
				DocURL:     m.DocURL,
				FolderURL:  exportstore.FolderURL(m.FolderID),
				ExportedAt: m.LastExportedAt.UTC().Format(time.RFC3339),
			})
			return
		}
		if time.Now().Add(every).After(deadline) {
			writeExportRunning(w, since)
			return
		}
		select {
		case <-time.After(every):
		case <-r.Context().Done():
			return
		}
	}
}

func writeExportRunning(w http.ResponseWriter, since string) {
	writeExportJSON(w, http.StatusAccepted, map[string]string{"status": "running", "since": since})
}

func writeExportJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
