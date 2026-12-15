package services

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"quiz.superfan.com/apis/labels"
	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/services/accounting"
	"quiz.superfan.com/apis/utils"
)

const defaultPointsToNairaRate = 1000

var errSessionAlreadyCompleted = errors.New("quiz session already completed")

func getPointsToNairaRate() int {
	if utils.DB != nil {
		var setting struct {
			Value string
		}
		err := utils.DB.Raw(
			`SELECT "value" FROM "platform_settings" WHERE "key" = ? LIMIT 1`,
			"pointsToNairaRate",
		).Scan(&setting).Error
		if err != nil {
			log.Printf("failed to load points conversion rate from platform settings: %v", err)
		} else if setting.Value != "" {
			rate, parseErr := strconv.Atoi(setting.Value)
			if parseErr == nil && rate > 0 {
				return rate
			}
			log.Printf("stored points conversion rate is invalid; falling back to environment configuration")
		}
	}

	return getEnvironmentPointsToNairaRate()
}

func getEnvironmentPointsToNairaRate() int {
	value := strings.TrimSpace(os.Getenv("POINTS_TO_NAIRA_RATE"))
	if value == "" {
		return defaultPointsToNairaRate
	}

	parsed, err := strconv.Atoi(value)
	if err != nil || parsed <= 0 {
		return defaultPointsToNairaRate
	}

	return parsed
}

func convertTotalEarningToRewardAmounts(totalEarning int) (amountInNaira float64, finalNairaAmount int, finalUSDCAmount int, finalUSDTAmount int) {
	pointsToNairaRate := getPointsToNairaRate()
	amountInNaira = math.Round(float64(totalEarning)/float64(pointsToNairaRate)*100) / 100
	finalNairaAmount, finalUSDCAmount, finalUSDTAmount = computeSessionEarnings(totalEarning)
	return amountInNaira, finalNairaAmount, finalUSDCAmount, finalUSDTAmount
}

func calculateSessionAccuracyPercent(correctAnswers, totalQuestions int) int {
	if totalQuestions <= 0 {
		return 0
	}

	return int(math.Round(float64(correctAnswers) / float64(totalQuestions) * 100.0))
}

// SubmitSession grades saved answers, applies rewards, and completes the session.
func (s *QuizSessionV2Service) SubmitSession(sessionID string, req models.FinalizeSessionV2Request) (*models.FinalizeSessionV2Result, error) {
	return s.finalizeSession(sessionID, req, false)
}

// QuitSession ends a session early, grading saved answers when present.
func (s *QuizSessionV2Service) QuitSession(sessionID string, req models.FinalizeSessionV2Request) (*models.FinalizeSessionV2Result, error) {
	return s.finalizeSession(sessionID, req, true)
}

