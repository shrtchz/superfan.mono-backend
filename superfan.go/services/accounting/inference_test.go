package accounting

import (
	"testing"
	"time"

	"quiz.superfan.com/apis/models"
)

func ptr(s string) *string { return &s }

func TestInferJournalInputForWalletFlows(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name        string
		wTx         models.WalletTransaction
		wantKind    TxKind
		wantAccount string
		wantProv    string
		wantPurpose string
		wantCredit  string // expected liability account credited, if any
		wantDebit   string // expected liability account debited, if any
	}{
		{
			name: "Nest savings reward without transaction type",
			wTx: models.WalletTransaction{
				Amount:      250,
				Type:        ptr("credit"),
				AccountType: ptr("savings"),
				Status:      ptr("SUCCESS"),
				Description: ptr("Test Quiz Earning"),
				CreatedAt:   now,
			},
			wantKind:    KindRewardCredit,
			wantAccount: AccountTypeSavings,
			wantProv:    ProviderInApp,
			wantCredit:  AccountCodeSavingsLiability,
		},
		{
			name: "Go quiz reward stored with Platform account type credits savings",
			wTx: models.WalletTransaction{
				Amount:          400,
				Type:            ptr("CREDIT"),
				TransactionType: ptr("Reward"),
				AccountType:     ptr("Platform"),
				Provider:        ptr("In-app"),
				RewardType:      ptr("quiz"),
				Status:          ptr("COMPLETED"),
				CreatedAt:       now,
			},
			wantKind:    KindRewardCredit,
			wantAccount: AccountTypeSavings,
			wantProv:    ProviderInApp,
			wantCredit:  AccountCodeSavingsLiability,
		},
		{
			name: "In-app checking credit is platform-funded wallet credit",
			wTx: models.WalletTransaction{
				Amount:      125,
				Type:        ptr("credit"),
				AccountType: ptr("checking"),
				Status:      ptr("SUCCESS"),
				CreatedAt:   now,
			},
			wantKind:    KindRewardCredit,
			wantAccount: AccountTypeChecking,
			wantProv:    ProviderInApp,
			wantCredit:  AccountCodeCheckingLiability,
		},
		{
			name: "Nest subscription debit",
			wTx: models.WalletTransaction{
				Amount:        1500,
				Type:          ptr("debit"),
				AccountType:   ptr("checking"),
				PaymentMethod: ptr("subscription"),
				Description:   ptr("Pro Subscription Payment"),
				Status:        ptr("SUCCESS"),
				CreatedAt:     now,
			},
			wantKind:    KindWalletPurchase,
			wantAccount: AccountTypeChecking,
			wantProv:    ProviderInApp,
			wantPurpose: "subscription_payment",
			wantDebit:   AccountCodeCheckingLiability,
		},
		{
			name: "Nest shop debit from savings",
			wTx: models.WalletTransaction{
				Amount:          800,
				Type:            ptr("DEBIT"),
				TransactionType: ptr("SHOP"),
				AccountType:     ptr("Savings"),
				Provider:        ptr("In-app"),
				PaymentMethod:   ptr("WALLET"),
				Status:          ptr("Completed"),
				CreatedAt:       now,
			},
			wantKind:    KindWalletPurchase,
			wantAccount: AccountTypeSavings,
			wantProv:    ProviderInApp,
			wantPurpose: "shop_payment",
			wantDebit:   AccountCodeSavingsLiability,
		},
		{
			name: "External card deposit",
			wTx: models.WalletTransaction{
				Amount:        5000,
				Type:          ptr("credit"),
				AccountType:   ptr("checking"),
				PaymentMethod: ptr("CARD"),
				Status:        ptr("SUCCESS"),
				TrxRef:        ptr("MNFY123"),
				CreatedAt:     now,
			},
			wantKind:    KindExternalDeposit,
			wantAccount: AccountTypeChecking,
			wantProv:    "Monnify",
			wantCredit:  AccountCodeCheckingLiability,
		},
		{
			name: "External direct purchase",
			wTx: models.WalletTransaction{
				Amount:          900,
				Type:            ptr("DEBIT"),
				TransactionType: ptr("ADS"),
				AccountType:     ptr("Platform"),
				Provider:        ptr("Monnify"),
				Status:          ptr("Completed"),
				CreatedAt:       now,
			},
			wantKind:    KindExternalPurchase,
			wantAccount: AccountTypeChecking,
			wantProv:    "Monnify",
			wantPurpose: "ad_payment",
		},
		{
			name: "Pending withdrawal is journalable",
			wTx: models.WalletTransaction{
				Amount:          3000,
				Type:            ptr("DEBIT"),
				TransactionType: ptr("WITHDRAWAL"),
				AccountType:     ptr("checking"),
				PaymentMethod:   ptr("bankTransfer"),
				Description:     ptr("Wallet withdrawal"),
				Status:          ptr("Pending"),
				CreatedAt:       now,
			},
			wantKind:    KindWithdrawal,
			wantAccount: AccountTypeChecking,
			wantProv:    "Monnify",
			wantDebit:   AccountCodeCheckingLiability,
		},
		{
			name: "Ad rejection wallet refund",
			wTx: models.WalletTransaction{
				Amount:          1000,
				Type:            ptr("CREDIT"),
				TransactionType: ptr("AD_REFUND"),
				AccountType:     ptr("Checking"),
				Provider:        ptr("In-app"),
				PaymentMethod:   ptr("WALLET"),
				Status:          ptr("Completed"),
				CreatedAt:       now,
			},
			wantKind:    KindWalletRefund,
			wantAccount: AccountTypeChecking,
			wantProv:    ProviderInApp,
			wantPurpose: "ad_refund",
			wantCredit:  AccountCodeCheckingLiability,
		},
		{
			name: "Gateway external refund",
			wTx: models.WalletTransaction{
				Amount:          500,
				Type:            ptr("DEBIT"),
				TransactionType: ptr("REFUND"),
				AccountType:     ptr("Platform"),
				Provider:        ptr("Monnify"),
				PaymentMethod:   ptr("REFUND"),
				Description:     ptr("Refund via Monnify (ad_payment)"),
				Status:          ptr("Completed"),
				CreatedAt:       now,
			},
			wantKind:    KindExternalRefund,
			wantAccount: AccountTypeChecking,
			wantProv:    "Monnify",
			wantPurpose: "ad_payment",
		},
		{
			name: "Stablecoin deposit is external Bitnob deposit",
			wTx: models.WalletTransaction{
				Amount:          50,
				Type:            ptr("credit"),
				TransactionType: ptr("crypto_deposit"),
				PaymentMethod:   ptr("crypto"),
				WalletAddress:   ptr("0xabc"),
				Description:     ptr("Deposit - Stablecoin"),
				Status:          ptr("SUCCESS"),
				CreatedAt:       now,
			},
			wantKind:    KindExternalDeposit,
			wantAccount: AccountTypeChecking,
			wantProv:    "Bitnob",
			wantCredit:  AccountCodeCheckingLiability,
		},
		{
			name: "Stablecoin withdrawal completion",
			wTx: models.WalletTransaction{
				Amount:        75,
				Type:          ptr("debit"),
				AccountType:   ptr("crypto_wallet"),
				WalletAddress: ptr("0xabc"),
				Status:        ptr("SUCCESS"),
				CreatedAt:     now,
			},
			wantKind:    KindWithdrawal,
			wantAccount: AccountTypeChecking,
			wantProv:    "Bitnob",
			wantDebit:   AccountCodeCheckingLiability,
		},
		{
			name: "Bachs bank transfer deposit uses Bachs clearing",
			wTx: models.WalletTransaction{
				Amount:        2500,
				Type:          ptr("credit"),
				AccountType:   ptr("checking"),
				PaymentMethod: ptr("bankTransfer"),
				Description:   ptr("Deposit - Bank Transfer (Bachs)"),
				Status:        ptr("SUCCESS"),
				CreatedAt:     now,
			},
			wantKind:    KindExternalDeposit,
			wantAccount: AccountTypeChecking,
			wantProv:    "Bachs",
			wantCredit:  AccountCodeCheckingLiability,
		},
		{
			name: "Versus escrow hold",
			wTx: models.WalletTransaction{
				Amount:          200,
				Type:            ptr("debit"),
				TransactionType: ptr("VERSUS_ESCROW_DEBIT"),
				AccountType:     ptr("checking"),
				PaymentMethod:   ptr("versus_escrow"),
				Status:          ptr("HELD"),
				CreatedAt:       now,
			},
			wantKind:    KindEscrowHold,
			wantAccount: AccountTypeChecking,
			wantProv:    ProviderInApp,
			wantDebit:   AccountCodeCheckingLiability,
		},
		{
			name: "Versus escrow refund",
			wTx: models.WalletTransaction{
				Amount:          200,
				Type:            ptr("credit"),
				TransactionType: ptr("VERSUS_DRAW_REFUND"),
				AccountType:     ptr("checking"),
				PaymentMethod:   ptr("versus_escrow"),
				Status:          ptr("SUCCESS"),
				CreatedAt:       now,
			},
			wantKind:    KindEscrowRelease,
			wantAccount: AccountTypeChecking,
			wantProv:    ProviderInApp,
			wantCredit:  AccountCodeCheckingLiability,
		},
		{
			name: "Versus app funded jackpot payout",
			wTx: models.WalletTransaction{
				Amount:          5000,
				Type:            ptr("credit"),
				TransactionType: ptr("VERSUS_JACKPOT_PAYOUT"),
				AccountType:     ptr("savings"),
				PaymentMethod:   ptr("versus_jackpot"),
				Status:          ptr("SUCCESS"),
				CreatedAt:       now,
			},
			wantKind:    KindRewardCredit,
			wantAccount: AccountTypeSavings,
			wantProv:    ProviderInApp,
			wantCredit:  AccountCodeSavingsLiability,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := InferJournalInput(&tc.wTx)
			if in.Kind != tc.wantKind {
				t.Fatalf("kind = %s, want %s", in.Kind, tc.wantKind)
			}
			if tc.wantAccount != "" && in.WalletAccount != tc.wantAccount {
				t.Fatalf("wallet account = %s, want %s", in.WalletAccount, tc.wantAccount)
			}
			if tc.wantProv != "" && in.Provider != tc.wantProv {
				t.Fatalf("provider = %s, want %s", in.Provider, tc.wantProv)
			}
			if tc.wantPurpose != "" && in.Purpose != tc.wantPurpose {
				t.Fatalf("purpose = %s, want %s", in.Purpose, tc.wantPurpose)
			}
			lines, err := BuildJournalLines(in)
			if err != nil {
				t.Fatalf("BuildJournalLines: %v", err)
			}
			if tc.wantCredit != "" {
				line, ok := findLine(lines, tc.wantCredit)
				if !ok || line.Credit != in.Amount {
					t.Fatalf("expected credit %.2f to %s, lines=%+v", in.Amount, tc.wantCredit, lines)
				}
			}
			if tc.wantDebit != "" {
				line, ok := findLine(lines, tc.wantDebit)
				if !ok || line.Debit != in.Amount {
					t.Fatalf("expected debit %.2f to %s, lines=%+v", in.Amount, tc.wantDebit, lines)
				}
			}
		})
	}
}

