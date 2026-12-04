package services

import (
	"context"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"
	"quiz.superfan.com/apis/utils"
)

// LedgerCheckStatus is returned by GET /admin/ledger/status.
type LedgerCheckStatus struct {
	Period              string  `json:"period"`
	LastCheckRunAt      *string `json:"lastCheckRunAt"`
	NextScheduledSyncAt string  `json:"nextScheduledSyncAt"`
	CheckStatus         string  `json:"checkStatus"`
	JobID               string  `json:"jobId,omitempty"`
	Message             string  `json:"message,omitempty"`
	IsReconciled        *bool   `json:"isReconciled,omitempty"`
}

type ledgerCheckOutcome struct {
	status  string
	runAt   time.Time
	message string
}

// LedgerCheckRunner triggers manual checks and reports status on top of the
// persisted LedgerReconciliationCheck row written by the reconciliation service.
type LedgerCheckRunner struct {
	service LedgerService

	mu           sync.Mutex
	runningJobID string
	lastOutcome  *ledgerCheckOutcome
}

func NewLedgerCheckRunner(service LedgerService) *LedgerCheckRunner {
	return &LedgerCheckRunner{service: service}
}

// Status reports the latest persisted check plus any in-flight manual run.
func (r *LedgerCheckRunner) Status(ctx context.Context) LedgerCheckStatus {
	now, err := lagosNow()
	if err != nil {
		now = time.Now()
	}

	r.mu.Lock()
	runningJobID := r.runningJobID
	outcome := r.lastOutcome
	r.mu.Unlock()

	status := "idle"
	message := ""
	var lastRunAt *time.Time

	report, err := r.service.GetLatestReconciliation(ctx)
	if err != nil {
		log.Printf("[LedgerCheck] failed to load latest reconciliation: %v", err)
	} else if report != nil {
		checkedAt := report.CheckedAt
		lastRunAt = &checkedAt
		status = "passed"
		message = "Wallets and ledger are reconciled."
		if !report.IsReconciled {
			status = "failed"
			message = "Ledger check found differences between wallets and ledger."
		}
	}

	if outcome != nil && (lastRunAt == nil || outcome.runAt.After(*lastRunAt)) {
		status = outcome.status
		message = outcome.message
		runAt := outcome.runAt
		lastRunAt = &runAt
	}

	if runningJobID != "" {
		status = "running"
	}

	result := LedgerCheckStatus{
		Period:              now.Format("01/2006"),
		NextScheduledSyncAt: nextLedgerReconciliationTime(now).In(lagosLocation()).Format(time.RFC3339),
		CheckStatus:         status,
		JobID:               runningJobID,
		Message:             message,
	}
	if lastRunAt != nil {
		formatted := lastRunAt.In(lagosLocation()).Format(time.RFC3339)
		result.LastCheckRunAt = &formatted
	}
	if status == "passed" || status == "failed" {
		reconciled := status == "passed"
		result.IsReconciled = &reconciled
	}
	return result
}

// StartManualCheck starts an asynchronous reconciliation check and returns its job id.
func (r *LedgerCheckRunner) StartManualCheck() (string, error) {
	r.mu.Lock()
	if r.runningJobID != "" {
		jobID := r.runningJobID
		r.mu.Unlock()
		return jobID, &utils.AppErrorWithData{
			Status:  http.StatusConflict,
			Code:    "CHECK_IN_PROGRESS",
			Message: "A ledger check is already running.",
			Data:    map[string]interface{}{"jobId": jobID, "checkStatus": "running"},
		}
	}
	jobID := uuid.NewString()
	r.runningJobID = jobID
	r.mu.Unlock()

	go r.run(jobID)
	return jobID, nil
}

func (r *LedgerCheckRunner) run(jobID string) {
	defer func() {
		r.mu.Lock()
		if r.runningJobID == jobID {
			r.runningJobID = ""
		}
		r.mu.Unlock()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()

	now, err := lagosNow()
	if err != nil {
		now = time.Now()
	}
	outcome := &ledgerCheckOutcome{runAt: now}

	report, err := r.service.GetReconciliation(ctx)
	switch {
	case err != nil:
		outcome.status = "failed"
		outcome.message = "Ledger check failed: " + err.Error()
		log.Printf("[LedgerCheck] job=%s failed: %v", jobID, err)
	case report != nil && report.IsReconciled:
		outcome.status = "passed"
		outcome.message = "Wallets and ledger are reconciled."
	case report != nil:
		outcome.status = "failed"
		outcome.message = "Ledger check found differences between wallets and ledger."
	default:
		outcome.status = "failed"
		outcome.message = "Ledger check returned no reconciliation report."
	}
	if report != nil {
		outcome.runAt = report.CheckedAt
	}

	r.mu.Lock()
	r.lastOutcome = outcome
	r.mu.Unlock()
}
