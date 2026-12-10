package services

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"strings"
	"time"

	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/services/accounting"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var ErrBankProfileNotFound = errors.New("bank statement profile not found")

type BankProfileInput struct {
	Name         string                 `json:"name"`
	AccountCode  string                 `json:"accountCode"`
	AccountName  string                 `json:"accountName"`
	FileType     string                 `json:"fileType"`
	DateFormat   string                 `json:"dateFormat"`
	Columns      map[string]string      `json:"columns"`
	ReadingRules map[string]interface{} `json:"readingRules"`
	CreatedBy    string                 `json:"createdBy"`
}

type BankStatementLineInput struct {
	Reference   string  `json:"reference"`
	Date        string  `json:"date"`
	Description string  `json:"description"`
	MoneyIn     float64 `json:"moneyIn"`
	MoneyOut    float64 `json:"moneyOut"`
	Amount      float64 `json:"amount"`
	Currency    string  `json:"currency"`
	IsCharge    bool    `json:"isCharge"`
}

type BankStatementImportInput struct {
	ProfileID      *uint                    `json:"profileId"`
	AccountCode    string                   `json:"accountCode"`
	Source         string                   `json:"source"`
	FileName       string                   `json:"fileName"`
	OpeningBalance float64                  `json:"openingBalance"`
	ClosingBalance float64                  `json:"closingBalance"`
	ImportedBy     string                   `json:"importedBy"`
	Lines          []BankStatementLineInput `json:"lines"`
}

type BankStatementPreviewLine struct {
	Reference   string  `json:"reference"`
	Date        string  `json:"date"`
	Description string  `json:"description"`
	MoneyIn     float64 `json:"moneyIn"`
	MoneyOut    float64 `json:"moneyOut"`
	NetAmount   float64 `json:"netAmount"`
	Status      string  `json:"status"` // Matched | Bank charge | Exception | Already imported
	Reason      string  `json:"reason"`
}

type BankStatementPreviewResult struct {
	BalanceCheckPassed     bool                       `json:"balanceCheckPassed"`
	BalanceDifference      float64                    `json:"balanceDifference"`
	BalanceError           string                     `json:"balanceError,omitempty"`
	ContinuityChecked      bool                       `json:"continuityChecked"`
	ContinuityMatched      bool                       `json:"continuityMatched"`
	PreviousClosingBalance *float64                   `json:"previousClosingBalance,omitempty"`
	NewLinesCount          int                        `json:"newLinesCount"`
	SkippedDuplicatesCount int                        `json:"skippedDuplicatesCount"`
	BankChargesCount       int                        `json:"bankChargesCount"`
	BankChargesTotal       float64                    `json:"bankChargesTotal"`
	Lines                  []BankStatementPreviewLine `json:"lines"`
}

type BankStatementImportResult struct {
	Imported         int     `json:"imported"`
	Skipped          int     `json:"skipped"`
	Matched          int     `json:"matched"`
	Exceptions       int     `json:"exceptions"`
	BankChargesTotal float64 `json:"bankChargesTotal"`
	ApprovalID       *uint   `json:"approvalId,omitempty"`
}

type ProviderReportRowInput struct {
	Reference   string  `json:"reference"`
	Date        string  `json:"date"`
	Type        string  `json:"type"`
	ClientName  string  `json:"clientName"`
	Gross       float64 `json:"gross"`
	Fee         float64 `json:"fee"`
	Net         float64 `json:"net"`
	Currency    string  `json:"currency"`
	Status      string  `json:"status"`
	Description string  `json:"description"`
	IsReversed  bool    `json:"isReversed"`
}

type ProviderReportPullInput struct {
	Provider       string                   `json:"provider"`
	ReportDate     string                   `json:"reportDate"`
	PulledBy       string                   `json:"pulledBy"`
	DraftUnmatched bool                     `json:"draftUnmatched"`
	Preview        bool                     `json:"preview"`
	Rows           []ProviderReportRowInput `json:"rows"`
}