func (s *QuizSessionV2Service) finalizeSession(
	sessionID string,
	req models.FinalizeSessionV2Request,
	quit bool,
) (*models.FinalizeSessionV2Result, error) {
	if utils.DB == nil {
		return nil, utils.NewAppError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "postgres is not configured")
	}

	if _, err := s.loadUser(req.UserID); err != nil {
		return nil, err
	}

	lookup, err := loadSessionByID(sessionID, req.UserID, true)
	if err != nil {
		return nil, err
	}
	if lookup.record.IsCompleted {
		// Retried submit: replay the stored result instead of grading or paying twice.
		return s.replayFinalizedSession(req, lookup)
	}

	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}
	quizTimeSeconds := resolveSessionElapsedSeconds(lookup.record, now, req.QuizTimeSeconds)

	responses := buildSubmitResponsesFromSession(lookup.record)
	if len(responses) == 0 {
		responses = buildAllStoredSubmitResponses(lookup.record)
	}
	if len(responses) == 0 {
		return s.completeSessionWithZeroAnswers(sessionID, req, lookup, quit)
	}

	submitPayload := models.SubmitQuizRequest{
		UserID:     strconv.Itoa(req.UserID),
		SessionID:  sessionID,
		RewardType: req.RewardType,
		QuizTime:   strconv.Itoa(quizTimeSeconds),
		Responses:  responses,
	}

	submitResult, err := s.quizService.SubmitQuiz(submitPayload)
	if err != nil {
		return nil, utils.NewAppError(http.StatusBadGateway, "QUIZ_SERVICE_ERROR", err.Error())
	}

	submission, err := extractSubmissionFromResult(submitResult)
	if err != nil {
		return nil, err
	}

	totalQuestions := lookup.record.TotalQuestions
	if totalQuestions <= 0 {
		totalQuestions = len(submission.Responses)
	}

	correctAnswers := countCorrectResponses(submission)
	baseScore := submission.TotalEarning
	accuracyBonusPercent := getAccuracyBonusPercent(correctAnswers, totalQuestions)
	accuracyPercent := calculateSessionAccuracyPercent(correctAnswers, totalQuestions)
	speedBonusPercent := getSpeedBonusPercent(quizTimeSeconds)

	testLevel := lookup.record.TestLevel
	status := "completed"
	if quit {
		status = "quit"
	}

	var (
		streakTransition dailyStreakTransition
		dailyStreak      int
		streakBonus      int
		streakModal      string
		accuracyGain     int
		speedGain        int
		adBonusPoints    int
		totalPoints      int
		amountInNaira    float64
		finalUSDCAmount  int
		finalUSDTAmount  int
	)
	var referralNotification *referralFirstTestNotification
	if err := utils.DB.Transaction(func(tx *gorm.DB) error {
		// Serialize per user so the streak transition and the A2/B decision see
		// earlier commits and are computed exactly once.
		if err := lockUserFinalize(tx, req.UserID); err != nil {
			return err
		}
		transition, err := updateDailyStreak(tx, req.UserID, now)
		if err != nil {
			return err
		}
		streakTransition = transition
		dailyStreak = transition.currentDays
		streakBonus = getStreakBonusPoints(transition.bonusDays)
		// Quit is graded exactly like a submit; only zero answers opt out.
		streakModal = resolveStreakModalForSubmit(tx, req.UserID, now, transition, len(submission.Responses))

		accuracyGain = int(math.Round(float64(baseScore) * (float64(accuracyBonusPercent) / 100.0)))
		speedGain = int(math.Round(float64(baseScore) * (float64(speedBonusPercent) / 100.0)))
		// Mid-quiz ad rewards are credited directly to the wallet by the ads
		// service at the admin ads rate; ignore client-supplied ad bonuses here.
		adBonusPoints = 0
		totalPoints = baseScore + accuracyGain + speedGain + streakBonus
		amountInNaira, _, finalUSDCAmount, finalUSDTAmount = convertTotalEarningToRewardAmounts(totalPoints)

		updated := tx.Model(&models.OngoingQuiz{}).
			Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, req.UserID, false).
			Updates(map[string]interface{}{
				"isCompleted":         true,
				"completedAt":         now,
				"totalEarning":        totalPoints,
				"totalEarninginNaira": amountInNaira,
				"totalEarninginUSDC":  finalUSDCAmount,
				"totalEarninginUSDT":  finalUSDTAmount,
				"quizTimeSeconds":     quizTimeSeconds,
				"quizTime":            strconv.Itoa(quizTimeSeconds),
				"baseScore":           baseScore,
				"accuracyPercent":     accuracyPercent,
				"correctAnswers":      correctAnswers,
				"attemptedAnswers":    len(submission.Responses),
				"accuracyBonus":       accuracyGain,
				"speedBonus":          speedGain,
				"streakMultiplier":    streakBonus,
				"adBonuses":           adBonusPoints,
				"earnedAmount":        totalPoints,
				"timeRemaining":       0,
				"updatedAt":           now,
			})
		if updated.Error != nil {
			return fmt.Errorf("update ongoing_quizzes: %w", updated.Error)
		}
		if updated.RowsAffected == 0 {
			return errSessionAlreadyCompleted
		}

		if err := tx.Model(&models.QuizAttempt{}).
			Where(`"quizId" = ? AND "userId" = ?`, sessionID, req.UserID).
			Updates(map[string]interface{}{
				"isCompleted": true,
				"completedAt": now,
			}).Error; err != nil {
			return fmt.Errorf("update QuizAttempt: %w", err)
		}

		if len(submission.Responses) > 0 {
			accuracyLabel := fmt.Sprintf("%d%%", accuracyBonusPercent)
			quizTime := strconv.Itoa(quizTimeSeconds)
			leaderboardRows := make([]models.QuizLeaderboard, 0, len(submission.Responses))
			for _, item := range submission.Responses {
				leaderboardRows = append(leaderboardRows, models.QuizLeaderboard{
					UserID:          strconv.Itoa(req.UserID),
					QuizID:          item.QuizID.Hex(),
					Subject:         item.Subject,
					TestLevel:       testLevel,
					Score:           intPtr(submission.Score),
					SelectedAnswer:  item.SelectedAnswer,
					QuizTimeSeconds: intPtr(quizTimeSeconds),
					QuizTime:        &quizTime,
					AccuracyBonus:   &accuracyLabel,
					CorrectAnswer:   item.CorrectAnswer,
					Earning:         item.Earning,
					SubmittedAt:     submission.SubmittedAt,
					CreatedAt:       now,
					UpdatedAt:       now,
				})
			}
			if err := tx.Create(&leaderboardRows).Error; err != nil {
				return fmt.Errorf("insert QuizLeaderboard: %w", err)
			}
		}

		if err := creditQuizReward(tx, req.UserID, amountInNaira, submission.Subject, submission.Score, totalPoints, now); err != nil {
			return fmt.Errorf("credit quiz reward: %w", err)
		}

		referralNotification, err = awardReferralFirstTestReward(tx, req.UserID, now)
		if err != nil {
			return fmt.Errorf("award referral first test reward: %w", err)
		}
		return nil
	}); err != nil {
		if errors.Is(err, errSessionAlreadyCompleted) {
			refreshed, loadErr := loadSessionByID(sessionID, req.UserID, true)
			if loadErr == nil && refreshed.record.IsCompleted {
				return s.replayFinalizedSession(req, refreshed)
			}
			return nil, utils.NewAppError(http.StatusConflict, "SESSION_ALREADY_COMPLETED", "Quiz session has already been completed.")
		}
		log.Printf("[CompleteQuizSessionV2] finalize transaction failed (session=%s user=%d): %v", sessionID, req.UserID, err)
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to finalize quiz session")
	}
	if referralNotification != nil {
		go notifyReferralFirstTestBonus(referralNotification)
	}

	result := map[string]interface{}{
		"sessionId":        sessionID,
		"score":            submission.Score,
		"totalQuestions":   totalQuestions,
		"correctAnswers":   correctAnswers,
		"attemptedAnswers": len(responses),
		"baseEarning":      baseScore,
		"totalPoints":      totalPoints,
		"amountInNaira":    amountInNaira,
		"rewardType":       req.RewardType,
		"accuracyPercent":  accuracyPercent,
		"quizTimeSeconds":  quizTimeSeconds,
		"submittedAt":      isoTime(submission.SubmittedAt),
		"streakModal":      streakModal,
		"bonuses": map[string]interface{}{
			"accuracy": map[string]interface{}{"percent": accuracyBonusPercent, "points": accuracyGain},
			"speed":    map[string]interface{}{"percent": speedBonusPercent, "points": speedGain},
			"streak":   map[string]interface{}{"days": dailyStreak, "points": streakBonus},
			"ads":      map[string]interface{}{"points": adBonusPoints},
		},
	}

	streakMessage := "Streak saved! You completed a test just in time"
	if dailyStreak == 3 || dailyStreak == 7 || dailyStreak == 14 || dailyStreak == 30 {
		streakMessage = fmt.Sprintf("%d-day streak! Bonus applied.", dailyStreak)
	}

	return &models.FinalizeSessionV2Result{
		Result:    result,
		Responses: mapSubmissionResponses(submission),
		Streak: map[string]interface{}{
			"current":          dailyStreak,
			"previous":         streakTransition.previousDays,
			"incrementedToday": streakTransition.incrementedToday,
			"bonusPoints":      streakBonus,
			"flameIcon":        true,
			"message":          streakMessage,
			"streakModal":      streakModal,
			"todayDate":        lagosDateKey(now),
		},
		Session: models.SessionV2Summary{
			ID:     sessionID,
			Status: status,
		},
		Submitted: true,
	}, nil
}

