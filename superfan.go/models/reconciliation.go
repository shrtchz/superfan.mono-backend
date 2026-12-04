package models

import "time"

// ReconciliationStatementRow is a row imported from a provider settlement
// report or a bank statement CSV. Provider-side records (BankTransfer,
// CardFunding, Payout) are derived on the fly instead of being stored here.
type ReconciliationStatementRow struct {
	ID            uint       `gorm:"column:id;primaryKey" json:"id"`
	SourceType    string     `gorm:"column:sourceType;index" json:"sourceType"`
	Source        string     `gorm:"column:source" json:"source"`
	ProviderRef   string     `gorm:"column:providerRef;index" json:"providerRef"`
	Amount        float64    `gorm:"column:amount" json:"amount"`
	Currency      string     `gorm:"column:currency;default:NGN" json:"currency"`
	Status        string     `gorm:"column:status" json:"status"`
	StatementDate *time.Time `gorm:"column:statementDate" json:"statementDate"`
	Description   string     `gorm:"column:description" json:"description"`
	ImportedBy    *string    `gorm:"column:importedBy" json:"importedBy"`
	CreatedAt     time.Time  `gorm:"column:createdAt" json:"createdAt"`
}

func (ReconciliationStatementRow) TableName() string {
	return "ReconciliationStatementRow"
}

// ReconciliationResolution records that an admin has reviewed a reconciliation
// row. RowKey is stable per row ("bank_transfer:12", "statement:34", ...),
// including rows derived on the fly that have no table of their own.
type ReconciliationResolution struct {
	ID         uint      `gorm:"column:id;primaryKey" json:"id"`
	RowKey     string    `gorm:"column:rowKey;uniqueIndex" json:"rowKey"`
	Note       *string   `gorm:"column:note" json:"note"`
	ResolvedBy *string   `gorm:"column:resolvedBy" json:"resolvedBy"`
	ResolvedAt time.Time `gorm:"column:resolvedAt" json:"resolvedAt"`
	CreatedAt  time.Time `gorm:"column:createdAt" json:"createdAt"`
}

func (ReconciliationResolution) TableName() string {
	return "ReconciliationResolution"
}

// BankStatementProfile stores a saved bank statement layout (columns + reading rules)
// so future PDF/CSV/Excel uploads in the same format map automatically.
type BankStatementProfile struct {
	ID                 uint                   `gorm:"column:id;primaryKey;autoIncrement" json:"id"`
	Name               string                 `gorm:"column:name;not null" json:"name"`
	AccountCode        string                 `gorm:"column:accountCode;default:1010" json:"accountCode"`
	AccountName        string                 `gorm:"column:accountName;default:1010 Cash / Bank" json:"accountName"`
	FileType           string                 `gorm:"column:fileType;default:CSV" json:"fileType"`
	DateFormat         string                 `gorm:"column:dateFormat;default:DD/MM/YYYY" json:"dateFormat"`
	Columns            map[string]string      `gorm:"column:columns;type:jsonb;serializer:json" json:"columns"`
	ReadingRules       map[string]interface{} `gorm:"column:readingRules;type:jsonb;serializer:json" json:"readingRules"`
	LastClosingBalance *float64               `gorm:"column:lastClosingBalance" json:"lastClosingBalance"`
	LastUsedAt         *time.Time             `gorm:"column:lastUsedAt" json:"lastUsedAt"`
	CreatedBy          *string                `gorm:"column:createdBy" json:"createdBy"`
	CreatedAt          time.Time              `gorm:"column:createdAt" json:"createdAt"`
	UpdatedAt          time.Time              `gorm:"column:updatedAt" json:"updatedAt"`
}

func (BankStatementProfile) TableName() string {
	return "BankStatementProfile"
}

// ProviderReportPull tracks nightly (2:00 AM) and manual settlement report pulls per provider.
type ProviderReportPull struct {
	ID                uint       `gorm:"column:id;primaryKey;autoIncrement" json:"id"`
	Provider          string     `gorm:"column:provider;uniqueIndex" json:"provider"`
	Schedule          string     `gorm:"column:schedule;default:02:00 UTC" json:"schedule"`
	LastPullAt        *time.Time `gorm:"column:lastPullAt" json:"lastPullAt"`
	LastReportDate    *string    `gorm:"column:lastReportDate" json:"lastReportDate"`
	LastStatus        string     `gorm:"column:lastStatus;default:Ready" json:"lastStatus"`
	LastImportedCount int        `gorm:"column:lastImportedCount;default:0" json:"lastImportedCount"`
	LastPulledBy      *string    `gorm:"column:lastPulledBy" json:"lastPulledBy"`
	CreatedAt         time.Time  `gorm:"column:createdAt" json:"createdAt"`
	UpdatedAt         time.Time  `gorm:"column:updatedAt" json:"updatedAt"`
}

func (ProviderReportPull) TableName() string {
	return "ProviderReportPull"
}

// LedgerReconciliationCheck stores the latest wallet-to-ledger check result.
type LedgerReconciliationCheck struct {
	CheckKey            string    `gorm:"column:checkKey;primaryKey" json:"checkKey"`
	TotalDebits         float64   `gorm:"column:totalDebits" json:"totalDebits"`
	TotalCredits        float64   `gorm:"column:totalCredits" json:"totalCredits"`
	TrialBalanceDiff    float64   `gorm:"column:trialBalanceDiff" json:"trialBalanceDiff"`
	JournalBalanced     bool      `gorm:"column:journalBalanced" json:"journalBalanced"`
	WalletCheckingTotal float64   `gorm:"column:walletCheckingTotal" json:"walletCheckingTotal"`
	LedgerCheckingLiab  float64   `gorm:"column:ledgerCheckingLiab" json:"ledgerCheckingLiab"`
	CheckingDiff        float64   `gorm:"column:checkingDiff" json:"checkingDiff"`
	WalletSavingsTotal  float64   `gorm:"column:walletSavingsTotal" json:"walletSavingsTotal"`
	LedgerSavingsLiab   float64   `gorm:"column:ledgerSavingsLiab" json:"ledgerSavingsLiab"`
	SavingsDiff         float64   `gorm:"column:savingsDiff" json:"savingsDiff"`
	IsReconciled        bool      `gorm:"column:isReconciled" json:"isReconciled"`
	CheckedAt           time.Time `gorm:"column:checkedAt;not null" json:"checkedAt"`
	UpdatedAt           time.Time `gorm:"column:updatedAt" json:"updatedAt"`
}

func (LedgerReconciliationCheck) TableName() string {
	return "LedgerReconciliationCheck"
}
