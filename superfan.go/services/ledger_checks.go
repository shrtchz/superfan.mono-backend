package services

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"
	"quiz.superfan.com/apis/utils"
)

const ledgerCheckStatusSettingKey = "ledgerCheckStatus"

type ledgerCheckRecord struct {
	JobID          string     `json:"jobId,omitempty"`
	Status         string     `json:"status"`
	Period         string     `json:"period,omitempty"`
	Message        string     `json:"message,omitempty"`
	LastCheckRunAt *time.Time `json:"lastCheckRunAt,omitempty"`
	CheckedAt      *time.Time `json:"checkedAt,omitempty"`
}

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

type LedgerCheckRunner struct {
	service LedgerService

	mu           sync.Mutex
	runningJobID string
}

func NewLedgerCheckRunner(service LedgerService) *LedgerCheckRunner {
	return &LedgerCheckRunner{service: service}
}

// Status reports the current check state plus the next scheduled 2:00 AM WAT sync.
func (r *LedgerCheckRunner) Status() LedgerCheckStatus {
	now, err := lagosNow()
	if err != nil {
		now = time.Now()
	}

	record := loadLedgerCheckRecord()

	r.mu.Lock()
	runningJobID := r.runningJobID
	r.mu.Unlock()

	status := record.Status
	jobID := record.JobID
	if runningJobID != "" {
		status = "running"
		jobID = runningJobID
	}
	if status == "" {
		status = "idle"
	}

	result := LedgerCheckStatus{
		Period:              now.Format("01/2006"),
		NextScheduledSyncAt: nextLedgerSyncAt(now).Format(time.RFC3339),
		CheckStatus:         status,
		JobID:               jobID,
		Message:             record.Message,
	}
	if record.LastCheckRunAt != nil {
		formatted := record.LastCheckRunAt.In(lagosLocation()).Format(time.RFC3339)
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

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	now, err := lagosNow()
	if err != nil {
		now = time.Now()
	}

	record := ledgerCheckRecord{
		JobID:          jobID,
		Status:         "failed",
		Period:         now.Format("01/2006"),
		LastCheckRunAt: &now,
	}

	report, err := r.service.GetReconciliation(ctx)
	switch {
	case err != nil:
		record.Message = "Ledger check failed: " + err.Error()
		log.Printf("[LedgerCheck] job=%s failed: %v", jobID, err)
	case report != nil && report.IsReconciled:
		checkedAt := report.CheckedAt
		record.Status = "passed"
		record.CheckedAt = &checkedAt
		record.Message = "Wallets and ledger are reconciled."
	default:
		if report != nil {
			checkedAt := report.CheckedAt
			record.CheckedAt = &checkedAt
		}
		record.Message = "Ledger check found differences between wallets and ledger."
	}

	saveLedgerCheckRecord(record)
}

// StartDailyScheduler runs the ledger check once per day at 2:00 AM WAT.
func (r *LedgerCheckRunner) StartDailyScheduler() {
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			r.runScheduledIfDue()
		}
	}()
}

func (r *LedgerCheckRunner) runScheduledIfDue() {
	now, err := lagosNow()
	if err != nil || now.Hour() < 2 {
		return
	}

	record := loadLedgerCheckRecord()
	if record.LastCheckRunAt != nil && sameLagosDay(*record.LastCheckRunAt, now) {
		return
	}

	if _, err := r.StartManualCheck(); err != nil {
		return
	}
}

func nextLedgerSyncAt(now time.Time) time.Time {
	next := time.Date(now.Year(), now.Month(), now.Day(), 2, 0, 0, 0, now.Location())
	if !next.After(now) {
		next = next.AddDate(0, 0, 1)
	}
	return next
}

func loadLedgerCheckRecord() ledgerCheckRecord {
	record := ledgerCheckRecord{Status: "idle"}
	if utils.DB == nil {
		return record
	}

	var row struct {
		Value string
	}
	if err := utils.DB.Raw(
		`SELECT "value" FROM "platform_settings" WHERE "key" = ? LIMIT 1`,
		ledgerCheckStatusSettingKey,
	).Scan(&row).Error; err != nil {
		log.Printf("[LedgerCheck] failed to load status record: %v", err)
		return record
	}
	if row.Value != "" {
		if err := json.Unmarshal([]byte(row.Value), &record); err != nil {
			log.Printf("[LedgerCheck] failed to decode status record: %v", err)
		}
	}
	if record.Status == "" {
		record.Status = "idle"
	}
	return record
}

func saveLedgerCheckRecord(record ledgerCheckRecord) {
	if utils.DB == nil {
		return
	}
	payload, err := json.Marshal(record)
	if err != nil {
		log.Printf("[LedgerCheck] failed to encode status record: %v", err)
		return
	}
	if err := utils.DB.Exec(
		`INSERT INTO platform_settings ("key", "value", "updated_at") VALUES (?, ?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = EXCLUDED."updated_at"`,
		ledgerCheckStatusSettingKey,
		string(payload),
		time.Now().UTC(),
	).Error; err != nil {
		log.Printf("[LedgerCheck] failed to save status record: %v", err)
	}
}