func (s *QuizSessionV2Service) completeSessionWithZeroAnswers(
	sessionID string,
	req models.FinalizeSessionV2Request,
	lookup *activeSessionLookup,
	quit bool,
) (*models.FinalizeSessionV2Result, error) {
	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}
	quizTimeSeconds := resolveSessionElapsedSeconds(lookup.record, now, req.QuizTimeSeconds)

	totalQuestions := lookup.record.TotalQuestions
	if totalQuestions <= 0 && len(lookup.record.Questions) > 0 {
		var questions []json.RawMessage
		if err := json.Unmarshal(lookup.record.Questions, &questions); err == nil {
			totalQuestions = len(questions)
		}
	}

	// A zero-answer finalize is not "at least one quiz submitted", so it must not
	// advance the daily streak (quit or not).
	var user models.User
	if err := utils.DB.Select("id", "dailyStreak", "lastStreakDate").First(&user, req.UserID).Error; err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to load user streak")
	}
	current := effectiveStreakDays(user.DailyStreak, user.LastStreakDate, now)
	streakTransition := dailyStreakTransition{
		previousDays:     current,
		currentDays:      current,
		bonusDays:        0,
		incrementedToday: false,
	}
	dailyStreak := streakTransition.currentDays
	streakBonus := getStreakBonusPoints(streakTransition.bonusDays)
	totalPoints := streakBonus
	amountInNaira, _, finalUSDCAmount, finalUSDTAmount := convertTotalEarningToRewardAmounts(totalPoints)

	testSubject := lookup.record.Subject

	var referralNotification *referralFirstTestNotification
	if err := utils.DB.Transaction(func(tx *gorm.DB) error {
		updated := tx.Model(&models.OngoingQuiz{}).
			Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, req.UserID, false).
			Updates(map[string]interface{}{
				"isCompleted":         true,
				"completedAt":         now,
				"totalEarning":        totalPoints,
				"totalEarninginNaira": amountInNaira,
				"totalEarninginUSDC":  finalUSDCAmount,
				"totalEarninginUSDT":  finalUSDTAmount,
				"quizTimeSeconds":     quizTimeSeconds,
				"quizTime":            strconv.Itoa(quizTimeSeconds),
				"baseScore":           0,
				"accuracyPercent":     0,
				"correctAnswers":      0,
				"attemptedAnswers":    0,
				"accuracyBonus":       0,
				"speedBonus":          0,
				"streakMultiplier":    streakBonus,
				"adBonuses":           0,
				"earnedAmount":        totalPoints,
				"timeRemaining":       0,
				"updatedAt":           now,
			})
		if updated.Error != nil {
			return fmt.Errorf("update ongoing_quizzes (zero answers): %w", updated.Error)
		}
		if updated.RowsAffected == 0 {
			return errSessionAlreadyCompleted
		}

		if err := tx.Model(&models.QuizAttempt{}).
			Where(`"quizId" = ? AND "userId" = ?`, sessionID, req.UserID).
			Updates(map[string]interface{}{
				"isCompleted": true,
				"completedAt": now,
			}).Error; err != nil {
			return fmt.Errorf("update QuizAttempt (zero answers): %w", err)
		}

		if err := creditQuizReward(tx, req.UserID, amountInNaira, testSubject, 0, totalPoints, now); err != nil {
			return fmt.Errorf("credit quiz reward (zero answers): %w", err)
		}

		referralNotification, err = awardReferralFirstTestReward(tx, req.UserID, now)
		if err != nil {
			return fmt.Errorf("award referral first test reward (zero answers): %w", err)
		}
		return nil
	}); err != nil {
		if errors.Is(err, errSessionAlreadyCompleted) {
			refreshed, loadErr := loadSessionByID(sessionID, req.UserID, true)
			if loadErr == nil && refreshed.record.IsCompleted {
				return s.replayFinalizedSession(req, refreshed)
			}
			return nil, utils.NewAppError(http.StatusConflict, "SESSION_ALREADY_COMPLETED", "Quiz session has already been completed.")
		}
		log.Printf("[CompleteQuizSessionV2] finalize transaction failed (session=%s user=%d): %v", sessionID, req.UserID, err)
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to finalize quiz session")
	}
	if referralNotification != nil {
		go notifyReferralFirstTestBonus(referralNotification)
	}

	streakMessage := "Streak saved! You completed a test just in time"
	if dailyStreak == 3 || dailyStreak == 7 || dailyStreak == 14 || dailyStreak == 30 {
		streakMessage = fmt.Sprintf("%d-day streak! Bonus applied.", dailyStreak)
	}

	result := map[string]interface{}{
		"sessionId":        sessionID,
		"score":            0,
		"totalQuestions":   totalQuestions,
		"correctAnswers":   0,
		"attemptedAnswers": 0,
		"accuracyPercent":  0,
		"baseEarning":      0,
		"totalPoints":      totalPoints,
		"amountInNaira":    amountInNaira,
		"rewardType":       req.RewardType,
		"quizTimeSeconds":  quizTimeSeconds,
		"submittedAt":      isoTime(now),
		"streakModal":      "",
		"bonuses": map[string]interface{}{
			"accuracy": map[string]interface{}{"percent": 0, "points": 0},
			"speed":    map[string]interface{}{"percent": 0, "points": 0},
			"streak":   map[string]interface{}{"days": dailyStreak, "points": streakBonus},
			"ads":      map[string]interface{}{"points": 0},
		},
	}

	sessionStatus := "completed"
	if quit {
		sessionStatus = "quit"
	}

	return &models.FinalizeSessionV2Result{
		Result:    result,
		Responses: []map[string]interface{}{},
		Streak: map[string]interface{}{
			"current":          dailyStreak,
			"previous":         streakTransition.previousDays,
			"incrementedToday": streakTransition.incrementedToday,
			"bonusPoints":      streakBonus,
			"flameIcon":        true,
			"message":          streakMessage,
			"streakModal":      "",
			"todayDate":        lagosDateKey(now),
		},
		Session: models.SessionV2Summary{
			ID:     sessionID,
			Status: sessionStatus,
		},
		Submitted: true,
	}, nil
}