type ProviderReportCheckedLine struct {
	Reference   string  `json:"reference"`
	Type        string  `json:"type"`
	ClientName  string  `json:"clientName"`
	Gross       float64 `json:"gross"`
	Fee         float64 `json:"fee"`
	Net         float64 `json:"net"`
	Currency    string  `json:"currency"`
	Status      string  `json:"status"`
	MathValid   bool    `json:"mathValid"`
	FeeMatches  bool    `json:"feeMatches"`
	Result      string  `json:"result"` // Matched | Already imported | Exception | In transit | Reversed OK
	Reason      string  `json:"reason"`
	ApprovalID  *uint   `json:"approvalId,omitempty"`
	ApprovalRef string  `json:"approvalRef,omitempty"`
}

type ProviderReportPullResult struct {
	Provider            string                      `json:"provider"`
	ReportDate          string                      `json:"reportDate"`
	Imported            int                         `json:"imported"`
	NewLines            int                         `json:"newLines"`
	Skipped             int                         `json:"skipped"`
	Exceptions          int                         `json:"exceptions"`
	InTransit           int                         `json:"inTransit"`
	InTransitAmount     float64                     `json:"inTransitAmount"`
	ReversedCount       int                         `json:"reversedCount"`
	MathValidAll        bool                        `json:"mathValidAll"`
	MathErrors          int                         `json:"mathErrors"`
	DraftedApprovals    int                         `json:"draftedApprovals"`
	DraftedApprovalRefs []string                    `json:"draftedApprovalRefs,omitempty"`
	Lines               []ProviderReportCheckedLine `json:"lines"`
}

var canonicalReportProviders = []string{"Monnify", "Flutterwave", "Bitnob", "Bachs"}

func normalizeBankFileType(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "PDF":
		return "PDF"
	case "EXCEL", "XLSX", "XLS":
		return "Excel"
	default:
		return "CSV"
	}
}

func normalizeProviderName(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "monnify":
		return "Monnify", nil
	case "flutterwave":
		return "Flutterwave", nil
	case "bitnob":
		return "Bitnob", nil
	case "bachs":
		return "Bachs", nil
	default:
		return "", fmt.Errorf("%w: unsupported provider %q", ErrReconciliationInvalid, raw)
	}
}

func isBankChargeLine(line BankStatementLineInput) bool {
	if line.IsCharge {
		return true
	}
	desc := strings.ToLower(strings.TrimSpace(line.Description))
	for _, kw := range []string{"stamp duty", "sms charge", "sms alert", "bank charge", "cot ", "vat on cot", "maintenance fee"} {
		if strings.Contains(desc, kw) {
			return true
		}
	}
	return false
}

func (s *ledgerServiceImpl) ListBankProfiles(ctx context.Context) ([]models.BankStatementProfile, error) {
	if s.db == nil {
		return nil, errors.New("database not initialized")
	}

	var count int64
	if err := s.db.WithContext(ctx).Model(&models.BankStatementProfile{}).Count(&count).Error; err != nil {
		return nil, err
	}
	if count == 0 {
		defaultProfile := models.BankStatementProfile{
			Name:        "Current account PDF",
			AccountCode: accounting.AccountCodeCashBank,
			AccountName: "1010 Cash / Bank",
			FileType:    "PDF",
			DateFormat:  "DD-MMM-YYYY",
			Columns: map[string]string{
				"date":        "Trans date",
				"valueDate":   "Value date",
				"description": "Narration",
				"reference":   "Chq. no",
				"debit":       "Debit",
				"credit":      "Credit",
				"balance":     "Balance",
			},
			ReadingRules: map[string]interface{}{
				"openingBalanceRow": true,
				"joinWrappedLines":  true,
				"referenceSource":   "narration",
				"amountMode":        "separate_debit_credit",
			},
		}
		_ = s.db.WithContext(ctx).Create(&defaultProfile).Error
	}

	var profiles []models.BankStatementProfile
	if err := s.db.WithContext(ctx).Order("id ASC").Find(&profiles).Error; err != nil {
		return nil, err
	}
	return profiles, nil
}

