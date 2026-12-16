package services

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/lucsky/cuid"
	"gorm.io/gorm"
	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/utils"
)

const (
	sessionModeRandom = "random"
	sessionModeCustom = "custom"

	freeDailyQuizLimit = 5
)

// QuizSessionV2Service orchestrates v2 quiz session lifecycle.
type QuizSessionV2Service struct {
	quizService QuizService
}

func NewQuizSessionV2Service(quizService QuizService) *QuizSessionV2Service {
	return &QuizSessionV2Service{quizService: quizService}
}

// CreateSession resolves an active session or creates a new one for POST /v2/quiz/sessions.
func (s *QuizSessionV2Service) CreateSession(req models.CreateSessionV2Request) (*models.CreateSessionV2Result, error) {
	if utils.DB == nil {
		return nil, utils.NewAppError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "postgres is not configured")
	}

	if _, err := s.loadUser(req.UserID); err != nil {
		return nil, err
	}

	active, err := loadIncompleteSession(req.UserID)
	if err != nil {
		return nil, err
	}

	if active != nil && !req.ReplaceExisting {
		if shouldReplaceUnstartedSession(active, req) {
			if err := deleteIncompleteSession(active.record.ID, req.UserID); err != nil {
				return nil, err
			}
			return s.createNewSession(req)
		}

		if active.expired {
			session := mapOngoingQuizToSessionV2(active.record, true)
			return &models.CreateSessionV2Result{
				Session:        session,
				HasOngoingQuiz: true,
				Created:        false,
			}, nil
		}

		// If the session has not started yet and the user reached their daily limit,
		// enforce the daily limit so unstarted sessions don't bypass the non-pro limit.
		if !sessionHasStarted(active.record) {
			user, userErr := s.loadUser(req.UserID)
			if userErr == nil && user != nil {
				if limitErr := s.guardDailyLimit(user); limitErr != nil {
					preview, previewErr := s.buildPreviewSession(req, user)
					if previewErr != nil {
						return nil, limitErr
					}
					return nil, utils.NewAppErrorWithData(
						http.StatusTooManyRequests,
						"DAILY_LIMIT_REACHED",
						"Daily quiz limit reached. Upgrade your plan to get more tests.",
						map[string]interface{}{
							"previewSession": preview,
						},
					)
				}
			}
		}

		// Preserve the existing active session (ready or in-progress) so questions
		// are not swapped or deleted unexpectedly when beginning or refreshing.
		session := mapOngoingQuizToSessionV2(active.record, false)
		return &models.CreateSessionV2Result{
			Session:        session,
			HasOngoingQuiz: sessionHasStarted(active.record),
			Created:        false,
		}, nil
	}

	if active != nil && req.ReplaceExisting {
		if err := deleteIncompleteSession(active.record.ID, req.UserID); err != nil {
			return nil, err
		}
	}

	return s.createNewSession(req)
}

// GetSession returns a session by id for GET /v2/quiz/sessions/:sessionId.
func (s *QuizSessionV2Service) GetSession(sessionID string, userID int) (*models.SessionV2, error) {
	if utils.DB == nil {
		return nil, utils.NewAppError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "postgres is not configured")
	}

	if strings.TrimSpace(sessionID) == "" {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_REQUEST", "sessionId is required")
	}

	if _, err := s.loadUser(userID); err != nil {
		return nil, err
	}

	lookup, err := loadSessionByID(sessionID, userID, false)
	if err != nil {
		return nil, err
	}

	session := mapOngoingQuizToSessionV2(lookup.record, lookup.expired)
	return &session, nil
}