func extractSubmissionFromResult(raw map[string]interface{}) (models.QuizSubmission, error) {
	submissionValue, ok := raw["submission"]
	if !ok {
		return models.QuizSubmission{}, utils.NewAppError(http.StatusBadGateway, "QUIZ_SERVICE_ERROR", "Invalid submission response from quiz service")
	}

	if submission, ok := submissionValue.(models.QuizSubmission); ok {
		return submission, nil
	}

	payload, err := json.Marshal(submissionValue)
	if err != nil {
		return models.QuizSubmission{}, utils.NewAppError(http.StatusBadGateway, "QUIZ_SERVICE_ERROR", "Invalid submission response from quiz service")
	}

	var submission models.QuizSubmission
	if err := json.Unmarshal(payload, &submission); err != nil {
		return models.QuizSubmission{}, utils.NewAppError(http.StatusBadGateway, "QUIZ_SERVICE_ERROR", "Invalid submission response from quiz service")
	}

	return submission, nil
}

type dailyStreakTransition struct {
	previousDays     int
	currentDays      int
	bonusDays        int
	incrementedToday bool
}

func computeDailyStreakTransition(currentStreak int, lastStreakDate *time.Time, now time.Time) dailyStreakTransition {
	if currentStreak < 0 {
		currentStreak = 0
	}

	loc := lagosLocation()
	nowLagos := now.In(loc)
	todayStart := time.Date(nowLagos.Year(), nowLagos.Month(), nowLagos.Day(), 0, 0, 0, 0, loc)

	if lastStreakDate == nil {
		return dailyStreakTransition{
			previousDays:     0,
			currentDays:      1,
			bonusDays:        1,
			incrementedToday: true,
		}
	}

	lastLagos := lastStreakDate.In(loc)
	lastStart := time.Date(lastLagos.Year(), lastLagos.Month(), lastLagos.Day(), 0, 0, 0, 0, loc)
	diffDays := int(math.Round(todayStart.Sub(lastStart).Hours() / 24))

	switch {
	case diffDays <= 0:
		return dailyStreakTransition{
			previousDays:     currentStreak,
			currentDays:      currentStreak,
			bonusDays:        currentStreak,
			incrementedToday: false,
		}
	case diffDays == 1:
		nextStreak := currentStreak + 1
		return dailyStreakTransition{
			previousDays:     currentStreak,
			currentDays:      nextStreak,
			bonusDays:        nextStreak,
			incrementedToday: true,
		}
	default:
		// Missed one or more days: reset streak to 1 in DB, but award no streak
		// bonus (bonusDays = 0) on the quiz that detects the miss.
		return dailyStreakTransition{
			previousDays:     0,
			currentDays:      1,
			bonusDays:        0,
			incrementedToday: true,
		}
	}
}

func updateDailyStreak(db *gorm.DB, userID int, now time.Time) (dailyStreakTransition, error) {
	var user models.User
	if err := db.Select("id", "dailyStreak", "lastStreakDate").First(&user, userID).Error; err != nil {
		return dailyStreakTransition{}, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to load user streak")
	}

	transition := computeDailyStreakTransition(user.DailyStreak, user.LastStreakDate, now)
	if !transition.incrementedToday {
		return transition, nil
	}

	if err := db.Model(&models.User{}).
		Where("id = ?", userID).
		Updates(map[string]interface{}{
			"dailyStreak":    transition.currentDays,
			"lastStreakDate": now,
		}).Error; err != nil {
		return dailyStreakTransition{}, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to update daily streak")
	}

	return transition, nil
}

const streakComebackWindow = 2 * time.Hour

// finalizeLockNamespace namespaces the per-user finalize advisory lock so it
// cannot collide with unrelated advisory locks in the same database.
const finalizeLockNamespace = 724001

// lockUserFinalize serializes finalize decisions per user on Postgres. The lock
// is transaction-scoped, so the B-modal "once per day" count cannot race when
// two sessions finalize at the same time.
func lockUserFinalize(tx *gorm.DB, userID int) error {
	if tx.Dialector == nil || tx.Dialector.Name() != "postgres" {
		return nil
	}
	if err := tx.Exec("SELECT pg_advisory_xact_lock(?, ?)", finalizeLockNamespace, userID).Error; err != nil {
		return fmt.Errorf("acquire finalize lock: %w", err)
	}
	return nil
}