func (s *ledgerServiceImpl) CreateBankProfile(ctx context.Context, input BankProfileInput) (*models.BankStatementProfile, error) {
	if s.db == nil {
		return nil, errors.New("database not initialized")
	}
	name := strings.TrimSpace(input.Name)
	if name == "" {
		return nil, fmt.Errorf("%w: profile name is required", ErrReconciliationInvalid)
	}
	accountCode := strings.TrimSpace(input.AccountCode)
	if accountCode == "" {
		accountCode = accounting.AccountCodeCashBank
	}
	accountName := strings.TrimSpace(input.AccountName)
	if accountName == "" {
		accountName = accountCode + " Cash / Bank"
	}
	dateFormat := strings.TrimSpace(input.DateFormat)
	if dateFormat == "" {
		dateFormat = "DD/MM/YYYY"
	}

	profile := models.BankStatementProfile{
		Name:         name,
		AccountCode:  accountCode,
		AccountName:  accountName,
		FileType:     normalizeBankFileType(input.FileType),
		DateFormat:   dateFormat,
		Columns:      input.Columns,
		ReadingRules: input.ReadingRules,
		CreatedBy:    optionalString(input.CreatedBy),
	}
	if err := s.db.WithContext(ctx).Create(&profile).Error; err != nil {
		return nil, err
	}
	return &profile, nil
}

func (s *ledgerServiceImpl) UpdateBankProfile(ctx context.Context, id uint, input BankProfileInput) (*models.BankStatementProfile, error) {
	if s.db == nil {
		return nil, errors.New("database not initialized")
	}
	var profile models.BankStatementProfile
	if err := s.db.WithContext(ctx).First(&profile, id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrBankProfileNotFound
		}
		return nil, err
	}
	if name := strings.TrimSpace(input.Name); name != "" {
		profile.Name = name
	}
	if code := strings.TrimSpace(input.AccountCode); code != "" {
		profile.AccountCode = code
	}
	if accName := strings.TrimSpace(input.AccountName); accName != "" {
		profile.AccountName = accName
	}
	if strings.TrimSpace(input.FileType) != "" {
		profile.FileType = normalizeBankFileType(input.FileType)
	}
	if df := strings.TrimSpace(input.DateFormat); df != "" {
		profile.DateFormat = df
	}
	if input.Columns != nil {
		profile.Columns = input.Columns
	}
	if input.ReadingRules != nil {
		profile.ReadingRules = input.ReadingRules
	}
	if err := s.db.WithContext(ctx).Save(&profile).Error; err != nil {
		return nil, err
	}
	return &profile, nil
}

func (s *ledgerServiceImpl) DeleteBankProfile(ctx context.Context, id uint) error {
	if s.db == nil {
		return errors.New("database not initialized")
	}
	res := s.db.WithContext(ctx).Delete(&models.BankStatementProfile{}, id)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrBankProfileNotFound
	}
	return nil
}

func (s *ledgerServiceImpl) existingStatementRefs(ctx context.Context, sourceType string) (map[string]bool, error) {
	var refs []string
	if err := s.db.WithContext(ctx).
		Model(&models.ReconciliationStatementRow{}).
		Where(`"sourceType" = ? AND "providerRef" IS NOT NULL`, sourceType).
		Pluck(`"providerRef"`, &refs).Error; err != nil {
		if isTableMissingError(err) {
			return map[string]bool{}, nil
		}
		return nil, err
	}
	out := make(map[string]bool, len(refs))
	for _, r := range refs {
		if norm := normalizeRef(r); norm != "" {
			out[norm] = true
		}
	}
	return out, nil
}