// BeginSession starts the session timer and marks it in progress for PATCH /v2/quiz/sessions/:sessionId/begin.
// Any session (custom or random) can begin, and already-started sessions return idempotently.
func (s *QuizSessionV2Service) BeginSession(sessionID string, userID int) (*models.SessionV2, error) {
	if utils.DB == nil {
		return nil, utils.NewAppError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "postgres is not configured")
	}

	if strings.TrimSpace(sessionID) == "" {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_REQUEST", "sessionId is required")
	}

	user, err := s.loadUser(userID)
	if err != nil {
		return nil, err
	}

	lookup, err := loadSessionByID(sessionID, userID, false)
	if err != nil {
		return nil, err
	}

	record := lookup.record
	if lookup.expired {
		return nil, utils.NewAppError(http.StatusGone, "SESSION_EXPIRED", "Quiz session has expired.")
	}

	// Idempotent return if session is already in progress
	if record.QuizAttempt != nil && record.QuizAttempt.IsStarted {
		session := mapOngoingQuizToSessionV2(record, false)
		return &session, nil
	}
	if record.StartedAt != nil {
		session := mapOngoingQuizToSessionV2(record, false)
		return &session, nil
	}

	if err := s.guardDailyLimit(user); err != nil {
		return nil, err
	}

	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	var expiresAt *time.Time
	if record.TotalTime != nil && *record.TotalTime > 0 {
		expiry := now.Add(time.Duration(*record.TotalTime) * time.Minute)
		expiresAt = &expiry
	}

	timeRemaining := 0
	if record.TotalTime != nil {
		timeRemaining = *record.TotalTime
	}

	if err := utils.DB.Transaction(func(tx *gorm.DB) error {
		var attempt models.QuizAttempt
		attemptErr := tx.Where(`"quizId" = ? AND "userId" = ?`, sessionID, userID).First(&attempt).Error
		if errors.Is(attemptErr, gorm.ErrRecordNotFound) {
			newAttempt := models.QuizAttempt{
				UserID:      userID,
				QuizID:      sessionID,
				IsStarted:   true,
				IsCompleted: false,
				StartedAt:   &now,
				ExpiresAt:   expiresAt,
			}
			if err := tx.Create(&newAttempt).Error; err != nil {
				return fmt.Errorf("create quiz attempt: %w", err)
			}
		} else if attemptErr != nil {
			return fmt.Errorf("find quiz attempt: %w", attemptErr)
		} else {
			if err := tx.Model(&models.QuizAttempt{}).
				Where(`"quizId" = ? AND "userId" = ?`, sessionID, userID).
				Updates(map[string]interface{}{
					"isStarted": true,
					"startedAt": now,
					"expiresAt": expiresAt,
				}).Error; err != nil {
				return fmt.Errorf("update quiz attempt: %w", err)
			}
		}

		if err := tx.Model(&models.OngoingQuiz{}).
			Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, userID, false).
			Updates(map[string]interface{}{
				"startedAt":     now,
				"expiresAt":     expiresAt,
				"timeRemaining": timeRemaining,
				"updatedAt":     now,
			}).Error; err != nil {
			return fmt.Errorf("update ongoing quiz: %w", err)
		}

		return nil
	}); err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to begin quiz session")
	}

	updated, err := loadSessionByID(sessionID, userID, false)
	if err != nil {
		return nil, err
	}

	session := mapOngoingQuizToSessionV2(updated.record, false)
	return &session, nil
}