func lagosDayBounds(now time.Time) (time.Time, time.Time) {
	loc := lagosLocation()
	local := now.In(loc)
	start := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, loc)
	return start, start.AddDate(0, 0, 1)
}

// lagosDateKey renders the WAT calendar day so clients draw streak weeks on the
// same day boundary the server uses, regardless of the device timezone.
func lagosDateKey(t time.Time) string {
	return t.In(lagosLocation()).Format("2006-01-02")
}

// effectiveStreakDays returns 0 once a full WAT day has passed without a quiz.
func effectiveStreakDays(dailyStreak int, lastStreakDate *time.Time, now time.Time) int {
	if dailyStreak < 0 {
		dailyStreak = 0
	}
	if dailyStreak == 0 || lastStreakDate == nil {
		return dailyStreak
	}
	_, dayEnd := lagosDayBounds(now)
	yesterdayStart := dayEnd.AddDate(0, 0, -2)
	if lastStreakDate.Before(yesterdayStart) {
		return 0
	}
	return dailyStreak
}

// resolveSessionElapsedSeconds uses the attempt start recorded at begin time so the
// client cannot choose its own speed bonus.
func resolveSessionElapsedSeconds(record *models.OngoingQuiz, now time.Time, fallback int) int {
	seconds := fallback
	var startedAt *time.Time
	if record != nil {
		startedAt = record.StartedAt
		if startedAt == nil && record.QuizAttempt != nil {
			startedAt = record.QuizAttempt.StartedAt
		}
	}
	if startedAt != nil {
		seconds = int(math.Round(now.Sub(*startedAt).Seconds()))
	}
	if seconds < 1 {
		seconds = 1
	}
	if record != nil && record.TotalTime != nil && *record.TotalTime > 0 {
		// TotalTime is stored in minutes.
		limitSeconds := *record.TotalTime * 60
		if seconds > limitSeconds {
			seconds = limitSeconds
		}
	}
	return seconds
}

// resolveStreakModalForSubmit decides A2 (first counted quiz today), B (the first
// later quiz at least two hours after it), or none.
func resolveStreakModalForSubmit(db *gorm.DB, userID int, now time.Time, transition dailyStreakTransition, attempted int) string {
	if attempted <= 0 || transition.currentDays <= 0 {
		return ""
	}
	if transition.incrementedToday {
		return "A2"
	}

	dayStart, dayEnd := lagosDayBounds(now)
	firstCompletedAt, ok := firstQualifiedSessionCompletedAt(db, userID, dayStart, dayEnd)
	if !ok {
		firstCompletedAt = time.Time{}
	}

	laterCount := int64(0)
	if ok {
		threshold := firstCompletedAt.Add(streakComebackWindow)
		if !now.Before(threshold) {
			count, err := countQualifiedSessionsBetween(db, userID, threshold, dayEnd)
			if err != nil {
				log.Printf("[StreakModal] failed to count later quiz sessions (user=%d): %v", userID, err)
				return ""
			}
			laterCount = count
		}
	}

	return decideStreakModal(now, transition, attempted, firstCompletedAt, ok, laterCount)
}

// decideStreakModal is the pure A2/B policy, kept separate from the queries so
// the rules are unit-testable without a database.
func decideStreakModal(now time.Time, transition dailyStreakTransition, attempted int, firstCompletedAt time.Time, hasFirstCompleted bool, laterSessionCount int64) string {
	if attempted <= 0 || transition.currentDays <= 0 {
		return ""
	}
	if transition.incrementedToday {
		return "A2"
	}
	if !hasFirstCompleted {
		return ""
	}
	if now.Before(firstCompletedAt.Add(streakComebackWindow)) {
		return ""
	}
	if laterSessionCount > 0 {
		return ""
	}
	return "B"
}

func countQualifiedSessionsBetween(db *gorm.DB, userID int, from, to time.Time) (int64, error) {
	type countRow struct {
		Count int64 `gorm:"column:count"`
	}
	var row countRow
	if err := db.Model(&models.OngoingQuiz{}).
		Select("COUNT(*) AS count").
		Where(`"userId" = ? AND "isCompleted" = ? AND "completedAt" >= ? AND "completedAt" < ? AND "attemptedAnswers" > 0`, userID, true, from, to).
		Scan(&row).Error; err != nil {
		return 0, err
	}
	return row.Count, nil
}

func firstQualifiedSessionCompletedAt(db *gorm.DB, userID int, dayStart, dayEnd time.Time) (time.Time, bool) {
	type row struct {
		CompletedAt *time.Time `gorm:"column:completedAt"`
	}
	var result row
	err := db.Model(&models.OngoingQuiz{}).
		Select(`"completedAt"`).
		Where(`"userId" = ? AND "isCompleted" = ? AND "completedAt" >= ? AND "completedAt" < ? AND "attemptedAnswers" > 0`, userID, true, dayStart, dayEnd).
		Order(`"completedAt" ASC`).
		Limit(1).
		Scan(&result).Error
	if err != nil || result.CompletedAt == nil {
		return time.Time{}, false
	}
	return *result.CompletedAt, true
}

