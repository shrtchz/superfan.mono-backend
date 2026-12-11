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
	amountInNaira = float64(totalEarning) / float64(pointsToNairaRate)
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

	lookup, err := loadSessionByID(sessionID, req.UserID, false)
	if err != nil {
		return nil, err
	}

	responses := buildSubmitResponsesFromSession(lookup.record)
	if len(responses) == 0 {
		responses = buildAllStoredSubmitResponses(lookup.record)
	}
	if len(responses) == 0 {
		return s.completeSessionWithZeroAnswers(sessionID, req, lookup, quit)
	}

	submitPayload := models.SubmitQuizRequest{
		UserID:     strconv.Itoa(req.UserID),
		RewardType: req.RewardType,
		QuizTime:   strconv.Itoa(req.QuizTimeSeconds),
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

	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	totalQuestions := lookup.record.TotalQuestions
	if totalQuestions <= 0 {
		totalQuestions = len(submission.Responses)
	}

	correctAnswers := countCorrectResponses(submission)
	baseScore := submission.TotalEarning
	accuracyBonusPercent := getAccuracyBonusPercent(correctAnswers, totalQuestions)
	accuracyPercent := calculateSessionAccuracyPercent(correctAnswers, totalQuestions)
	speedBonusPercent := getSpeedBonusPercent(req.QuizTimeSeconds)
	streakTransition, err := updateDailyStreak(req.UserID, now)
	if err != nil {
		return nil, err
	}
	dailyStreak := streakTransition.currentDays
	streakBonus := getStreakBonusPoints(streakTransition.bonusDays)

	accuracyGain := int(math.Round(float64(baseScore) * (float64(accuracyBonusPercent) / 100.0)))
	speedGain := int(math.Round(float64(baseScore) * (float64(speedBonusPercent) / 100.0)))
	adBonusPoints := req.AdBonuses
	totalPoints := baseScore + accuracyGain + speedGain + adBonusPoints + streakBonus
	amountInNaira, _, finalUSDCAmount, finalUSDTAmount := convertTotalEarningToRewardAmounts(totalPoints)

	testLevel := lookup.record.TestLevel
	status := "completed"
	if quit {
		status = "quit"
	}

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
				"quizTime":            strconv.Itoa(req.QuizTimeSeconds),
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
			quizTime := strconv.Itoa(req.QuizTimeSeconds)
			leaderboardRows := make([]models.QuizLeaderboard, 0, len(submission.Responses))
			for _, item := range submission.Responses {
				leaderboardRows = append(leaderboardRows, models.QuizLeaderboard{
					UserID:         strconv.Itoa(req.UserID),
					QuizID:         item.QuizID.Hex(),
					Subject:        item.Subject,
					TestLevel:      testLevel,
					Score:          intPtr(submission.Score),
					SelectedAnswer: item.SelectedAnswer,
					QuizTime:       &quizTime,
					AccuracyBonus:  &accuracyLabel,
					CorrectAnswer:  item.CorrectAnswer,
					Earning:        item.Earning,
					SubmittedAt:    submission.SubmittedAt,
					CreatedAt:      now,
					UpdatedAt:      now,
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
		"quizTimeSeconds":  req.QuizTimeSeconds,
		"submittedAt":      isoTime(submission.SubmittedAt),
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

	totalQuestions := lookup.record.TotalQuestions
	if totalQuestions <= 0 && len(lookup.record.Questions) > 0 {
		var questions []json.RawMessage
		if err := json.Unmarshal(lookup.record.Questions, &questions); err == nil {
			totalQuestions = len(questions)
		}
	}

	var streakTransition dailyStreakTransition
	if quit {
		// Quitting with zero answered questions should not increment the daily streak.
		var user models.User
		if err := utils.DB.Select("id", "dailyStreak", "lastStreakDate").First(&user, req.UserID).Error; err != nil {
			return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to load user streak")
		}
		current := user.DailyStreak
		if current < 0 {
			current = 0
		}
		streakTransition = dailyStreakTransition{
			previousDays:     current,
			currentDays:      current,
			bonusDays:        0,
			incrementedToday: false,
		}
	} else {
		var err error
		streakTransition, err = updateDailyStreak(req.UserID, now)
		if err != nil {
			return nil, err
		}
	}
	dailyStreak := streakTransition.currentDays
	streakBonus := getStreakBonusPoints(streakTransition.bonusDays)
	totalPoints := streakBonus + req.AdBonuses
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
				"quizTime":            strconv.Itoa(req.QuizTimeSeconds),
				"baseScore":           0,
				"accuracyPercent":     0,
				"correctAnswers":      0,
				"attemptedAnswers":    0,
				"accuracyBonus":       0,
				"speedBonus":          0,
				"streakMultiplier":    streakBonus,
				"adBonuses":           req.AdBonuses,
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
		"quizTimeSeconds":  req.QuizTimeSeconds,
		"submittedAt":      isoTime(now),
		"bonuses": map[string]interface{}{
			"accuracy": map[string]interface{}{"percent": 0, "points": 0},
			"speed":    map[string]interface{}{"percent": 0, "points": 0},
			"streak":   map[string]interface{}{"days": dailyStreak, "points": streakBonus},
			"ads":      map[string]interface{}{"points": req.AdBonuses},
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

func updateDailyStreak(userID int, now time.Time) (dailyStreakTransition, error) {
	var user models.User
	if err := utils.DB.Select("id", "dailyStreak", "lastStreakDate").First(&user, userID).Error; err != nil {
		return dailyStreakTransition{}, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to load user streak")
	}

	transition := computeDailyStreakTransition(user.DailyStreak, user.LastStreakDate, now)
	if !transition.incrementedToday {
		return transition, nil
	}

	if err := utils.DB.Model(&models.User{}).
		Where("id = ?", userID).
		Updates(map[string]interface{}{
			"dailyStreak":         transition.currentDays,
			"lastStreakDate":      now,
			"lastStreakWelcomeAt": now,
		}).Error; err != nil {
		return dailyStreakTransition{}, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to update daily streak")
	}

	return transition, nil
}

type referralFirstTestNotification struct {
	ReferrerID      int
	RefereeUsername string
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

	if err := creditReferralTestBonus(tx, referral.ReferrerID, 10000, "referral_first_test_referrer", "Referral Bonus - First Test", now); err != nil {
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

func creditReferralTestBonus(tx *gorm.DB, userID, points int, pointType, title string, now time.Time) error {
	amountInNaira := float64(points) / float64(getPointsToNairaRate())
	if err := creditSavingsWallet(tx, userID, amountInNaira); err != nil {
		return err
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
		return err
	}

	updatedUser := tx.Model(&models.User{}).
		Where("id = ?", userID).
		Update("lifetime_points", gorm.Expr("lifetime_points + ?", points))
	if updatedUser.Error != nil {
		return updatedUser.Error
	}
	if updatedUser.RowsAffected != 1 {
		return fmt.Errorf("user not found for referral reward user %d", userID)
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
		return err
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
		return err
	}

	return tx.Create(&models.ActivityWallet{
		UserID:      userID,
		Type:        "credit",
		Title:       title,
		Description: title,
		Amount:      amountInNaira,
		Currency:    "NGN",
		Status:      "SUCCESS",
		CreatedAt:   now,
	}).Error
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