func (s *QuizSessionV2Service) createNewSession(req models.CreateSessionV2Request) (*models.CreateSessionV2Result, error) {
	user, err := s.loadUser(req.UserID)
	if err != nil {
		return nil, err
	}

	if err := s.guardDailyLimit(user); err != nil {
		preview, previewErr := s.buildPreviewSession(req, user)
		if previewErr != nil {
			return nil, err
		}
		return nil, utils.NewAppErrorWithData(
			http.StatusTooManyRequests,
			"DAILY_LIMIT_REACHED",
			"Daily quiz limit reached. Upgrade your plan to get more tests.",
			map[string]interface{}{
				"previewSession": preview,
			},
		)
	}

	resolved, err := s.resolvePreferences(user, req.Preferences)
	if err != nil {
		return nil, err
	}

	excludeIDs := s.getRecentUserQuestionIDs(req.UserID)
	pack, err := s.quizService.GetQuizByPreferencesWithExclusions(
		resolved.language,
		resolved.subject,
		resolved.level,
		resolved.questionPreference,
		resolved.timePreference,
		excludeIDs,
	)
	if err != nil {
		return mapQuizPackError(err)
	}

	quizzes, totalQuestions, totalEarning, totalTimeMinutes, err := extractQuizPack(pack)
	if err != nil {
		return nil, err
	}

	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	isRandom := false
	questionsJSON, err := json.Marshal(quizzes)
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to serialize quiz questions")
	}

	_, amountInUSDC, amountInUSDT := computeSessionEarnings(totalEarning)

	var startedAt *time.Time
	var expiresAt *time.Time
	var sessionTotalTime *int

	if resolved.timefree {
		sessionTotalTime = nil
	} else {
		minutes := totalTimeMinutes
		sessionTotalTime = &minutes
	}

	// For both random and custom sessions, startedAt and expiresAt remain nil
	// until the user begins the session.

	timeRemaining := 0
	if sessionTotalTime != nil {
		timeRemaining = *sessionTotalTime
	}

	submissionMode := normalizeSubmissionMode(req.SubmissionMode)
	if strings.TrimSpace(req.SubmissionMode) == "" && user.SubmissionMode != nil {
		submissionMode = normalizeSubmissionMode(*user.SubmissionMode)
	}

	ongoingQuiz := models.OngoingQuiz{
		ID:                  cuid.New(),
		UserID:              req.UserID,
		TestQuiz:            stringField(quizzes[0], "testQuiz"),
		Subject:             stringField(quizzes[0], "subject"),
		TestLevel:           stringField(quizzes[0], "testLevel"),
		TotalEarning:        totalEarning,
		TotalEarninginNaira: float64Ptr(float64(totalEarning) / float64(getPointsToNairaRate())),
		TotalEarninginUSDC:  intPtr(amountInUSDC),
		TotalEarninginUSDT:  intPtr(amountInUSDT),
		TotalQuestions:      totalQuestions,
		TotalTime:           sessionTotalTime,
		IsRandom:            isRandom,
		SubmissionMode:      submissionMode,
		TimeRemaining:       timeRemaining,
		Questions:           questionsJSON,
		Answers:             json.RawMessage("[]"),
		CurrentIndex:        0,
		EarnedAmount:        0,
		IsCompleted:         false,
		StartedAt:           startedAt,
		ExpiresAt:           expiresAt,
		CreatedAt:           now,
		UpdatedAt:           now,
	}

	if err := utils.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&ongoingQuiz).Error; err != nil {
			return fmt.Errorf("create ongoing quiz: %w", err)
		}

		attempt := models.QuizAttempt{
			UserID:      req.UserID,
			QuizID:      ongoingQuiz.ID,
			IsStarted:   false,
			IsCompleted: false,
		}
		if err := tx.Create(&attempt).Error; err != nil {
			return fmt.Errorf("create quiz attempt: %w", err)
		}

		return nil
	}); err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to create quiz session")
	}

	session := mapOngoingQuizToSessionV2(&ongoingQuiz, false)
	return &models.CreateSessionV2Result{
		Session:        session,
		HasOngoingQuiz: false,
		Created:        true,
	}, nil
}

type resolvedSessionPreferences struct {
	language           string
	subject            string
	level              string
	questionPreference string
	timePreference     string
	timefree           bool
}

func (s *QuizSessionV2Service) loadUser(userID int) (*models.User, error) {
	var user models.User
	err := utils.DB.Select(
		"id",
		"email",
		"subscriptionPlan",
		"languagePreference",
		"subjectPreference",
		"testLevel",
		"submissionMode",
	).First(&user, userID).Error

	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_USER", "user not found")
	}
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to load user")
	}

	return &user, nil
}

type activeSessionLookup struct {
	record  *models.OngoingQuiz
	expired bool
}

func loadSessionByID(sessionID string, userID int, allowCompleted bool) (*activeSessionLookup, error) {
	var ongoing models.OngoingQuiz
	err := utils.DB.
		Preload("QuizAttempt").
		Where(`"id" = ?`, sessionID).
		First(&ongoing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, utils.NewAppError(http.StatusNotFound, "SESSION_NOT_FOUND", "Quiz session not found.")
	}
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to load quiz session")
	}

	if ongoing.UserID != userID {
		return nil, utils.NewAppError(http.StatusForbidden, "FORBIDDEN", "Quiz session does not belong to this user.")
	}

	if !allowCompleted && ongoing.IsCompleted {
		return nil, utils.NewAppError(http.StatusConflict, "SESSION_ALREADY_COMPLETED", "Quiz session has already been completed.")
	}

	return &activeSessionLookup{
		record:  &ongoing,
		expired: isSessionExpired(&ongoing),
	}, nil
}