// resolveStreakModalForReplay recomputes the same decision deterministically from
// completed session timestamps, so a retried finalize returns the original modal.
func resolveStreakModalForReplay(db *gorm.DB, userID int, record *models.OngoingQuiz, current int) string {
	if record == nil || record.CompletedAt == nil || current <= 0 {
		return ""
	}
	attempted := 0
	if record.AttemptedAnswers != nil {
		attempted = *record.AttemptedAnswers
	}
	if attempted <= 0 {
		return ""
	}

	type row struct {
		ID          string     `gorm:"column:id"`
		CompletedAt *time.Time `gorm:"column:completedAt"`
	}
	dayStart, dayEnd := lagosDayBounds(*record.CompletedAt)
	var first row
	if err := db.Model(&models.OngoingQuiz{}).
		Select(`"id", "completedAt"`).
		Where(`"userId" = ? AND "isCompleted" = ? AND "completedAt" >= ? AND "completedAt" < ? AND "attemptedAnswers" > 0`, userID, true, dayStart, dayEnd).
		Order(`"completedAt" ASC`).
		Limit(1).
		Scan(&first).Error; err != nil || first.ID == "" || first.CompletedAt == nil {
		return ""
	}
	if first.ID == record.ID {
		return "A2"
	}

	threshold := first.CompletedAt.Add(streakComebackWindow)
	if record.CompletedAt.Before(threshold) {
		return ""
	}
	var comeback row
	if err := db.Model(&models.OngoingQuiz{}).
		Select(`"id", "completedAt"`).
		Where(`"userId" = ? AND "isCompleted" = ? AND "completedAt" >= ? AND "completedAt" < ? AND "attemptedAnswers" > 0`, userID, true, threshold, dayEnd).
		Order(`"completedAt" ASC`).
		Limit(1).
		Scan(&comeback).Error; err != nil {
		return ""
	}
	if comeback.ID == record.ID {
		return "B"
	}
	return ""
}

// replayFinalizedSession returns the stored outcome of an already-completed session
// without grading, re-crediting, or re-saving anything.
func (s *QuizSessionV2Service) replayFinalizedSession(
	req models.FinalizeSessionV2Request,
	lookup *activeSessionLookup,
) (*models.FinalizeSessionV2Result, error) {
	record := lookup.record
	user, err := s.loadUser(req.UserID)
	if err != nil {
		return nil, err
	}
	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	attempted := 0
	if record.AttemptedAnswers != nil {
		attempted = *record.AttemptedAnswers
	}
	correct := 0
	if record.CorrectAnswers != nil {
		correct = *record.CorrectAnswers
	}
	accuracy := 0
	if record.AccuracyPercent != nil {
		accuracy = *record.AccuracyPercent
	}
	baseEarning := 0
	if record.BaseScore != nil {
		baseEarning = *record.BaseScore
	}
	accuracyGain := 0
	if record.AccuracyBonus != nil {
		accuracyGain = *record.AccuracyBonus
	}
	speedGain := 0
	if record.SpeedBonus != nil {
		speedGain = *record.SpeedBonus
	}
	streakBonus := 0
	if record.StreakMultiplier != nil {
		streakBonus = *record.StreakMultiplier
	}
	adBonuses := 0
	if record.AdBonuses != nil {
		adBonuses = *record.AdBonuses
	}
	quizTimeSeconds := 0
	if record.QuizTimeSeconds != nil {
		quizTimeSeconds = *record.QuizTimeSeconds
	} else if record.QuizTime != nil {
		if parsed, parseErr := strconv.Atoi(strings.TrimSpace(*record.QuizTime)); parseErr == nil {
			quizTimeSeconds = parsed
		}
	}

	totalQuestions := record.TotalQuestions
	if totalQuestions <= 0 {
		totalQuestions = attempted
	}
	totalPoints := record.TotalEarning
	amountInNaira := math.Round(float64(totalPoints)/float64(getPointsToNairaRate())*100) / 100
	if record.TotalEarninginNaira != nil {
		amountInNaira = math.Round(*record.TotalEarninginNaira*100) / 100
	}
	submittedAt := now
	if record.CompletedAt != nil {
		submittedAt = *record.CompletedAt
	}

	currentStreak := effectiveStreakDays(user.DailyStreak, user.LastStreakDate, now)
	previousStreak := currentStreak
	if currentStreak > 0 {
		previousStreak = currentStreak - 1
	}
	streakModal := resolveStreakModalForReplay(utils.DB, req.UserID, record, currentStreak)
	streakMessage := "Streak saved! You completed a test just in time"
	if currentStreak == 3 || currentStreak == 7 || currentStreak == 14 || currentStreak == 30 {
		streakMessage = fmt.Sprintf("%d-day streak! Bonus applied.", currentStreak)
	}

	responses := make([]map[string]interface{}, 0)
	for _, answer := range parseStoredSessionAnswers(record.Answers) {
		quizID := strings.TrimSpace(answer.QuizID)
		selected := strings.TrimSpace(answer.SelectedAnswer)
		if quizID == "" || selected == "" {
			continue
		}
		responses = append(responses, map[string]interface{}{
			"questionId":     quizID,
			"quizId":         quizID,
			"selectedAnswer": selected,
			"isCorrect":      answer.IsCorrect,
			"earning":        0,
		})
	}

	result := map[string]interface{}{
		"sessionId":        record.ID,
		"score":            correct,
		"totalQuestions":   totalQuestions,
		"correctAnswers":   correct,
		"attemptedAnswers": attempted,
		"baseEarning":      baseEarning,
		"totalPoints":      totalPoints,
		"amountInNaira":    amountInNaira,
		"rewardType":       req.RewardType,
		"accuracyPercent":  accuracy,
		"quizTimeSeconds":  quizTimeSeconds,
		"submittedAt":      isoTime(submittedAt),
		"streakModal":      streakModal,
		"bonuses": map[string]interface{}{
			"accuracy": map[string]interface{}{"points": accuracyGain},
			"speed":    map[string]interface{}{"points": speedGain},
			"streak":   map[string]interface{}{"days": currentStreak, "points": streakBonus},
			"ads":      map[string]interface{}{"points": adBonuses},
		},
	}

	return &models.FinalizeSessionV2Result{
		Result:    result,
		Responses: responses,
		Streak: map[string]interface{}{
			"current":          currentStreak,
			"previous":         previousStreak,
			"incrementedToday": false,
			"bonusPoints":      streakBonus,
			"flameIcon":        true,
			"message":          streakMessage,
			"streakModal":      streakModal,
			"todayDate":        lagosDateKey(now),
		},
		Session: models.SessionV2Summary{
			ID:     record.ID,
			Status: "completed",
		},
		Submitted: true,
	}, nil
}

