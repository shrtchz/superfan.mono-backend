package accounting

import (
	"strings"
	"time"

	"quiz.superfan.com/apis/models"
)

func txStr(p *string) string {
	if p == nil {
		return ""
	}
	return strings.TrimSpace(*p)
}

func txRefOf(wTx *models.WalletTransaction) string {
	if wTx == nil {
		return ""
	}
	ref := txStr(wTx.TrxRef)
	if ref == "" {
		ref = txStr(wTx.Reference)
	}
	return ref
}

// InferGateway resolves the canonical gateway/provider for a wallet transaction,
// falling back to reference prefixes, payment methods and description text when
// the provider column was never populated.
func InferGateway(wTx *models.WalletTransaction) string {
	if wTx == nil {
		return ProviderInApp
	}
	if p := txStr(wTx.Provider); p != "" {
		return NormalizeProvider(p)
	}
	ref := strings.ToUpper(txRefOf(wTx))
	switch {
	case strings.HasPrefix(ref, "MNFY"):
		return "Monnify"
	case strings.HasPrefix(ref, "FLW"):
		return "Flutterwave"
	case strings.HasPrefix(ref, "BIT") || strings.HasPrefix(ref, "BTN"):
		return "Bitnob"
	case strings.HasPrefix(ref, "BACHS"):
		return "Bachs"
	}
	desc := strings.ToLower(txStr(wTx.Description))
	switch {
	case strings.Contains(desc, "flutterwave"):
		return "Flutterwave"
	case strings.Contains(desc, "bitnob"):
		return "Bitnob"
	case strings.Contains(desc, "bachs"):
		return "Bachs"
	case strings.Contains(desc, "monnify"):
		return "Monnify"
	}
	if strings.EqualFold(strings.TrimSpace(wTx.Currency), "USDC") || strings.EqualFold(strings.TrimSpace(wTx.Currency), "USDT") {
		return "Bitnob"
	}
	pm := strings.ToUpper(txStr(wTx.PaymentMethod))
	tt := strings.ToLower(txStr(wTx.TransactionType))
	if pm == "CRYPTO" || strings.Contains(tt, "crypto") || strings.Contains(desc, "stablecoin") {
		return "Bitnob"
	}
	if strings.TrimSpace(txStr(wTx.WalletAddress)) != "" {
		return "Bitnob"
	}
	switch pm {
	case "WALLET", "IN-APP", "INAPP":
		return ProviderInApp
	case "CARD", "ACCOUNT_TRANSFER", "BANKTRANSFER", "BANK_TRANSFER":
		return "Monnify"
	case "STABLE_COIN":
		return "Bitnob"
	}
	return ProviderInApp
}

// InferPurpose classifies the business purpose used to pick the revenue account.
func InferPurpose(wTx *models.WalletTransaction) string {
	if wTx == nil {
		return ""
	}
	tt := strings.ToUpper(txStr(wTx.TransactionType))
	desc := strings.ToLower(txStr(wTx.Description))
	switch {
	case strings.Contains(tt, "AD_REFUND") || strings.Contains(desc, "ad rejection refund") || strings.Contains(desc, "ad refund"):
		return "ad_refund"
	case strings.Contains(tt, "ADS") || strings.Contains(desc, "ad_campaign") || strings.Contains(desc, "ad_payment") || strings.Contains(desc, "ad campaign") || strings.Contains(desc, "ads"):
		return "ad_payment"
	case strings.Contains(tt, "SUB") || strings.Contains(desc, "subscription"):
		return "subscription_payment"
	case strings.Contains(tt, "SHOP") || strings.Contains(tt, "MERCH") || strings.Contains(desc, "shop") || strings.Contains(desc, "merch"):
		return "shop_payment"
	default:
		return strings.ToLower(tt)
	}
}

func looksLikeWithdrawal(wTx *models.WalletTransaction) bool {
	if wTx == nil {
		return false
	}
	tt := strings.ToUpper(txStr(wTx.TransactionType))
	tp := strings.ToUpper(txStr(wTx.Type))
	desc := strings.ToLower(txStr(wTx.Description))
	if tt == "WITHDRAWAL" || strings.Contains(tt, "WITHDRAW") {
		return true
	}
	return tp != "CREDIT" && strings.Contains(desc, "withdraw")
}

func looksLikeRewardCredit(wTx *models.WalletTransaction, tt, desc, ref string) bool {
	if strings.Contains(tt, "REWARD") || strings.Contains(tt, "BONUS") || txStr(wTx.RewardType) != "" {
		return true
	}
	ref = strings.ToUpper(ref)
	if strings.HasPrefix(ref, "QUIZ") || strings.HasPrefix(ref, "ADSREW") ||
		strings.HasPrefix(ref, "LIVEQUIZ") || strings.HasPrefix(ref, "REFERRAL") {
		return true
	}
	return strings.Contains(desc, "reward") ||
		strings.Contains(desc, "earning") ||
		strings.Contains(desc, "bonus") ||
		strings.Contains(desc, "consolation") ||
		strings.Contains(desc, "cashback") ||
		strings.Contains(desc, "referral") ||
		(strings.Contains(desc, "quiz") && !strings.Contains(desc, "entry"))
}