func loadIncompleteSession(userID int) (*activeSessionLookup, error) {
	var ongoing models.OngoingQuiz
	err := utils.DB.
		Preload("QuizAttempt").
		Where(`"userId" = ? AND "isCompleted" = ?`, userID, false).
		Order(`"createdAt" DESC`).
		First(&ongoing).Error

	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to check active session")
	}

	return &activeSessionLookup{
		record:  &ongoing,
		expired: isSessionExpired(&ongoing),
	}, nil
}

func isSessionExpired(record *models.OngoingQuiz) bool {
	if record == nil {
		return false
	}
	now, err := lagosNow()
	if err != nil {
		return false
	}

	// A session that has not started yet cannot be expired
	if record.QuizAttempt != nil {
		attempt := record.QuizAttempt
		if !attempt.IsStarted {
			return false
		}
		return attempt.ExpiresAt != nil && !attempt.ExpiresAt.After(now)
	}

	if record.StartedAt == nil {
		return false
	}

	return record.ExpiresAt != nil && !record.ExpiresAt.After(now)
}

// SessionHasStarted evaluates whether an ongoing quiz session has actually begun.
func SessionHasStarted(record *models.OngoingQuiz) bool {
	if record == nil {
		return false
	}

	if record.StartedAt != nil {
		return true
	}

	if record.QuizAttempt != nil && record.QuizAttempt.IsStarted {
		return true
	}

	if len(normalizeStoredAnswers(record.Answers)) > 0 {
		return true
	}

	if record.CurrentIndex > 0 {
		return true
	}

	return false
}

func sessionHasStarted(record *models.OngoingQuiz) bool {
	return SessionHasStarted(record)
}

// shouldReplaceUnstartedSession decides whether ReplaceIfUnstarted may replace
// an existing incomplete session without losing active user progress.
func shouldReplaceUnstartedSession(active *activeSessionLookup, req models.CreateSessionV2Request) bool {
	if active == nil || !req.ReplaceIfUnstarted {
		return false
	}
	return active.expired || !sessionHasStarted(active.record)
}

func deleteIncompleteSession(sessionID string, userID int) error {
	if err := utils.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where(`"quizId" = ?`, sessionID).Delete(&models.QuizAttempt{}).Error; err != nil {
			return err
		}
		return tx.Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, userID, false).
			Delete(&models.OngoingQuiz{}).Error
	}); err != nil {
		return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to replace active session")
	}
	return nil
}

func (s *QuizSessionV2Service) buildPreviewSession(
	req models.CreateSessionV2Request,
	user *models.User,
) (models.SessionV2, error) {
	resolved, err := s.resolvePreferences(user, req.Preferences)
	if err != nil {
		return models.SessionV2{}, err
	}

	excludeIDs := s.getRecentUserQuestionIDs(req.UserID)
	pack, err := s.quizService.GetQuizByPreferencesWithExclusions(
		resolved.language,
		resolved.subject,
		resolved.level,
		resolved.questionPreference,
		resolved.timePreference,
		excludeIDs,
	)
	if err != nil {
		return models.SessionV2{}, err
	}

	quizzes, totalQuestions, _, totalTimeMinutes, err := extractQuizPack(pack)
	if err != nil {
		return models.SessionV2{}, err
	}

	questionsJSON, err := json.Marshal(quizzes)
	if err != nil {
		return models.SessionV2{}, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to serialize preview quiz questions")
	}

	now, err := lagosNow()
	if err != nil {
		return models.SessionV2{}, err
	}

	isRandom := false
	var sessionTotalTime *int
	if !resolved.timefree {
		minutes := totalTimeMinutes
		sessionTotalTime = &minutes
	}

	previewSubmissionMode := normalizeSubmissionMode(req.SubmissionMode)
	if strings.TrimSpace(req.SubmissionMode) == "" && user.SubmissionMode != nil {
		previewSubmissionMode = normalizeSubmissionMode(*user.SubmissionMode)
	}

	previewRecord := &models.OngoingQuiz{
		ID:             "",
		UserID:         req.UserID,
		TestQuiz:       stringField(quizzes[0], "testQuiz"),
		Subject:        stringField(quizzes[0], "subject"),
		TestLevel:      stringField(quizzes[0], "testLevel"),
		TotalQuestions: totalQuestions,
		TotalTime:      sessionTotalTime,
		IsRandom:       isRandom,
		SubmissionMode: previewSubmissionMode,
		Questions:      questionsJSON,
		Answers:        json.RawMessage("[]"),
		CurrentIndex:   0,
		IsCompleted:    false,
		CreatedAt:      now,
		UpdatedAt:      now,
	}

	session := mapOngoingQuizToSessionV2(previewRecord, false)
	session.Status = "preview"
	session.ID = ""
	return session, nil
}