func (s *ledgerServiceImpl) existingLedgerRefs(ctx context.Context) (map[string]bool, error) {
	var refs []string
	if err := s.db.WithContext(ctx).
		Model(&models.WalletTransaction{}).
		Where(`"trx_ref" IS NOT NULL`).
		Pluck(`trx_ref`, &refs).Error; err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(refs))
	for _, r := range refs {
		if norm := normalizeRef(r); norm != "" {
			out[norm] = true
		}
	}
	return out, nil
}

func (s *ledgerServiceImpl) PreviewBankStatement(ctx context.Context, input BankStatementImportInput) (*BankStatementPreviewResult, error) {
	if s.db == nil {
		return nil, errors.New("database not initialized")
	}
	if len(input.Lines) == 0 {
		return nil, fmt.Errorf("%w: no bank statement lines supplied", ErrReconciliationInvalid)
	}

	var totalIn, totalOut float64
	for _, l := range input.Lines {
		inAmt, outAmt := l.MoneyIn, l.MoneyOut
		if inAmt == 0 && outAmt == 0 && l.Amount != 0 {
			if l.Amount > 0 {
				inAmt = l.Amount
			} else {
				outAmt = math.Abs(l.Amount)
			}
		}
		totalIn += inAmt
		totalOut += outAmt
	}

	expectedClosing := round2(input.OpeningBalance + totalIn - totalOut)
	balanceDiff := round2(input.ClosingBalance - expectedClosing)
	balancePassed := math.Abs(balanceDiff) <= 0.01

	res := &BankStatementPreviewResult{
		BalanceCheckPassed: balancePassed,
		BalanceDifference:  balanceDiff,
		Lines:              make([]BankStatementPreviewLine, 0, len(input.Lines)),
	}
	if !balancePassed {
		res.BalanceError = fmt.Sprintf("Opening (%.2f) + Money in (%.2f) - Money out (%.2f) = %.2f, does not match closing %.2f", input.OpeningBalance, totalIn, totalOut, expectedClosing, input.ClosingBalance)
	}

	if input.ProfileID != nil && *input.ProfileID > 0 {
		var profile models.BankStatementProfile
		if err := s.db.WithContext(ctx).First(&profile, *input.ProfileID).Error; err == nil && profile.LastClosingBalance != nil {
			res.ContinuityChecked = true
			res.PreviousClosingBalance = profile.LastClosingBalance
			res.ContinuityMatched = math.Abs(*profile.LastClosingBalance-input.OpeningBalance) <= 0.01
		}
	}

	existingBankRefs, err := s.existingStatementRefs(ctx, "bank")
	if err != nil {
		return nil, err
	}
	existingLedger, err := s.existingLedgerRefs(ctx)
	if err != nil {
		return nil, err
	}

	for i, l := range input.Lines {
		inAmt, outAmt := l.MoneyIn, l.MoneyOut
		if inAmt == 0 && outAmt == 0 && l.Amount != 0 {
			if l.Amount > 0 {
				inAmt = l.Amount
			} else {
				outAmt = math.Abs(l.Amount)
			}
		}
		netAmt := round2(inAmt - outAmt)
		ref := strings.TrimSpace(l.Reference)
		if ref == "" {
			ref = fmt.Sprintf("BNK-%s-%d", strings.ReplaceAll(strings.TrimSpace(l.Date), "/", ""), i+1)
		}

		status := "Exception"
		reason := "No matching journal entry; queued for review"
		if existingBankRefs[normalizeRef(ref)] {
			status = "Already imported"
			reason = "Duplicate reference already imported"
			res.SkippedDuplicatesCount++
		} else if isBankChargeLine(l) {
			status = "Bank charge"
			reason = "Drafted to 5020 Bank charges for approval"
			res.BankChargesCount++
			res.BankChargesTotal = round2(res.BankChargesTotal + math.Abs(netAmt))
			res.NewLinesCount++
		} else if existingLedger[normalizeRef(ref)] {
			status = "Matched"
			reason = "Matches journal / in-transit settlement"
			res.NewLinesCount++
		} else {
			res.NewLinesCount++
		}

		res.Lines = append(res.Lines, BankStatementPreviewLine{
			Reference:   ref,
			Date:        l.Date,
			Description: l.Description,
			MoneyIn:     round2(inAmt),
			MoneyOut:    round2(outAmt),
			NetAmount:   netAmt,
			Status:      status,
			Reason:      reason,
		})
	}

	return res, nil
}

