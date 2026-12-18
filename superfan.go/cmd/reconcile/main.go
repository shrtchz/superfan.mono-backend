package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/joho/godotenv"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/services/accounting"
)

func main() {
	apply := flag.Bool("apply", false, "Apply additive LedgerJournalLine backfill and classify missing provider/account_type metadata")
	inspectSavings := flag.Bool("inspect-savings", false, "Inspect per-user Savings wallet vs Savings ledger net")
	flag.Parse()

	_ = godotenv.Load(".env")
	dsn := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if dsn == "" {
		log.Fatal("DATABASE_URL is not set in .env or environment")
	}

	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		log.Fatalf("failed to connect to database: %v", err)
	}

	// Ensure additive schema columns and LedgerJournalLine table exist.
	if err := db.AutoMigrate(&models.WalletTransaction{}, &models.LedgerJournalLine{}); err != nil {
		log.Fatalf("AutoMigrate failed: %v", err)
	}
	fmt.Println("[OK] AutoMigrate verified for WalletTransaction and LedgerJournalLine")

	// 1. Inspect Wallet balance consistency
	var walletStats struct {
		TotalWallets int64   `gorm:"column:total_wallets"`
		CheckingSum  float64 `gorm:"column:checking_sum"`
		SavingsSum   float64 `gorm:"column:savings_sum"`
	}
	db.Raw(`
		SELECT
			COUNT(*) AS total_wallets,
			COALESCE(SUM("checkingBalance"), 0) AS checking_sum,
			COALESCE(SUM("savingsBalance"), 0) AS savings_sum
		FROM "Wallet"
	`).Scan(&walletStats)

	fmt.Printf("Wallets: total=%d | checkingSum=%.2f | savingsSum=%.2f\n",

		walletStats.TotalWallets, walletStats.CheckingSum, walletStats.SavingsSum)

	// 2. Inspect WalletTransaction and LedgerJournalLine counts
	var txStats struct {
		TotalTx       int64 `gorm:"column:total_tx"`
		CompletedTx   int64 `gorm:"column:completed_tx"`
		JournaledTx   int64 `gorm:"column:journaled_tx"`
		TotalJournals int64 `gorm:"column:total_journals"`
		MissingProv   int64 `gorm:"column:missing_prov"`
		MissingAcct   int64 `gorm:"column:missing_acct"`
	}
	db.Raw(`
		SELECT
			(SELECT COUNT(*) FROM "WalletTransaction") AS total_tx,
			(SELECT COUNT(*) FROM "WalletTransaction" WHERE UPPER(COALESCE("status", '')) IN ('COMPLETED', 'SUCCESS', 'PAID')) AS completed_tx,
			(SELECT COUNT(DISTINCT "transactionId") FROM "LedgerJournalLine") AS journaled_tx,
			(SELECT COUNT(*) FROM "LedgerJournalLine") AS total_journals,
			(SELECT COUNT(*) FROM "WalletTransaction" WHERE COALESCE("provider", '') = '') AS missing_prov,
			(SELECT COUNT(*) FROM "WalletTransaction" WHERE COALESCE("account_type", '') = '') AS missing_acct
	`).Scan(&txStats)

	fmt.Printf("Transactions: total=%d completed=%d | journaledTx=%d journalLines=%d | missingProvider=%d missingAccountType=%d\n",
		txStats.TotalTx, txStats.CompletedTx, txStats.JournaledTx, txStats.TotalJournals, txStats.MissingProv, txStats.MissingAcct)

	// 3. Run current reconciliation
	ctx := context.Background()
	rec, err := accounting.ReconcileWalletsAndLedger(ctx, db)
	if err != nil {
		log.Fatalf("ReconcileWalletsAndLedger failed: %v", err)
	}
	fmt.Printf("Reconciliation BEFORE: debits=%.2f credits=%.2f diff=%.2f balanced=%v | checkingWallet=%.2f (ledger=%.2f diff=%.2f) | savingsWallet=%.2f (ledger=%.2f diff=%.2f) | reconciled=%v\n",
		rec.TotalDebits, rec.TotalCredits, rec.TrialBalanceDiff, rec.JournalBalanced,
		rec.WalletCheckingTotal, rec.LedgerCheckingLiab, rec.CheckingDiff,
		rec.WalletSavingsTotal, rec.LedgerSavingsLiab, rec.SavingsDiff, rec.IsReconciled)

	if *inspectSavings {
		var rows []struct {
			UserID         int     `gorm:"column:user_id"`
			SavingsBalance float64 `gorm:"column:savings_balance"`
			LedgerNet      float64 `gorm:"column:ledger_net"`
			Diff           float64 `gorm:"column:diff"`
		}
		db.Raw(`
			WITH ledger_by_user AS (
				SELECT wt."userId" AS user_id,
					COALESCE(SUM(l."credit" - l."debit"), 0) AS ledger_net
				FROM "LedgerJournalLine" l
				JOIN "WalletTransaction" wt ON wt."id" = l."transactionId"
				WHERE l."accountCode" = '2020'
				GROUP BY wt."userId"
			)
			SELECT w."userId" AS user_id,
				COALESCE(w."savingsBalance", 0) AS savings_balance,
				COALESCE(lu.ledger_net, 0) AS ledger_net,
				COALESCE(w."savingsBalance", 0) - COALESCE(lu.ledger_net, 0) AS diff
			FROM "Wallet" w
			LEFT JOIN ledger_by_user lu ON lu.user_id = w."userId"
			WHERE ABS(COALESCE(w."savingsBalance", 0) - COALESCE(lu.ledger_net, 0)) > 0.01
			ORDER BY ABS(COALESCE(w."savingsBalance", 0) - COALESCE(lu.ledger_net, 0)) DESC
		`).Scan(&rows)
		fmt.Printf("Savings drift users (%d):\n", len(rows))
		for _, r := range rows {
			fmt.Printf("  userId=%d savingsBalance=%.2f ledger2020Net=%.2f diff=%.2f\n", r.UserID, r.SavingsBalance, r.LedgerNet, r.Diff)
		}
		var txs []struct {
			ID          int     `gorm:"column:id"`
			UserID      int     `gorm:"column:userId"`
			Amount      float64 `gorm:"column:amount"`
			Type        string  `gorm:"column:type"`
			TrxType     string  `gorm:"column:transactionType"`
			AccountType string  `gorm:"column:account_type"`
			Status      string  `gorm:"column:status"`
			Desc        string  `gorm:"column:description"`
			TrxRef      string  `gorm:"column:trx_ref"`
		}
		db.Raw(`
			SELECT "id", "userId", "amount", COALESCE("type",'') AS "type", COALESCE("transactionType",'') AS "transactionType",
				COALESCE("account_type",'') AS "account_type", COALESCE("status",'') AS "status",
				COALESCE("description",'') AS "description", COALESCE("trx_ref",'') AS "trx_ref"
			FROM "WalletTransaction"
			WHERE "userId" IN (1, 4, 5)
			  AND (UPPER(COALESCE("type",'')) = 'TRANSFER' OR UPPER(COALESCE("transactionType",'')) = 'TRANSFER' OR LOWER(COALESCE("account_type",'')) IN ('savings', 'gold') OR UPPER(COALESCE("status",'')) NOT IN ('COMPLETED','SUCCESS','PAID'))
			ORDER BY "userId", "id"
		`).Scan(&txs)
		for _, t := range txs {
			fmt.Printf("    tx id=%d user=%d amt=%.2f type=%s trxType=%s acct=%s status=%s ref=%s desc=%s\n",
				t.ID, t.UserID, t.Amount, t.Type, t.TrxType, t.AccountType, t.Status, t.TrxRef, t.Desc)
		}
		return
	}

	if !*apply {
		fmt.Println("Dry-run complete. Re-run with --apply to backfill missing provider/account_type and LedgerJournalLine entries.")
		return
	}

	// 4. Rebuild journals inside a single atomic transaction
	err = db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec(`DELETE FROM "LedgerJournalLine"`).Error; err != nil {
			return err
		}
		result, err := accounting.EnsureLedgerJournals(ctx, tx)
		if err != nil {
			return err
		}
		fmt.Printf("[APPLY] Updated metadata on %d transactions; posted balanced journals for %d transactions (removed %d stale).\n",
			result.Updated, result.Backfilled, result.Removed)
		return nil
	})
	if err != nil {
		log.Fatalf("Apply failed (rolled back): %v", err)
	}

	recAfter, err := accounting.ReconcileWalletsAndLedger(ctx, db)
	if err != nil {
		log.Fatalf("ReconcileWalletsAndLedger after apply failed: %v", err)
	}
	fmt.Printf("Reconciliation AFTER: debits=%.2f credits=%.2f diff=%.2f balanced=%v | checkingWallet=%.2f (ledger=%.2f diff=%.2f) | savingsWallet=%.2f (ledger=%.2f diff=%.2f) | reconciled=%v\n",
		recAfter.TotalDebits, recAfter.TotalCredits, recAfter.TrialBalanceDiff, recAfter.JournalBalanced,
		recAfter.WalletCheckingTotal, recAfter.LedgerCheckingLiab, recAfter.CheckingDiff,
		recAfter.WalletSavingsTotal, recAfter.LedgerSavingsLiab, recAfter.SavingsDiff, recAfter.IsReconciled)
}