func (s *QuizSessionV2Service) guardDailyLimit(user *models.User) error {
	plan := ""
	if user.SubscriptionPlan != nil {
		plan = strings.ToUpper(strings.TrimSpace(*user.SubscriptionPlan))
	}
	if plan != "" && plan != "FREE" {
		return nil
	}

	now, err := lagosNow()
	if err != nil {
		return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	startOfDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	endOfDay := startOfDay.Add(24 * time.Hour)

	var completedToday int64
	if err := utils.DB.Model(&models.OngoingQuiz{}).
		Where(`"userId" = ? AND "isCompleted" = ? AND "completedAt" >= ? AND "completedAt" < ? AND ("startedAt" IS NOT NULL OR "attemptedAnswers" > 0 OR ("answers" IS NOT NULL AND "answers"::text != '[]' AND "answers"::text != 'null'))`,
			user.ID, true, startOfDay, endOfDay).
		Count(&completedToday).Error; err != nil {
		return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to check daily quiz limit")
	}

	if completedToday < freeDailyQuizLimit {
		return nil
	}

	return utils.NewAppError(
		http.StatusTooManyRequests,
		"DAILY_LIMIT_REACHED",
		"Daily quiz limit reached. Upgrade your plan to get more tests.",
	)
}

func (s *QuizSessionV2Service) getRecentUserQuestionIDs(userID int) []string {
	if utils.DB == nil || userID <= 0 {
		return nil
	}

	var records []models.OngoingQuiz
	err := utils.DB.Model(&models.OngoingQuiz{}).
		Select("questions").
		Where(`"userId" = ?`, userID).
		Order(`"createdAt" DESC`).
		Limit(20).
		Find(&records).Error
	if err != nil {
		return nil
	}

	seenIDs := make(map[string]struct{})
	var result []string

	for _, rec := range records {
		if len(rec.Questions) == 0 {
			continue
		}
		var questions []struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(rec.Questions, &questions); err != nil {
			continue
		}
		for _, q := range questions {
			id := strings.TrimSpace(q.ID)
			if id != "" {
				if _, exists := seenIDs[id]; !exists {
					seenIDs[id] = struct{}{}
					result = append(result, id)
				}
			}
		}
	}
	return result
}

var supportedQuizQuestionCounts = []int{5, 10, 15, 20, 25, 30}
var supportedQuizDurationMinutes = []int{5, 10, 15, 20, 25, 30}

func isSupportedQuizQuestionCount(count int) bool {
	for _, allowed := range supportedQuizQuestionCounts {
		if count == allowed {
			return true
		}
	}
	return false
}

func isAllowedQuizDuration(questionCount int, durationMinutes int) bool {
	if !isSupportedQuizQuestionCount(questionCount) {
		return false
	}
	validDuration := false
	for _, allowed := range supportedQuizDurationMinutes {
		if durationMinutes == allowed {
			validDuration = true
			break
		}
	}
	if !validDuration {
		return false
	}
	totalSeconds := durationMinutes * 60
	return totalSeconds >= questionCount*24 && totalSeconds <= questionCount*60
}

func normalizeLegacyQuestionCount(raw int) int {
	if isSupportedQuizQuestionCount(raw) {
		return raw
	}
	if raw <= 0 {
		return 5
	}
	closest := supportedQuizQuestionCounts[0]
	bestDiff := int(math.Abs(float64(closest - raw)))
	for _, candidate := range supportedQuizQuestionCounts[1:] {
		diff := int(math.Abs(float64(candidate - raw)))
		if diff < bestDiff {
			closest = candidate
			bestDiff = diff
		}
	}
	return closest
}

func resolveAllowedQuizDuration(questionCount int, rawMinutes int) int {
	allowed := make([]int, 0, len(supportedQuizDurationMinutes))
	for _, candidate := range supportedQuizDurationMinutes {
		if isAllowedQuizDuration(questionCount, candidate) {
			allowed = append(allowed, candidate)
		}
	}
	if len(allowed) == 0 {
		return 5
	}
	if rawMinutes <= 0 {
		return allowed[0]
	}
	for _, candidate := range allowed {
		if candidate == rawMinutes {
			return candidate
		}
	}
	closest := allowed[0]
	bestDiff := int(math.Abs(float64(closest - rawMinutes)))
	for _, candidate := range allowed[1:] {
		diff := int(math.Abs(float64(candidate - rawMinutes)))
		if diff < bestDiff {
			closest = candidate
			bestDiff = diff
		}
	}
	return closest
}

func (s *QuizSessionV2Service) resolvePreferences(
	user *models.User,
	preferences *models.SessionV2Preferences,
) (*resolvedSessionPreferences, error) {
	resolved := &resolvedSessionPreferences{
		language:           "yoruba",
		subject:            "general",
		level:              "basic",
		questionPreference: "5",
		timePreference:     "5",
	}

	resolvedQuestions := 5
	resolvedMinutes := 5

	// 1. Baseline from user profile settings if available (normalized to current rules)
	if user != nil {
		if user.LanguagePreference != nil && strings.TrimSpace(*user.LanguagePreference) != "" {
			resolved.language = strings.TrimSpace(*user.LanguagePreference)
		}
		if user.SubjectPreference != nil && strings.TrimSpace(*user.SubjectPreference) != "" {
			resolved.subject = strings.TrimSpace(*user.SubjectPreference)
		}
		if user.TestLevel != nil && strings.TrimSpace(*user.TestLevel) != "" {
			resolved.level = strings.TrimSpace(*user.TestLevel)
		}
		if user.QuestionPreference != nil && strings.TrimSpace(*user.QuestionPreference) != "" {
			q := strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(*user.QuestionPreference)), "Q")
			if parsed, err := strconv.Atoi(q); err == nil && parsed > 0 {
				resolvedQuestions = normalizeLegacyQuestionCount(parsed)
			}
		}
		if user.TimePreference != nil && strings.TrimSpace(*user.TimePreference) != "" {
			t := strings.TrimSpace(*user.TimePreference)
			if !strings.EqualFold(t, "unlimited") && !strings.EqualFold(t, "timefree") {
				t = strings.TrimPrefix(strings.ToUpper(t), "T")
				if parsed, err := strconv.Atoi(t); err == nil && parsed > 0 {
					resolvedMinutes = parsed
				}
			}
		}
	}

	// 2. Overrides from explicit request preferences
	if preferences != nil {
		if lang := strings.TrimSpace(preferences.Language); lang != "" {
			resolved.language = lang
		}
		if subj := strings.TrimSpace(preferences.Subject); subj != "" {
			resolved.subject = subj
		}
		if lvl := strings.TrimSpace(preferences.Level); lvl != "" {
			resolved.level = lvl
		}
		if preferences.QuestionCount > 0 {
			if !isSupportedQuizQuestionCount(preferences.QuestionCount) {
				return nil, utils.NewAppError(
					http.StatusBadRequest,
					"INVALID_REQUEST",
					"questionCount must be one of 5, 10, 15, 20, 25, or 30",
				)
			}
			resolvedQuestions = preferences.QuestionCount
		}
		if preferences.TimerMinutes != nil {
			if *preferences.TimerMinutes <= 0 {
				return nil, utils.NewAppError(
					http.StatusBadRequest,
					"INVALID_REQUEST",
					"untimed quizzes are not supported; timerMinutes must allow 24-60 seconds per question",
				)
			}
			if !isAllowedQuizDuration(resolvedQuestions, *preferences.TimerMinutes) {
				return nil, utils.NewAppError(
					http.StatusBadRequest,
					"INVALID_REQUEST",
					"timerMinutes must be one of 5, 10, 15, 20, 25, or 30 and allow 24-60 seconds per question",
				)
			}
			resolvedMinutes = *preferences.TimerMinutes
		}
	}

	resolvedQuestions = normalizeLegacyQuestionCount(resolvedQuestions)
	resolvedMinutes = resolveAllowedQuizDuration(resolvedQuestions, resolvedMinutes)
	resolved.questionPreference = strconv.Itoa(resolvedQuestions)
	resolved.timePreference = strconv.Itoa(resolvedMinutes)
	resolved.timefree = false

	return resolved, nil
}
func extractQuizPack(pack map[string]interface{}) ([]map[string]interface{}, int, int, int, error) {
	rawQuizzes, ok := pack["quizzes"]
	if !ok {
		return nil, 0, 0, 0, utils.NewAppError(http.StatusUnprocessableEntity, "NO_QUIZZES", "quiz pack did not contain any questions")
	}

	payload, err := json.Marshal(rawQuizzes)
	if err != nil {
		return nil, 0, 0, 0, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to read quiz pack")
	}

	var items []map[string]interface{}
	if err := json.Unmarshal(payload, &items); err != nil || len(items) == 0 {
		return nil, 0, 0, 0, utils.NewAppError(http.StatusUnprocessableEntity, "NO_QUIZZES", "no quizzes available for the selected preferences")
	}

	totalQuestions := len(items)
	if rawTotal, ok := pack["totalQuestions"]; ok {
		switch typed := rawTotal.(type) {
		case int:
			totalQuestions = typed
		case int32:
			totalQuestions = int(typed)
		case int64:
			totalQuestions = int(typed)
		case float64:
			totalQuestions = int(typed)
		}
	}

	totalEarning := 0
	if rawEarning, ok := pack["totalEarning"]; ok {
		switch typed := rawEarning.(type) {
		case int:
			totalEarning = typed
		case int32:
			totalEarning = int(typed)
		case int64:
			totalEarning = int(typed)
		case float64:
			totalEarning = int(typed)
		}
	}
	if totalEarning == 0 {
		for _, quiz := range items {
			if raw := stringField(quiz, "earning"); raw != "" {
				if parsed, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil {
					totalEarning += parsed
				}
			}
		}
	}

	totalTimeMinutes := totalQuestions * 2
	if rawTime, ok := pack["totalTime"]; ok {
		switch typed := rawTime.(type) {
		case int:
			totalTimeMinutes = typed
		case int32:
			totalTimeMinutes = int(typed)
		case int64:
			totalTimeMinutes = int(typed)
		case float64:
			totalTimeMinutes = int(typed)
		}
	}

	return items, totalQuestions, totalEarning, totalTimeMinutes, nil
}