func (s *ledgerServiceImpl) ImportBankStatement(ctx context.Context, input BankStatementImportInput) (*BankStatementImportResult, error) {
	preview, err := s.PreviewBankStatement(ctx, input)
	if err != nil {
		return nil, err
	}
	if !preview.BalanceCheckPassed {
		return nil, fmt.Errorf("%w: %s", ErrReconciliationInvalid, preview.BalanceError)
	}

	source := strings.TrimSpace(input.Source)
	if source == "" {
		source = "Bank statement"
	}
	accountCode := strings.TrimSpace(input.AccountCode)
	if accountCode == "" {
		accountCode = accounting.AccountCodeCashBank
	}

	now := time.Now().UTC()
	out := &BankStatementImportResult{
		Skipped:          preview.SkippedDuplicatesCount,
		BankChargesTotal: preview.BankChargesTotal,
	}

	var rowsToCreate []models.ReconciliationStatementRow
	for _, line := range preview.Lines {
		if line.Status == "Already imported" {
			continue
		}
		amt := math.Abs(line.NetAmount)
		if amt <= 0 {
			continue
		}
		if line.Status == "Matched" {
			out.Matched++
		} else if line.Status == "Exception" {
			out.Exceptions++
		}
		rowsToCreate = append(rowsToCreate, models.ReconciliationStatementRow{
			SourceType:    "bank",
			Source:        source,
			ProviderRef:   line.Reference,
			Amount:        amt,
			Currency:      "NGN",
			Status:        line.Status,
			StatementDate: parseStatementDate(line.Date),
			Description:   line.Description,
			ImportedBy:    optionalString(input.ImportedBy),
			CreatedAt:     now,
		})
	}

	if len(rowsToCreate) > 0 {
		if err := s.db.WithContext(ctx).Create(&rowsToCreate).Error; err != nil {
			return nil, err
		}
		out.Imported = len(rowsToCreate)
	}

	if preview.BankChargesTotal > 0 {
		bankDebit := preview.BankChargesTotal
		bankCredit := preview.BankChargesTotal
		approval, err := s.CreateLedgerApproval(CreateLedgerApprovalInput{
			Reference:   fmt.Sprintf("CHG-%d", now.UnixMilli()),
			Kind:        models.LedgerApprovalKindAdjustment,
			Description: fmt.Sprintf("Bank charges (%d lines) from %s", preview.BankChargesCount, source),
			ClientName:  source,
			AccountType: accounting.AccountTypePlatform,
			Currency:    "NGN",
			Reason:      "Bank charges drafted from bank statement import",
			RequestedBy: input.ImportedBy,
			Lines: []models.LedgerApprovalLine{
				{
					AccountCode:    "5020",
					AccountName:    "Bank charges",
					Classification: "Expense",
					Debit:          &bankDebit,
					Memo:           "Bank charges (stamp duty / SMS / COT)",
				},
				{
					AccountCode:    accountCode,
					AccountName:    "Cash / Bank",
					Classification: "Asset",
					Credit:         &bankCredit,
					Memo:           "Deducted on bank statement",
				},
			},
		})
		if err == nil && approval != nil {
			out.ApprovalID = &approval.ID
		}
	}

	if input.ProfileID != nil && *input.ProfileID > 0 {
		closing := round2(input.ClosingBalance)
		_ = s.db.WithContext(ctx).Model(&models.BankStatementProfile{}).
			Where("id = ?", *input.ProfileID).
			Updates(map[string]interface{}{
				"lastUsedAt":         now,
				"lastClosingBalance": closing,
			}).Error
	}

	return out, nil
}

