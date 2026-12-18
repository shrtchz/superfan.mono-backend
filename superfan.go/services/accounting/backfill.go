package accounting

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"gorm.io/gorm"
	"quiz.superfan.com/apis/models"
)

const ledgerEnsureAdvisoryLockID int64 = 0x4c454447454e

type EnsureJournalsResult struct {
	Backfilled int
	Removed    int
	Updated    int
}

// EnsureLedgerJournals idempotently posts journal lines for settled wallet
// transactions that are missing them and removes journal lines that no longer
// correspond to a valid balance movement (failed withdrawals, unused paired
// transfer rows).
func EnsureLedgerJournals(ctx context.Context, db *gorm.DB) (*EnsureJournalsResult, error) {
	if db == nil {
		return nil, errors.New("database is nil")
	}
	result := &EnsureJournalsResult{}
	err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var lockResult int
		_ = tx.Raw("SELECT 1 FROM pg_advisory_xact_lock(?)", ledgerEnsureAdvisoryLockID).Scan(&lockResult).Error
		return ensureLedgerJournalsTx(tx, result)
	})
	if err != nil {
		return result, err
	}
	return result, nil
}

func ensureLedgerJournalsTx(tx *gorm.DB, result *EnsureJournalsResult) error {
	var staleFailed []int
	if err := tx.Raw(`
		SELECT DISTINCT wt."id"
		FROM "WalletTransaction" wt
		JOIN "LedgerJournalLine" jl ON jl."transactionId" = wt."id"
		WHERE UPPER(COALESCE(wt."status", '')) IN ('FAILED', 'FAILURE', 'REVERSED', 'CANCELLED', 'CANCELED', 'DECLINED', 'EXPIRED')
	`).Scan(&staleFailed).Error; err != nil {
		return fmt.Errorf("find failed transaction journals: %w", err)
	}

	var staleIgnored []int
	if err := tx.Raw(`
		SELECT DISTINCT wt."id"
		FROM "WalletTransaction" wt
		JOIN "LedgerJournalLine" jl ON jl."transactionId" = wt."id"
		WHERE UPPER(COALESCE(wt."transactionType", '')) = 'TRANSFER'
		  AND UPPER(COALESCE(wt."type", '')) IN ('DEBIT', 'CREDIT')
	`).Scan(&staleIgnored).Error; err != nil {
		return fmt.Errorf("find ignored transfer journals: %w", err)
	}
	staleIDs := append(staleFailed, staleIgnored...)
	if len(staleIDs) > 0 {
		res := tx.Where(`"transactionId" IN ?`, staleIDs).Delete(&models.LedgerJournalLine{})
		if res.Error != nil {
			return fmt.Errorf("delete stale journal lines: %w", res.Error)
		}
		result.Removed = int(res.RowsAffected)
	}

	var candidates []models.WalletTransaction
	if err := tx.Raw(`
		SELECT wt.*
		FROM "WalletTransaction" wt
		WHERE wt."amount" > 0
		  AND UPPER(COALESCE(wt."status", '')) IN ('COMPLETED', 'SUCCESS', 'PAID', 'HELD', 'PENDING')
		  AND NOT EXISTS (
			SELECT 1 FROM "LedgerJournalLine" jl WHERE jl."transactionId" = wt."id"
		  )
		ORDER BY wt."id" ASC
	`).Scan(&candidates).Error; err != nil {
		return fmt.Errorf("find transactions missing journals: %w", err)
	}

	providerUpdates := map[string][]int{}
	accountUpdates := map[string][]int{}
	pendingLines := make([]models.LedgerJournalLine, 0, 1000)

	flushLines := func() error {
		if len(pendingLines) == 0 {
			return nil
		}
		if err := tx.CreateInBatches(&pendingLines, 500).Error; err != nil {
			return err
		}
		pendingLines = make([]models.LedgerJournalLine, 0, 1000)
		return nil
	}

	for i := range candidates {
		wTx := &candidates[i]
		if !IsJournalableTransaction(wTx) {
			continue
		}
		in := InferJournalInput(wTx)
		if in.Kind == "" {
			continue
		}
		cls := InferClassification(wTx, in)
		if strings.TrimSpace(txStr(wTx.Provider)) == "" && cls.Provider != "" {
			providerUpdates[cls.Provider] = append(providerUpdates[cls.Provider], wTx.ID)
		}
		if strings.TrimSpace(txStr(wTx.AccountType)) == "" && cls.AccountType != "" {
			accountUpdates[cls.AccountType] = append(accountUpdates[cls.AccountType], wTx.ID)
		}

		in.TransactionID = wTx.ID
		if in.TrxRef == "" && wTx.TrxRef != nil {
			in.TrxRef = strings.TrimSpace(*wTx.TrxRef)
		}
		if in.CreatedAt.IsZero() {
			in.CreatedAt = wTx.CreatedAt
		}
		lines, err := BuildJournalLines(in)
		if err != nil {
			return fmt.Errorf("build journal for transaction id=%d: %w", wTx.ID, err)
		}
		pendingLines = append(pendingLines, lines...)
		result.Backfilled++
		if len(pendingLines) >= 1000 {
			if err := flushLines(); err != nil {
				return fmt.Errorf("insert journal lines: %w", err)
			}
		}
	}
	if err := flushLines(); err != nil {
		return fmt.Errorf("insert journal lines: %w", err)
	}

	for provider, ids := range providerUpdates {
		if err := updateIDsInBatches(tx, "provider", provider, ids); err != nil {
			return err
		}
		result.Updated += len(ids)
	}
	for accountType, ids := range accountUpdates {
		if err := updateIDsInBatches(tx, "account_type", accountType, ids); err != nil {
			return err
		}
		result.Updated += len(ids)
	}
	return nil
}

func updateIDsInBatches(tx *gorm.DB, column, value string, ids []int) error {
	const chunkSize = 1000
	for start := 0; start < len(ids); start += chunkSize {
		end := start + chunkSize
		if end > len(ids) {
			end = len(ids)
		}
		if err := tx.Model(&models.WalletTransaction{}).
			Where(`"id" IN ?`, ids[start:end]).
			Update(column, value).Error; err != nil {
			return fmt.Errorf("update transaction %s metadata: %w", column, err)
		}
	}
	return nil
}