type referralFirstTestNotification struct {
	ReferrerID      int
	RefereeUsername string
	AmountNaira     float64
}

func awardReferralFirstTestReward(tx *gorm.DB, refereeID int, now time.Time) (*referralFirstTestNotification, error) {
	var referral models.Referral
	err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where(`"refereeId" = ? AND "testRewardGiven" = ?`, refereeID, false).
		Order(`"id" ASC`).
		First(&referral).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	claimed := tx.Model(&models.Referral{}).
		Where(`"id" = ? AND "testRewardGiven" = ?`, referral.ID, false).
		Updates(map[string]interface{}{
			"status":          "FIRST_TEST_COMPLETED",
			"testRewardGiven": true,
		})
	if claimed.Error != nil {
		return nil, claimed.Error
	}
	if claimed.RowsAffected != 1 {
		return nil, nil
	}

	amountNaira, err := creditReferralTestBonus(tx, referral.ReferrerID, 10000, "referral_first_test_referrer", "Referral Bonus - First Test", now)
	if err != nil {
		return nil, err
	}

	var refereeUsername string
	if err := tx.Table("User").Select("username").Where("id = ?", referral.RefereeID).Scan(&refereeUsername).Error; err != nil {
		return nil, err
	}
	if strings.TrimSpace(refereeUsername) == "" {
		refereeUsername = "Your referee"
	}

	return &referralFirstTestNotification{
		ReferrerID:      referral.ReferrerID,
		RefereeUsername: refereeUsername,
		AmountNaira:     amountNaira,
	}, nil
}

func notifyReferralFirstTestBonus(notification *referralFirstTestNotification) {
	if notification == nil {
		return
	}

	nestBaseURL := strings.TrimRight(utils.GetEnvWithKey("NEST_BASE_URL"), "/")
	if nestBaseURL == "" {
		nestBaseURL = "http://localhost:3000"
	}

	payload, err := json.Marshal(map[string]interface{}{
		"referrerId":      notification.ReferrerID,
		"refereeUsername": notification.RefereeUsername,
		"amountNaira":     notification.AmountNaira,
	})
	if err != nil {
		log.Printf("[Referral] Failed to encode first-test notification: %v", err)
		return
	}

	client := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest(
		http.MethodPost,
		fmt.Sprintf("%s/api/v1/notification/triggers/referral-first-test", nestBaseURL),
		bytes.NewReader(payload),
	)
	if err != nil {
		log.Printf("[Referral] Failed to create first-test notification request: %v", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if key := utils.GetInternalServiceKey(); key != "" {
		req.Header.Set("x-internal-service-key", key)
	}
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("[Referral] Failed to send first-test notification: %v", err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		log.Printf("[Referral] First-test notification returned status %s", resp.Status)
	}
}

func creditSavingsWallet(tx *gorm.DB, userID int, amountInNaira float64) error {
	return tx.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "userId"}},
		DoUpdates: clause.Assignments(map[string]interface{}{
			"balance":        gorm.Expr(`"Wallet"."balance" + ?`, amountInNaira),
			"savingsBalance": gorm.Expr(`"Wallet"."savingsBalance" + ?`, amountInNaira),
		}),
	}).Create(&models.Wallet{
		UserID:         userID,
		Balance:        amountInNaira,
		SavingsBalance: amountInNaira,
	}).Error
}

func creditReferralTestBonus(tx *gorm.DB, userID, points int, pointType, title string, now time.Time) (float64, error) {
	amountInNaira := float64(points) / float64(getPointsToNairaRate())
	if err := creditSavingsWallet(tx, userID, amountInNaira); err != nil {
		return 0, err
	}

	pointReference := "POINTS_" + uuid.NewString()
	if err := tx.Create(&models.Point{
		ID:          uuid.NewString(),
		UserID:      userID,
		Points:      points,
		Reference:   &pointReference,
		Type:        pointType,
		AccountType: "Savings",
		CreatedAt:   now,
	}).Error; err != nil {
		return 0, err
	}

	updatedUser := tx.Model(&models.User{}).
		Where("id = ?", userID).
		Update("lifetime_points", gorm.Expr("lifetime_points + ?", points))
	if updatedUser.Error != nil {
		return 0, updatedUser.Error
	}
	if updatedUser.RowsAffected != 1 {
		return 0, fmt.Errorf("user not found for referral reward user %d", userID)
	}

	transactionType := "credit"
	accountType := accounting.AccountTypePlatform
	inAppProvider := accounting.ProviderInApp
	transactionStatus := "SUCCESS"
	entryType := "Reward"
	description := title
	transactionReference := "REFERRAL_TEST_" + uuid.NewString()
	zeroFee := 0.0
	wTx := models.WalletTransaction{
		UserID:          userID,
		ClientName:      inAppProvider,
		Amount:          amountInNaira,
		Fee:             &zeroFee,
		NetAmount:       &amountInNaira,
		Type:            &transactionType,
		Currency:        "NGN",
		AccountType:     &accountType,
		Provider:        &inAppProvider,
		Status:          &transactionStatus,
		TransactionType: &entryType,
		Description:     &description,
		TrxRef:          &transactionReference,
		CreatedAt:       now,
	}
	if err := tx.Create(&wTx).Error; err != nil {
		return 0, err
	}
	if err := accounting.PostJournalTx(tx, &wTx, accounting.JournalInput{
		Kind:          accounting.KindRewardCredit,
		Purpose:       "referral_reward",
		Amount:        amountInNaira,
		Fee:           0,
		Currency:      "NGN",
		Provider:      inAppProvider,
		WalletAccount: accounting.AccountTypeSavings,
	}); err != nil {
		return 0, err
	}

	if err := tx.Create(&models.ActivityWallet{
		UserID:      userID,
		Type:        "credit",
		Title:       title,
		Description: title,
		Amount:      amountInNaira,
		Currency:    "NGN",
		Status:      "SUCCESS",
		CreatedAt:   now,
	}).Error; err != nil {
		return 0, err
	}

	return amountInNaira, nil
}