func (s *ledgerServiceImpl) ListProviderReportStatuses(ctx context.Context) ([]models.ProviderReportPull, error) {
	if s.db == nil {
		return nil, errors.New("database not initialized")
	}

	seed := func() {
		for _, provider := range canonicalReportProviders {
			rec := models.ProviderReportPull{
				Provider:   provider,
				Schedule:   "02:00 UTC",
				LastStatus: "Ready",
			}
			_ = s.db.WithContext(ctx).Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "provider"}},
				DoNothing: true,
			}).Create(&rec).Error
		}
	}
	load := func() ([]models.ProviderReportPull, error) {
		var pulls []models.ProviderReportPull
		err := s.db.WithContext(ctx).Order("id ASC").Find(&pulls).Error
		return pulls, err
	}

	seed()
	pulls, err := load()
	if isTableMissingError(err) {
		if ensureErr := s.ensureLedgerSchema(); ensureErr == nil {
			seed()
			pulls, err = load()
		} else {
			log.Printf("[LEDGER] schema self-heal failed: %v", ensureErr)
		}
	}
	if isTableMissingError(err) {
		log.Printf("[LEDGER] provider report table unavailable, returning empty list: %v", err)
		return []models.ProviderReportPull{}, nil
	}
	if err != nil {
		return nil, err
	}
	return pulls, nil
}

func (s *ledgerServiceImpl) loadProviderSourceRows(ctx context.Context, provider string) ([]ProviderReportRowInput, error) {
	rows := make([]ProviderReportRowInput, 0, 64)

	var bankTransfers []models.BankTransfer
	if err := s.db.WithContext(ctx).
		Where(`UPPER(COALESCE(CAST("status" AS TEXT), '')) IN ?`, []string{"PAID", "SUCCESS", "COMPLETED", "FAILED", "PENDING"}).
		Order(`"createdAt" DESC`).
		Limit(200).
		Find(&bankTransfers).Error; err != nil && !isTableMissingError(err) {
		return nil, err
	}
	for _, bt := range bankTransfers {
		ref := firstNonEmpty(bt.TransactionReference, bt.PaymentReference)
		if ref == "" {
			continue
		}
		if p := providerFromReference(ref); p != "" && !strings.EqualFold(p, provider) {
			continue
		} else if p == "" && !strings.EqualFold(provider, "Monnify") {
			continue
		}
		paidAt := bt.RequestTime
		if bt.PaidAt != nil {
			paidAt = *bt.PaidAt
		} else if bt.CompletedAt != nil {
			paidAt = *bt.CompletedAt
		}
		gross := bt.Amount
		if gross <= 0 {
			gross = bt.TotalPayable
		}
		net := round2(gross - bt.Fee)
		rows = append(rows, ProviderReportRowInput{
			Reference:   ref,
			Date:        paidAt.UTC().Format("2006-01-02"),
			Type:        "Collection",
			ClientName:  strings.TrimSpace(bt.AccountName),
			Gross:       round2(gross),
			Fee:         round2(bt.Fee),
			Net:         net,
			Currency:    "NGN",
			Status:      bt.Status,
			Description: firstNonEmpty(bt.BankName, provider+" collection"),
			IsReversed:  strings.EqualFold(bt.Status, "FAILED"),
		})
	}

	var cardFundings []models.CardFunding
	if err := s.db.WithContext(ctx).Order(`"createdAt" DESC`).Limit(200).Find(&cardFundings).Error; err != nil && !isTableMissingError(err) {
		return nil, err
	}
	for _, cf := range cardFundings {
		if strings.TrimSpace(cf.Reference) == "" {
			continue
		}
		if !strings.EqualFold(providerFromReference(cf.Reference), provider) {
			continue
		}
		rows = append(rows, ProviderReportRowInput{
			Reference:   cf.Reference,
			Date:        cf.CreatedAt.UTC().Format("2006-01-02"),
			Type:        "Collection",
			ClientName:  "",
			Gross:       round2(cf.Amount),
			Fee:         0,
			Net:         round2(cf.Amount),
			Currency:    defaultCurrency(cf.Currency),
			Status:      cf.Status,
			Description: provider + " card funding",
			IsReversed:  strings.EqualFold(cf.Status, "FAILED"),
		})
	}

	var payouts []models.Payout
	if err := s.db.WithContext(ctx).Order(`"createdAt" DESC`).Limit(200).Find(&payouts).Error; err != nil && !isTableMissingError(err) {
		return nil, err
	}
	for _, p := range payouts {
		ref := firstNonEmpty(p.Reference, derefString(p.ProviderRef))
		if ref == "" {
			continue
		}
		prov := derefString(p.Provider)
		if prov == "" {
			prov = providerFromReference(ref)
		}
		if !strings.EqualFold(prov, provider) {
			continue
		}
		settled := p.CreatedAt
		if p.ProcessedAt != nil {
			settled = *p.ProcessedAt
		}
		rows = append(rows, ProviderReportRowInput{
			Reference:   ref,
			Date:        settled.UTC().Format("2006-01-02"),
			Type:        "Disbursement",
			ClientName:  "",
			Gross:       round2(p.Amount),
			Fee:         0,
			Net:         round2(p.Amount),
			Currency:    defaultCurrency(p.Currency),
			Status:      p.Status,
			Description: provider + " payout",
			IsReversed:  strings.EqualFold(p.Status, "FAILED"),
		})
	}

	return rows, nil
}