func computeSessionEarnings(totalEarning int) (amountInNaira int, amountInUSDC int, amountInUSDT int) {
	pointsToNairaRate := getPointsToNairaRate()
	amountInNaira = int(math.Floor(float64(totalEarning) / float64(pointsToNairaRate)))

	usdcRate := lookupExchangeRate("USDC")
	usdtRate := lookupExchangeRate("USDT")

	if usdcRate > 0 {
		amountInUSDC = int(math.Floor(float64(amountInNaira) / usdcRate))
	}
	if usdtRate > 0 {
		amountInUSDT = int(math.Floor(float64(amountInNaira) / usdtRate))
	}

	return amountInNaira, amountInUSDC, amountInUSDT
}

func lookupExchangeRate(currency string) float64 {
	if utils.DB == nil {
		log.Printf("[exchangeRate] database not initialised while looking up %s", currency)
		return 0
	}

	normalized := strings.ToUpper(strings.TrimSpace(currency))
	candidates := []string{normalized}
	if normalized == "USDC" || normalized == "USDT" {
		candidates = append(candidates, "USD")
	}

	for _, fromCurrency := range candidates {
		var rate models.ExchangeRate
		err := utils.DB.
			Where(`UPPER(TRIM("fromCurrency")) = ? AND (UPPER(TRIM("toCurrency")) = 'NGN' OR COALESCE(TRIM("toCurrency"), '') = '') AND "rate" > 0`, fromCurrency).
			Order(`"updatedAt" DESC`).
			First(&rate).Error
		if err == nil && rate.Rate > 0 {
			return rate.Rate
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			log.Printf("[exchangeRate] failed to load %s->NGN rate: %v", fromCurrency, err)
		}
	}

	return 0
}

func mapQuizPackError(err error) (*models.CreateSessionV2Result, error) {
	var appErr *utils.AppError
	if errors.As(err, &appErr) {
		return nil, appErr
	}
	return nil, utils.NewAppError(http.StatusBadGateway, "QUIZ_SERVICE_ERROR", err.Error())
}

func intPtr(value int) *int {
	return &value
}

func float64Ptr(value float64) *float64 {
	return &value
}
