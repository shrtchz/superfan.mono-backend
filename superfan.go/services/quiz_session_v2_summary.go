package services

import (
	"log"
	"math"
	"net/http"
	"strconv"
	"strings"

	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/utils"
)

// GetSummary returns the completed-test summary for a finished session.
func (s *QuizSessionV2Service) GetSummary(sessionID string, userID int) (*models.SessionV2SummaryResult, error) {
	if utils.DB == nil {
		return nil, utils.NewAppError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "postgres is not configured")
	}

	lookup, err := loadSessionByID(sessionID, userID, true)
	if err != nil {
		return nil, err
	}
	record := lookup.record
	if !record.IsCompleted {
		return nil, utils.NewAppError(http.StatusConflict, "SESSION_NOT_COMPLETED", "Quiz session has not been completed yet.")
	}

	total := sessionTotalQuestions(record)
	if total <= 0 {
		total = len(parseStoredSessionAnswers(record.Answers))
	}

	correct := 0
	if record.CorrectAnswers != nil {
		correct = *record.CorrectAnswers
	} else {
		for _, answer := range parseStoredSessionAnswers(record.Answers) {
			if answer.IsCorrect {
				correct++
			}
		}
	}

	accuracyPercent := 0
	if record.AccuracyPercent != nil {
		accuracyPercent = *record.AccuracyPercent
	} else {
		accuracyPercent = calculateSessionAccuracyPercent(correct, total)
	}

	timeTakenSeconds := 0
	if record.QuizTime != nil {
		if parsed, parseErr := strconv.Atoi(strings.TrimSpace(*record.QuizTime)); parseErr == nil && parsed >= 0 {
			timeTakenSeconds = parsed
		}
	}

	totalPoints := record.TotalEarning
	totalNaira := 0.0
	if record.TotalEarninginNaira != nil {
		totalNaira = *record.TotalEarninginNaira
	} else if totalPoints > 0 {
		totalNaira = float64(totalPoints) / float64(getPointsToNairaRate())
	}

	return &models.SessionV2SummaryResult{
		Correct:          correct,
		Total:            total,
		AccuracyPercent:  accuracyPercent,
		TimeTakenSeconds: timeTakenSeconds,
		Points: models.SessionV2PointsBreakdown{
			BaseScore:        intOrZero(record.BaseScore),
			AccuracyBonus:    intOrZero(record.AccuracyBonus),
			SpeedBonus:       intOrZero(record.SpeedBonus),
			StreakMultiplier: intOrZero(record.StreakMultiplier),
			AdBonuses:        intOrZero(record.AdBonuses),
			TotalPoints:      totalPoints,
		},
		TotalNaira: math.Round(totalNaira*100) / 100,
		StreakDays: streakDaysForSummary(userID, record),
	}, nil
}

func intOrZero(value *int) int {
	if value == nil {
		return 0
	}
	return *value
}

func streakDaysForSummary(userID int, record *models.OngoingQuiz) int {
	var user models.User
	if err := utils.DB.Select("id", "dailyStreak", "lastStreakDate").First(&user, userID).Error; err != nil {
		log.Printf("[GetSummaryV2] failed to load streak for user=%d: %v", userID, err)
		return 0
	}
	if user.LastStreakDate == nil {
		return 0
	}

	completedAt := record.CompletedAt
	if completedAt == nil {
		now, err := lagosNow()
		if err != nil {
			return 0
		}
		completedAt = &now
	}
	if !sameLagosDay(*user.LastStreakDate, *completedAt) {
		return 0
	}
	return user.DailyStreak
}