// IsIgnoredJournalTransaction reports records that must never produce journal
// lines. Nest's unused checking<->savings transfer helper writes paired
// DEBIT/CREDIT rows without moving wallet balances.
func IsIgnoredJournalTransaction(wTx *models.WalletTransaction) bool {
	if wTx == nil {
		return true
	}
	tt := strings.ToUpper(txStr(wTx.TransactionType))
	tp := strings.ToUpper(txStr(wTx.Type))
	return tt == "TRANSFER" && (tp == "DEBIT" || tp == "CREDIT")
}

// IsJournalableTransaction reports whether a wallet transaction represents a
// settled balance movement that must be reflected in the journal.
func IsJournalableTransaction(wTx *models.WalletTransaction) bool {
	if wTx == nil || wTx.Amount <= 0 || IsIgnoredJournalTransaction(wTx) {
		return false
	}
	status := strings.ToUpper(txStr(wTx.Status))
	switch status {
	case "COMPLETED", "SUCCESS", "PAID", "HELD":
		return true
	case "PENDING":
		return looksLikeWithdrawal(wTx)
	default:
		return false
	}
}

// InferJournalInput derives balanced double-entry journal instructions from a
// wallet transaction.
func InferJournalInput(wTx *models.WalletTransaction) JournalInput {
	if wTx == nil {
		return JournalInput{}
	}
	tt := strings.ToUpper(txStr(wTx.TransactionType))
	tp := strings.ToUpper(txStr(wTx.Type))
	desc := strings.ToLower(txStr(wTx.Description))
	ref := txRefOf(wTx)

	acctRaw := txStr(wTx.AccountType)
	acct := NormalizeWalletAccount(acctRaw)
	prov := InferGateway(wTx)
	purpose := InferPurpose(wTx)
	fee := 0.0
	if wTx.Fee != nil {
		fee = *wTx.Fee
	}
	createdAt := wTx.CreatedAt
	if createdAt.IsZero() {
		createdAt = time.Now()
	}

	var kind TxKind
	switch {
	case tt == "SETTLEMENT" || (tp == "CREDIT" && strings.Contains(desc, "settlement") && strings.EqualFold(acctRaw, AccountTypePlatform)):
		kind = KindSettlement
	case IsIgnoredJournalTransaction(wTx):
		return JournalInput{}
	case tt == "TRANSFER" || tp == "TRANSFER":
		kind = KindWalletTransfer
		prov = ProviderInApp
	case tt == "VERSUS_ESCROW_DEBIT":
		kind = KindEscrowHold
		prov = ProviderInApp
	case tt == "VERSUS_JACKPOT_PAYOUT" || (strings.Contains(tt, "VERSUS") && strings.Contains(tt, "JACKPOT")):
		kind = KindRewardCredit
		acct = AccountTypeSavings
		prov = ProviderInApp
	case strings.Contains(tt, "VERSUS"):
		kind = KindEscrowRelease
		prov = ProviderInApp
	case looksLikeWithdrawal(wTx) || (tp == "DEBIT" && strings.Contains(strings.ToLower(acctRaw), "crypto")):
		kind = KindWithdrawal
		if prov == ProviderInApp {
			prov = "Bitnob"
		}
	case tt == "AD_REFUND" || strings.Contains(tt, "REFUND") || strings.Contains(desc, "refund"):
		if tt == "AD_REFUND" || prov == ProviderInApp || tp == "CREDIT" {
			kind = KindWalletRefund
			prov = ProviderInApp
		} else {
			kind = KindExternalRefund
		}
	case tp == "CREDIT":
		if prov != ProviderInApp {
			kind = KindExternalDeposit
		} else {
			kind = KindRewardCredit
			if looksLikeRewardCredit(wTx, tt, desc, ref) || strings.EqualFold(acctRaw, AccountTypePlatform) || acct == AccountTypeSavings {
				acct = AccountTypeSavings
			}
			prov = ProviderInApp
		}
	default:
		if prov != ProviderInApp {
			kind = KindExternalPurchase
		} else {
			kind = KindWalletPurchase
			prov = ProviderInApp
		}
	}

	targetAcct := accountingOppositeAccount(acct)
	if kind != KindWalletTransfer {
		targetAcct = ""
	}

	return JournalInput{
		TransactionID: wTx.ID,
		TrxRef:        ref,
		Kind:          kind,
		Purpose:       purpose,
		Amount:        wTx.Amount,
		Fee:           fee,
		Currency:      wTx.Currency,
		Provider:      prov,
		WalletAccount: acct,
		TargetAccount: targetAcct,
		CreatedAt:     createdAt,
	}
}

func accountingOppositeAccount(acct string) string {
	if NormalizeWalletAccount(acct) == AccountTypeSavings {
		return AccountTypeChecking
	}
	return AccountTypeSavings
}

// InferClassification classifies a wallet transaction using its inferred journal input.
func InferClassification(wTx *models.WalletTransaction, in JournalInput) ClassificationResult {
	if wTx == nil {
		return ClassificationResult{}
	}
	return ClassifyTransaction(ClassificationInput{
		UserID:          wTx.UserID,
		UserDisplayName: wTx.ClientName,
		Kind:            in.Kind,
		WalletAccount:   in.WalletAccount,
		ExternalGateway: in.Provider,
	})
}