func creditQuizReward(tx *gorm.DB, userID int, amountInNaira float64, subject string, score int, totalPoints int, now time.Time) error {
	amountInNaira = math.Round(amountInNaira*100) / 100
	if amountInNaira <= 0 {
		return nil
	}

	walletAmount := int(math.Round(amountInNaira))
	if walletAmount <= 0 && totalPoints > 0 {
		walletAmount = 1
	}

	// 1. Credit the Savings Wallet (test quiz earnings always go to Savings Account).
	//    Both the overall "balance" and the "savingsBalance" are incremented so the
	//    earnings are visible in the Savings Wallet.
	if err := creditSavingsWallet(tx, userID, amountInNaira); err != nil {
		return err
	}

	// 2. Create WalletTransaction tagged to the Savings Account with the standard
	//    "Credit Wallet - Quiz Earning" label.
	trxType := "CREDIT"
	platformType := accounting.AccountTypePlatform
	inAppProvider := accounting.ProviderInApp
	status := "Completed"
	transactionType := "Reward"
	description := labels.Wallet("quizEarning", nil)
	if description == "" {
		description = "Test Quiz Earning"
	}
	trxRef := fmt.Sprintf("QUIZ_%d", now.UnixNano())
	zeroFee := 0.0
	wTx := models.WalletTransaction{
		UserID:          userID,
		ClientName:      inAppProvider,
		Amount:          amountInNaira,
		Fee:             &zeroFee,
		NetAmount:       &amountInNaira,
		Type:            &trxType,
		TransactionType: &transactionType,
		Currency:        "NGN",
		AccountType:     &platformType,
		Provider:        &inAppProvider,
		Status:          &status,
		Description:     &description,
		TrxRef:          &trxRef,
		CreatedAt:       now,
	}
	if err := tx.Create(&wTx).Error; err != nil {
		return err
	}
	if err := accounting.PostJournalTx(tx, &wTx, accounting.JournalInput{
		Kind:          accounting.KindRewardCredit,
		Purpose:       "quiz_earning",
		Amount:        amountInNaira,
		Fee:           0,
		Currency:      "NGN",
		Provider:      inAppProvider,
		WalletAccount: accounting.AccountTypeSavings,
	}); err != nil {
		return err
	}

	// 3. Create Reward record
	if err := tx.Create(&models.Reward{
		ID:        uuid.NewString(),
		UserID:    userID,
		Amount:    walletAmount,
		Currency:  "NGN",
		Type:      "quiz_reward",
		Status:    "PAID_OUT",
		CreatedAt: now,
	}).Error; err != nil {
		return err
	}

	// 4. Create ActivityWallet record so the credit appears in the activity table.
	if err := tx.Create(&models.ActivityWallet{
		UserID:      userID,
		Type:        "credit",
		Title:       description,
		Description: description,
		Amount:      amountInNaira,
		Currency:    "NGN",
		Status:      "SUCCESS",
		CreatedAt:   now,
	}).Error; err != nil {
		return err
	}

	// 5. Record the points earned
	pointRef := fmt.Sprintf("POINTS_%d", now.UnixNano())
	if err := tx.Create(&models.Point{
		ID:          uuid.NewString(),
		UserID:      userID,
		Points:      score,
		Reference:   &pointRef,
		Type:        "quiz_reward",
		AccountType: "Savings",
		CreatedAt:   now,
	}).Error; err != nil {
		return err
	}

	// 6. Send notification for the quiz wallet credit via authentic NotificationService
	nestBaseURL := strings.TrimRight(utils.GetEnvWithKey("NEST_BASE_URL"), "/")
	if nestBaseURL == "" {
		nestBaseURL = "http://localhost:3000"
	}
	payload := map[string]interface{}{
		"userId":      userID,
		"points":      score,
		"amountNaira": amountInNaira,
	}
	if body, err := json.Marshal(payload); err == nil {
		go func() {
			client := &http.Client{Timeout: 5 * time.Second}
			req, err := http.NewRequest(
				http.MethodPost,
				fmt.Sprintf("%s/api/v1/notification/triggers/test-quiz-reward", nestBaseURL),
				bytes.NewReader(body),
			)
			if err != nil {
				log.Printf("[QuizSessionV2] Failed to create test-quiz notification request: %v", err)
				return
			}
			req.Header.Set("Content-Type", "application/json")
			if key := utils.GetInternalServiceKey(); key != "" {
				req.Header.Set("x-internal-service-key", key)
			}
			resp, err := client.Do(req)
			if err != nil {
				log.Printf("[QuizSessionV2] Failed to send test-quiz notification: %v", err)
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode >= 300 {
				log.Printf("[QuizSessionV2] Test-quiz notification returned status %s", resp.Status)
			}
		}()
	}

	return nil
}
