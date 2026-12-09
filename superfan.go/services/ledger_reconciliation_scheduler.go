package services

import (
	"context"
	"log"
	"time"

	"quiz.superfan.com/apis/services/accounting"
)

const (
	ledgerReconciliationHourUTC              = 2
	ledgerReconciliationRetry                = time.Minute
	ledgerReconciliationTimeout              = 10 * time.Minute
	ledgerReconciliationAdvisoryLockID int64 = 0x4c4544474552
)

type scheduledLedgerReconciliation interface {
	GetLatestScheduledReconciliation(context.Context) (*accounting.ReconciliationReport, error)
	RunScheduledReconciliation(context.Context) (bool, error)
}

func nextLedgerReconciliationTime(now time.Time) time.Time {
	now = now.UTC()
	next := time.Date(now.Year(), now.Month(), now.Day(), ledgerReconciliationHourUTC, 0, 0, 0, time.UTC)
	if !next.After(now) {
		next = next.AddDate(0, 0, 1)
	}
	return next
}

func ledgerReconciliationDue(now time.Time, lastCheckedAt *time.Time) bool {
	now = now.UTC()
	scheduledAt := time.Date(now.Year(), now.Month(), now.Day(), ledgerReconciliationHourUTC, 0, 0, 0, time.UTC)
	return !now.Before(scheduledAt) && (lastCheckedAt == nil || lastCheckedAt.Before(scheduledAt))
}

func RunLedgerReconciliationScheduler(ctx context.Context, service scheduledLedgerReconciliation) {
	for ctx.Err() == nil {
		now := time.Now().UTC()
		lastReport, err := service.GetLatestScheduledReconciliation(ctx)
		if err != nil {
			log.Printf("[LEDGER_SCHEDULER] Failed to load last check: %v", err)
			if !waitForLedgerReconciliation(ctx, ledgerReconciliationRetry) {
				return
			}
			continue
		}

		var lastCheckedAt *time.Time
		if lastReport != nil {
			lastCheckedAt = &lastReport.CheckedAt
		}
		if !ledgerReconciliationDue(now, lastCheckedAt) {
			if !waitForLedgerReconciliation(ctx, nextLedgerReconciliationTime(now).Sub(now)) {
				return
			}
			continue
		}

		runCtx, cancel := context.WithTimeout(ctx, ledgerReconciliationTimeout)
		acquired, err := service.RunScheduledReconciliation(runCtx)
		cancel()
		if err != nil {
			log.Printf("[LEDGER_SCHEDULER] Scheduled check failed: %v", err)
			if !waitForLedgerReconciliation(ctx, ledgerReconciliationRetry) {
				return
			}
			continue
		}
		if acquired {
			log.Printf("[LEDGER_SCHEDULER] Scheduled ledger check completed")
			continue
		}

		log.Printf("[LEDGER_SCHEDULER] Another instance owns the scheduled ledger check")
		if !waitForLedgerReconciliation(ctx, ledgerReconciliationRetry) {
			return
		}
	}
}

func waitForLedgerReconciliation(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