func TestJournalableStatusAndIgnoredTransfers(t *testing.T) {
	now := time.Now()
	pendingWithdrawal := models.WalletTransaction{
		Amount: 100, Type: ptr("DEBIT"), TransactionType: ptr("WITHDRAWAL"),
		Status: ptr("Pending"), CreatedAt: now,
	}
	if !IsJournalableTransaction(&pendingWithdrawal) {
		t.Fatal("pending withdrawal should be journalable")
	}

	pendingDeposit := models.WalletTransaction{
		Amount: 100, Type: ptr("CREDIT"), TransactionType: ptr("Deposit"),
		Status: ptr("Pending"), CreatedAt: now,
	}
	if IsJournalableTransaction(&pendingDeposit) {
		t.Fatal("pending deposit should not be journalable")
	}

	failedWithdrawal := pendingWithdrawal
	failedWithdrawal.Status = ptr("Failed")
	if IsJournalableTransaction(&failedWithdrawal) {
		t.Fatal("failed withdrawal should not be journalable")
	}

	pairedLeg := models.WalletTransaction{
		Amount: 100, Type: ptr("DEBIT"), TransactionType: ptr("TRANSFER"),
		Status: ptr("SUCCESS"), CreatedAt: now,
	}
	if IsJournalableTransaction(&pairedLeg) {
		t.Fatal("paired Nest transfer legs must be ignored")
	}
	if in := InferJournalInput(&pairedLeg); in.Kind != "" {
		t.Fatalf("expected empty journal input for ignored transfer, got %s", in.Kind)
	}

	singleTransfer := models.WalletTransaction{
		Amount: 100, Type: ptr("TRANSFER"), TransactionType: ptr("Transfer"),
		AccountType: ptr("Checking"), Status: ptr("Completed"), CreatedAt: now,
	}
	if !IsJournalableTransaction(&singleTransfer) || InferJournalInput(&singleTransfer).Kind != KindWalletTransfer {
		t.Fatal("single-row wallet transfer should map to wallet_transfer")
	}
}