func (s *ledgerServiceImpl) PullProviderReport(ctx context.Context, input ProviderReportPullInput) (*ProviderReportPullResult, error) {
	if s.db == nil {
		return nil, errors.New("database not initialized")
	}
	provider, err := normalizeProviderName(input.Provider)
	if err != nil {
		return nil, err
	}

	sourceRows := input.Rows
	if len(sourceRows) == 0 {
		loaded, loadErr := s.loadProviderSourceRows(ctx, provider)
		if loadErr != nil {
			return nil, loadErr
		}
		sourceRows = loaded
	}

	existingProviderRefs, err := s.existingStatementRefs(ctx, "provider")
	if err != nil {
		return nil, err
	}
	existingLedger, err := s.existingLedgerRefs(ctx)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	reportDate := strings.TrimSpace(input.ReportDate)
	if reportDate == "" {
		reportDate = now.Format("2006-01-02")
	}

	res := &ProviderReportPullResult{
		Provider:     provider,
		ReportDate:   reportDate,
		MathValidAll: true,
		Lines:        make([]ProviderReportCheckedLine, 0, len(sourceRows)),
	}

	var toInsert []models.ReconciliationStatementRow
	for _, row := range sourceRows {
		ref := strings.TrimSpace(row.Reference)
		if ref == "" {
			continue
		}
		expectedNet := round2(row.Gross - row.Fee)
		mathValid := math.Abs(expectedNet-round2(row.Net)) <= 0.01
		if !mathValid {
			res.MathValidAll = false
			res.MathErrors++
		}

		lineType := strings.TrimSpace(row.Type)
		if lineType == "" {
			lineType = "Collection"
		}
		lineStatus := strings.TrimSpace(row.Status)
		if lineStatus == "" {
			lineStatus = "Successful"
		}

		checked := ProviderReportCheckedLine{
			Reference:  ref,
			Type:       lineType,
			ClientName: strings.TrimSpace(row.ClientName),
			Gross:      round2(row.Gross),
			Fee:        round2(row.Fee),
			Net:        round2(row.Net),
			Currency:   defaultCurrency(row.Currency),
			Status:     lineStatus,
			MathValid:  mathValid,
			FeeMatches: mathValid,
		}

		if existingProviderRefs[normalizeRef(ref)] {
			checked.Result = "Already imported"
			checked.Reason = "Already in Reconciliation. Skipped."
			res.Skipped++
			res.Lines = append(res.Lines, checked)
			continue
		}

		res.NewLines++
		statusLower := strings.ToLower(lineStatus)
		if isFailedStatus(statusLower) {
			if row.IsReversed {
				checked.Result = "Reversed OK"
				checked.Reason = "Failed payment already reversed in the journal"
				res.ReversedCount++
			} else {
				checked.Result = "Exception"
				checked.Reason = "Failed payment not reversed in journal"
				res.Exceptions++
			}
		} else if isPendingStatus(statusLower) || strings.Contains(statusLower, "transit") || strings.Contains(statusLower, "settlement") {
			checked.Result = "In transit"
			checked.Reason = "Settlement pending bank statement confirmation"
			res.InTransit++
			res.InTransitAmount = round2(res.InTransitAmount + round2(row.Net))
		} else if existingLedger[normalizeRef(ref)] {
			checked.Result = "Matched"
			checked.Reason = "Matched to journal by " + provider + " reference"
		} else {
			checked.Result = "Exception"
			checked.Reason = "No deposit in the journal for this reference"
			res.Exceptions++

			if !input.Preview && input.DraftUnmatched && row.Gross > 0 {
				debitAmt := round2(row.Gross)
				creditAmt := round2(row.Gross)
				approval, appErr := s.CreateLedgerApproval(CreateLedgerApprovalInput{
					Reference:   fmt.Sprintf("PRV-%s", ref),
					Kind:        models.LedgerApprovalKindCorrection,
					Description: fmt.Sprintf("Unrecorded %s deposit (%s)", provider, ref),
					ClientName:  strings.TrimSpace(row.ClientName),
					AccountType: accounting.AccountTypeChecking,
					Currency:    defaultCurrency(row.Currency),
					Reason:      fmt.Sprintf("Drafted from %s report pull: %s", provider, ref),
					RequestedBy: input.PulledBy,
					Lines: []models.LedgerApprovalLine{
						{
							AccountCode:    accounting.AccountCodeProviderClearing,
							AccountName:    provider + " Clearing",
							Classification: "Asset",
							Debit:          &debitAmt,
							Memo:           ref,
						},
						{
							AccountCode:    accounting.AccountCodeCheckingLiability,
							AccountName:    "Checking Account Liability",
							Classification: "Liability",
							Credit:         &creditAmt,
							Memo:           ref,
						},
					},
				})
				if appErr == nil && approval != nil {
					checked.ApprovalID = &approval.ID
					checked.ApprovalRef = approval.Reference
					res.DraftedApprovals++
					res.DraftedApprovalRefs = append(res.DraftedApprovalRefs, approval.Reference)
				}
			}
		}

		toInsert = append(toInsert, models.ReconciliationStatementRow{
			SourceType:    "provider",
			Source:        provider + " report",
			ProviderRef:   ref,
			Amount:        round2(row.Gross),
			Currency:      defaultCurrency(row.Currency),
			Status:        checked.Result,
			StatementDate: parseStatementDate(row.Date),
			Description:   strings.TrimSpace(row.Description),
			ImportedBy:    optionalString(input.PulledBy),
			CreatedAt:     now,
		})
		res.Lines = append(res.Lines, checked)
	}

	if input.Preview {
		return res, nil
	}

	if len(toInsert) > 0 {
		if err := s.db.WithContext(ctx).Create(&toInsert).Error; err != nil {
			return nil, err
		}
		res.Imported = len(toInsert)
	}

	pullRecord := models.ProviderReportPull{
		Provider:          provider,
		Schedule:          "02:00 UTC",
		LastPullAt:        &now,
		LastReportDate:    &reportDate,
		LastStatus:        "Pulled",
		LastImportedCount: res.Imported,
		LastPulledBy:      optionalString(input.PulledBy),
	}
	_ = s.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "provider"}},
		DoUpdates: clause.AssignmentColumns([]string{"lastPullAt", "lastReportDate", "lastStatus", "lastImportedCount", "lastPulledBy", "updatedAt"}),
	}).Create(&pullRecord).Error

	return res, nil
}
