package services

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"quiz.superfan.com/apis/utils"
)

var (
	quizQuestionCounts      = []int{5, 10, 15, 20, 25, 30}
	quizDurationGridMinutes = []int{5, 10, 15, 20, 25, 30}
)

const (
	minQuizSecondsPerQuestion = 24
	maxQuizSecondsPerQuestion = 60
	defaultQuizQuestionCount  = 10
	defaultQuizDurationMinute = 5
)

func isAllowedQuizQuestionCount(questionCount int) bool {
	for _, allowed := range quizQuestionCounts {
		if allowed == questionCount {
			return true
		}
	}
	return false
}

func allowedQuizDurations(questionCount int) []int {
	if questionCount <= 0 {
		return append([]int(nil), quizDurationGridMinutes...)
	}

	minSeconds := questionCount * minQuizSecondsPerQuestion
	maxSeconds := questionCount * maxQuizSecondsPerQuestion
	allowed := make([]int, 0, len(quizDurationGridMinutes))
	for _, minutes := range quizDurationGridMinutes {
		seconds := minutes * 60
		if seconds >= minSeconds && seconds <= maxSeconds {
			allowed = append(allowed, minutes)
		}
	}
	return allowed
}

func isValidQuizTimePair(questionCount int, durationMinutes int) bool {
	if !isAllowedQuizQuestionCount(questionCount) {
		return false
	}
	for _, allowed := range allowedQuizDurations(questionCount) {
		if allowed == durationMinutes {
			return true
		}
	}
	return false
}

func parseQuizQuestionPreference(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultQuizQuestionCount, nil
	}

	normalized := strings.TrimPrefix(strings.ToUpper(trimmed), "Q")
	parsed, err := strconv.Atoi(normalized)
	if err != nil || !isAllowedQuizQuestionCount(parsed) {
		return 0, utils.NewAppError(
			http.StatusBadRequest,
			"INVALID_PARAM",
			"invalid questionPreference: allowed question counts are 5, 10, 15, 20, 25, or 30",
		)
	}
	return parsed, nil
}

func parseQuizTimePreference(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultQuizDurationMinute, nil
	}

	upper := strings.ToUpper(trimmed)
	if upper == "UNLIMITED" || upper == "TIMEFREE" {
		return 0, utils.NewAppError(
			http.StatusBadRequest,
			"INVALID_PARAM",
			"untimed quizzes are not supported; timed quizzes allow 24-60 seconds per question",
		)
	}

	normalized := strings.TrimPrefix(upper, "T")
	parsed, err := strconv.Atoi(normalized)
	if err != nil || parsed <= 0 {
		return 0, utils.NewAppError(
			http.StatusBadRequest,
			"INVALID_PARAM",
			"invalid timePreference: must be a timed duration in minutes such as '5', '10', or 'T15'",
		)
	}
	return parsed, nil
}

func resolveQuizTimePair(questionPreference string, timePreference string) (int, int, error) {
	questionCount, err := parseQuizQuestionPreference(questionPreference)
	if err != nil {
		return 0, 0, err
	}
	durationMinutes, err := parseQuizTimePreference(timePreference)
	if err != nil {
		return 0, 0, err
	}

	if !isValidQuizTimePair(questionCount, durationMinutes) {
		return 0, 0, utils.NewAppError(
			http.StatusBadRequest,
			"INVALID_PARAM",
			fmt.Sprintf(
				"invalid quiz duration: %d minutes is not allowed for %d questions; timed quizzes allow 24-60 seconds per question in 5-minute steps",
				durationMinutes,
				questionCount,
			),
		)
	}

	return questionCount, durationMinutes, nil
}
