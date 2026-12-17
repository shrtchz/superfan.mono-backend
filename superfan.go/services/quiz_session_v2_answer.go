package services

import (
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"quiz.superfan.com/apis/models"
	"quiz.superfan.com/apis/utils"
)

// StringArray is a custom type that properly implements PostgreSQL array marshaling
type StringArray []string

// Value implements the Valuer interface for database/sql
func (a StringArray) Value() (driver.Value, error) {
	if len(a) == 0 {
		return nil, nil
	}
	// PostgreSQL array format: {val1,val2,val3}
	// Escape quotes in values and wrap in braces
	var escaped []string
	for _, v := range a {
		// Escape double quotes and backslashes
		v = strings.ReplaceAll(v, "\\", "\\\\")
		v = strings.ReplaceAll(v, "\"", "\\\"")
		escaped = append(escaped, fmt.Sprintf(`"%s"`, v))
	}
	return fmt.Sprintf("{%s}", strings.Join(escaped, ",")), nil
}

// Scan implements the Scanner interface for database/sql
func (a *StringArray) Scan(value interface{}) error {
	if value == nil {
		*a = StringArray([]string{})
		return nil
	}

	// Handle string (PostgreSQL array as string)
	if str, ok := value.(string); ok {
		// Parse PostgreSQL array format: {val1,val2,val3}
		str = strings.TrimSpace(str)
		if str == "{}" || str == "" {
			*a = StringArray([]string{})
			return nil
		}

		// Remove outer braces
		if len(str) >= 2 && str[0] == '{' && str[len(str)-1] == '}' {
			str = str[1 : len(str)-1]
		}

		// Split by comma and unescape
		var result []string
		var current strings.Builder
		inQuotes := false

		for i := 0; i < len(str); i++ {
			ch := str[i]
			if ch == '"' && (i == 0 || str[i-1] != '\\') {
				inQuotes = !inQuotes
				continue
			}
			if ch == ',' && !inQuotes {
				result = append(result, current.String())
				current.Reset()
				continue
			}
			if ch == '\\' && i+1 < len(str) {
				// Handle escape sequences
				next := str[i+1]
				if next == '"' || next == '\\' {
					current.WriteByte(next)
					i++
					continue
				}
			}
			current.WriteByte(ch)
		}
		if current.Len() > 0 {
			result = append(result, current.String())
		}
		*a = StringArray(result)
		return nil
	}

	// Handle []byte (raw PostgreSQL data)
	if b, ok := value.([]byte); ok {
		return a.Scan(string(b))
	}

	// Handle sql.NullString
	if ns, ok := value.(sql.NullString); ok {
		if !ns.Valid {
			*a = StringArray([]string{})
			return nil
		}
		return a.Scan(ns.String)
	}

	return fmt.Errorf("cannot scan %T into StringArray", value)
}

var mongoObjectIDPattern = regexp.MustCompile(`^[a-f\d]{24}$`)

type storedSessionAnswer struct {
	QuizID         string    `json:"quizId"`
	SelectedAnswer string    `json:"selectedAnswer"`
	AnsweredAt     time.Time `json:"answeredAt"`
	IsCorrect      bool      `json:"isCorrect,omitempty"`
}

type liveQuizSubmission struct {
	QuizID         string `json:"quizId"`
	SelectedAnswer string `json:"selectedAnswer"`
	SubmittedAt    string `json:"submittedAt"`
}

type JSONB []byte

func (value JSONB) Value() (driver.Value, error) {
	return string(value), nil
}

func (value *JSONB) Scan(source interface{}) error {
	switch source := source.(type) {
	case nil:
		*value = nil
	case []byte:
		*value = append((*value)[:0], source...)
	case string:
		*value = append((*value)[:0], source...)
	default:
		return fmt.Errorf("cannot scan %T into JSONB", source)
	}
	return nil
}

type ongoingLiveQuizRecord struct {
	ID        int         `gorm:"column:id"`
	UserID    string      `gorm:"column:userId"`
	QuizIDs   StringArray `gorm:"column:quizIds;type:text[]"`
	Answers   JSONB       `gorm:"column:answers;type:jsonb"`
	Completed bool        `gorm:"column:completed"`
	CreatedAt time.Time   `gorm:"column:createdAt"`
	UpdatedAt time.Time   `gorm:"column:updatedAt"`
}

func (ongoingLiveQuizRecord) TableName() string {
	return "ongoing_live_quiz"
}

func buildOngoingLiveQuizRecord(userID string, quizIDs StringArray, answersJSON []byte, submittedAt time.Time) ongoingLiveQuizRecord {
	return ongoingLiveQuizRecord{
		UserID:    userID,
		QuizIDs:   quizIDs,
		Answers:   JSONB(answersJSON),
		Completed: false,
		CreatedAt: submittedAt,
		UpdatedAt: submittedAt,
	}
}

func mergeLiveQuizSubmissionAnswers(existingAnswers []byte, quizID, selectedAnswer string, submittedAt time.Time) ([]byte, error) {
	var answers []liveQuizSubmission
	if len(existingAnswers) > 0 {
		if err := json.Unmarshal(existingAnswers, &answers); err != nil {
			return nil, err
		}
	}

	updated := false
	for i := range answers {
		if answers[i].QuizID == quizID {
			answers[i].SelectedAnswer = selectedAnswer
			answers[i].SubmittedAt = submittedAt.UTC().Format(time.RFC3339)
			updated = true
			break
		}
	}
	if !updated {
		answers = append(answers, liveQuizSubmission{
			QuizID:         quizID,
			SelectedAnswer: selectedAnswer,
			SubmittedAt:    submittedAt.UTC().Format(time.RFC3339),
		})
	}

	return json.Marshal(answers)
}

func findLiveQuizSubmission(existingAnswers []byte, quizID string) (liveQuizSubmission, bool, error) {
	var answers []liveQuizSubmission
	if len(existingAnswers) > 0 {
		if err := json.Unmarshal(existingAnswers, &answers); err != nil {
			return liveQuizSubmission{}, false, err
		}
	}

	for _, answer := range answers {
		if answer.QuizID == quizID && strings.TrimSpace(answer.SelectedAnswer) != "" {
			return answer, true, nil
		}
	}

	return liveQuizSubmission{}, false, nil
}

func persistLiveQuizAnswer(userID int, quizID, selectedAnswer string, submittedAt time.Time) (string, bool, error) {
	if utils.DB == nil {
		return selectedAnswer, false, nil
	}

	if quizID == "" || selectedAnswer == "" {
		return selectedAnswer, false, nil
	}

	userIDValue := strconv.Itoa(userID)
	var record ongoingLiveQuizRecord
	queryErr := utils.DB.Where(`"userId" = ? AND "completed" = ?`, userIDValue, false).First(&record).Error
	if queryErr != nil && !errors.Is(queryErr, gorm.ErrRecordNotFound) {
		return "", false, queryErr
	}

	if !errors.Is(queryErr, gorm.ErrRecordNotFound) {
		existing, found, findErr := findLiveQuizSubmission([]byte(record.Answers), quizID)
		if findErr != nil {
			return "", false, findErr
		}
		if found {
			return existing.SelectedAnswer, true, nil
		}
	}

	answersJSON, mergeErr := mergeLiveQuizSubmissionAnswers([]byte(record.Answers), quizID, selectedAnswer, submittedAt)
	if mergeErr != nil {
		return "", false, mergeErr
	}

	quizIDs := StringArray(append([]string(nil), record.QuizIDs...))
	if !containsString(quizIDs, quizID) {
		quizIDs = append(quizIDs, quizID)
	}

	if errors.Is(queryErr, gorm.ErrRecordNotFound) {
		recordToCreate := buildOngoingLiveQuizRecord(userIDValue, quizIDs, answersJSON, submittedAt)
		if err := utils.DB.Create(&recordToCreate).Error; err != nil {
			return "", false, err
		}
		return selectedAnswer, false, nil
	}

	if err := utils.DB.Model(&record).Updates(map[string]interface{}{
		"quizIds":   quizIDs,
		"answers":   JSONB(answersJSON),
		"updatedAt": submittedAt,
	}).Error; err != nil {
		return "", false, err
	}
	return selectedAnswer, false, nil
}

func shouldCreateLiveQuizRecord(queryErr error) bool {
	return errors.Is(queryErr, gorm.ErrRecordNotFound)
}

func containsString(values StringArray, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

func ensureSessionAcceptsAnswers(lookup *activeSessionLookup) error {
	if lookup.expired {
		return utils.NewAppError(http.StatusGone, "SESSION_EXPIRED", "Quiz session has expired.")
	}

	record := lookup.record
	hasStarted := sessionHasStarted(record) || record.StartedAt != nil || (record.QuizAttempt != nil && record.QuizAttempt.IsStarted)
	if !hasStarted {
		return utils.NewAppError(http.StatusBadRequest, "SESSION_NOT_IN_PROGRESS", "Please begin the quiz before submitting answers.")
	}

	return nil
}

func parseStoredSessionAnswers(raw json.RawMessage) []storedSessionAnswer {
	if len(raw) == 0 {
		return []storedSessionAnswer{}
	}

	var answers []storedSessionAnswer
	if err := json.Unmarshal(raw, &answers); err != nil {
		return []storedSessionAnswer{}
	}
	return answers
}

func findQuestionInSession(record *models.OngoingQuiz, questionID string) (map[string]interface{}, error) {
	questions := normalizeStoredQuestions(record.Questions)
	for _, question := range questions {
		if question.ID == questionID {
			return map[string]interface{}{
				"id":             question.ID,
				"question":       question.Text,
				"options":        question.Options,
				"earning":        fmt.Sprint(question.Earning),
				"testLevel":      question.Level,
				"englishMeaning": question.EnglishMeaning,
			}, nil
		}
	}

	items := []map[string]interface{}{}
	if err := json.Unmarshal(record.Questions, &items); err == nil {
		for _, item := range items {
			id := stringField(item, "id")
			if id == "" {
				id = stringField(item, "_id")
			}
			if id == questionID {
				return item, nil
			}
		}
	}

	return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_QUESTION", "Question does not belong to this session.")
}

func normalizeAnswerText(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}

func answersMatch(selectedAnswer string, correctAnswer string) bool {
	return normalizeAnswerText(selectedAnswer) == normalizeAnswerText(correctAnswer)
}

func gradeAnswer(selectedAnswer, correctAnswer string, options []string) bool {
	if answersMatch(selectedAnswer, correctAnswer) {
		return true
	}

	correctIndex := resolveCorrectOptionIndex(correctAnswer, options)
	if correctIndex < 0 {
		return false
	}

	if len(options) > correctIndex && answersMatch(selectedAnswer, options[correctIndex]) {
		return true
	}

	normalizedSelected := strings.TrimSpace(strings.ToLower(selectedAnswer))
	if len(normalizedSelected) >= 1 {
		letter := normalizedSelected[0]
		if letter >= 'a' && letter <= 'z' {
			return int(letter-'a') == correctIndex
		}
	}

	return false
}

func resolveCorrectOptionIndex(correctAnswer string, options []string) int {
	normalizedCorrect := normalizeAnswerText(correctAnswer)
	for index, option := range options {
		if normalizeAnswerText(option) == normalizedCorrect {
			return index
		}
	}

	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(normalizedCorrect, "option"), " "))
	if len(trimmed) == 1 {
		letter := trimmed[0]
		if letter == 'e' && len(options) == 4 {
			return 3
		}
		if letter >= 'a' && letter <= 'z' {
			index := int(letter - 'a')
			if index >= 0 && index < len(options) {
				return index
			}
		}
	}

	return -1
}

func buildCorrectAnswerDisplay(correctAnswer string, options []string) string {
	if index := resolveCorrectOptionIndex(correctAnswer, options); index >= 0 {
		letter := string(rune('A' + index))
		return fmt.Sprintf("%s. %s", letter, options[index])
	}
	return correctAnswer
}

func questionEarningValue(question map[string]interface{}, isCorrect bool) int {
	if !isCorrect {
		return 0
	}
	raw := stringField(question, "earning")
	if raw == "" {
		return 0
	}
	var earning int
	fmt.Sscanf(strings.TrimSpace(raw), "%d", &earning)
	return earning
}

func questionEnglishMeaning(question map[string]interface{}) string {
	for _, key := range []string{"englishMeaning", "EnglishMeaning", "english_meaning", "meaning"} {
		if value := strings.TrimSpace(stringField(question, key)); value != "" {
			return value
		}
	}
	return ""
}

func resolveSelectedOptionIndex(selectedAnswer string, options []string) int {
	normalized := normalizeAnswerText(selectedAnswer)
	for index, option := range options {
		if normalizeAnswerText(option) == normalized {
			return index
		}
	}
	if len(normalized) == 1 {
		letter := normalized[0]
		if letter >= 'a' && letter <= 'z' {
			index := int(letter - 'a')
			if index >= 0 && index < len(options) {
				return index
			}
		}
	}
	return -1
}

func optionLetter(index int) string {
	if index < 0 {
		return ""
	}
	return string(rune('A' + index))
}

func buildAnswerFeedback(
	question map[string]interface{},
	questionID string,
	selectedAnswer string,
	correctAnswer string,
	correctDisplay string,
	options []string,
	isCorrect bool,
	earning int,
	answeredAt time.Time,
) models.SavedAnswerV2Feedback {
	correctIndex := resolveCorrectOptionIndex(correctAnswer, options)
	chosenIndex := resolveSelectedOptionIndex(selectedAnswer, options)

	correctWord := correctAnswer
	if correctIndex >= 0 && correctIndex < len(options) {
		correctWord = options[correctIndex]
	}

	meaning := questionEnglishMeaning(question)
	englishWord := meaning
	if englishWord == "" {
		englishWord = correctWord
	}

	return models.SavedAnswerV2Feedback{
		QuestionID:           questionID,
		SelectedAnswer:       selectedAnswer,
		IsCorrect:            isCorrect,
		CorrectAnswer:        correctAnswer,
		CorrectAnswerDisplay: correctDisplay,
		ChosenOptionID:       optionLetter(chosenIndex),
		CorrectOptionID:      optionLetter(correctIndex),
		ChosenOptionIndex:    chosenIndex,
		CorrectOptionIndex:   correctIndex,
		CorrectWord:          correctWord,
		CorrectMeaning:       meaning,
		EnglishWord:          englishWord,
		Earning:              earning,
		PointsAwarded:        earning,
		AnsweredAt:           isoTime(answeredAt),
	}
}

func sessionTotalQuestions(record *models.OngoingQuiz) int {
	if record.TotalQuestions > 0 {
		return record.TotalQuestions
	}
	return len(normalizeStoredQuestions(record.Questions))
}

func sessionEarnedPoints(record *models.OngoingQuiz, answers []storedSessionAnswer) int {
	total := 0
	for _, answer := range answers {
		if !answer.IsCorrect {
			continue
		}
		question, err := findQuestionInSession(record, answer.QuizID)
		if err != nil {
			continue
		}
		total += questionEarningValue(question, true)
	}
	return total
}

func sameLagosDay(a, b time.Time) bool {
	location := lagosLocation()
	left := a.In(location)
	right := b.In(location)
	return left.Year() == right.Year() && left.Month() == right.Month() && left.Day() == right.Day()
}

type tierDefinition struct {
	name      string
	threshold int
}

var duduTiers = []tierDefinition{
	{name: "Bronze", threshold: 10000},
	{name: "Silver", threshold: 50000},
	{name: "Gold", threshold: 100000},
	{name: "Platinum", threshold: 250000},
	{name: "Legend", threshold: 500000},
}

func tierForPoints(points int) (current tierDefinition, next tierDefinition, hasCurrent bool, hasNext bool) {
	for _, tier := range duduTiers {
		if points >= tier.threshold {
			current = tier
			hasCurrent = true
		}
	}
	for _, tier := range duduTiers {
		if points < tier.threshold {
			next = tier
			hasNext = true
			break
		}
	}
	return current, next, hasCurrent, hasNext
}

func (s *QuizSessionV2Service) buildStreakProgress(userID int, priorAnswers []storedSessionAnswer, questionID string, isCorrect bool, now time.Time) *models.SessionV2StreakProgress {
	var user models.User
	if err := utils.DB.Select("id", "dailyStreak", "lastStreakDate").First(&user, userID).Error; err != nil {
		log.Printf("[SaveAnswerV2] failed to load streak for user=%d: %v", userID, err)
		return nil
	}

	progress := &models.SessionV2StreakProgress{}
	alreadyCountedToday := user.LastStreakDate != nil && sameLagosDay(*user.LastStreakDate, now)
	if alreadyCountedToday {
		progress.Days = user.DailyStreak
		return progress
	}
	if !isCorrect {
		return progress
	}

	progress.Days = 1
	if user.LastStreakDate != nil && sameLagosDay(*user.LastStreakDate, now.AddDate(0, 0, -1)) {
		progress.Days = user.DailyStreak + 1
	}

	priorCorrectToday := false
	for _, answer := range priorAnswers {
		if answer.QuizID == questionID || !answer.IsCorrect {
			continue
		}
		if sameLagosDay(answer.AnsweredAt, now) {
			priorCorrectToday = true
			break
		}
	}
	progress.IsFirstCorrectToday = !priorCorrectToday
	return progress
}

func (s *QuizSessionV2Service) buildTierProgress(userID int, priorPoints int, pointsAwarded int) *models.SessionV2TierProgress {
	var total struct {
		Total int
	}
	if err := utils.DB.Model(&models.Point{}).
		Select(`COALESCE(SUM("points"), 0) AS total`).
		Where(`"userId" = ?`, userID).
		Scan(&total).Error; err != nil {
		log.Printf("[SaveAnswerV2] failed to load lifetime points for user=%d: %v", userID, err)
		return nil
	}

	if priorPoints < 0 {
		priorPoints = 0
	}
	if pointsAwarded < 0 {
		pointsAwarded = 0
	}
	lifetimeAfter := total.Total + priorPoints + pointsAwarded

	beforeTier, _, hasBefore, _ := tierForPoints(total.Total)
	afterTier, nextTier, hasAfter, hasNext := tierForPoints(lifetimeAfter)

	progress := &models.SessionV2TierProgress{
		LifetimePoints: lifetimeAfter,
		PercentToNext:  100,
	}
	if hasAfter {
		progress.Current = afterTier.name
	}
	if hasNext {
		floor := 0
		if hasAfter {
			floor = afterTier.threshold
		}
		progress.Next = nextTier.name
		progress.PointsToNext = nextTier.threshold - lifetimeAfter
		if progress.PointsToNext < 0 {
			progress.PointsToNext = 0
		}
		tierRange := nextTier.threshold - floor
		percent := 0.0
		if tierRange > 0 {
			percent = float64(lifetimeAfter-floor) / float64(tierRange) * 100
		}
		progress.PercentToNext = math.Round(math.Min(100, math.Max(0, percent))*10) / 10
	}

	progress.JustCrossed = hasAfter && (!hasBefore || beforeTier.name != afterTier.name)
	return progress
}

// SaveAnswer persists one answer and returns immediate feedback.
func (s *QuizSessionV2Service) SaveAnswer(sessionID string, req models.SaveAnswerV2Request) (*models.SaveAnswerV2Result, error) {
	if utils.DB == nil {
		return nil, utils.NewAppError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "postgres is not configured")
	}

	questionID := strings.TrimSpace(req.QuestionID)
	selectedAnswer := strings.TrimSpace(req.SelectedAnswer)
	if !mongoObjectIDPattern.MatchString(questionID) {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_QUESTION", "questionId must be a valid quiz id.")
	}
	if selectedAnswer == "" {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_ANSWER", "selectedAnswer is required.")
	}

	if _, err := s.loadUser(req.UserID); err != nil {
		return nil, err
	}

	lookup, err := loadSessionByID(sessionID, req.UserID, false)
	if err != nil {
		return nil, err
	}

	if err := ensureSessionAcceptsAnswers(lookup); err != nil {
		return nil, err
	}

	question, err := findQuestionInSession(lookup.record, questionID)
	if err != nil {
		return nil, err
	}

	answerPayload, err := s.quizService.GetQuizAnswerById(questionID)
	if err != nil {
		return nil, utils.NewAppError(http.StatusUnprocessableEntity, "ANSWER_LOOKUP_FAILED", "Unable to verify answer for this question.")
	}

	correctAnswer := stringField(answerPayload, "answer")
	if correctAnswer == "" {
		return nil, utils.NewAppError(http.StatusUnprocessableEntity, "ANSWER_LOOKUP_FAILED", "Correct answer was not found for this question.")
	}

	options := stringSliceField(question["options"])
	isCorrect := gradeAnswer(selectedAnswer, correctAnswer, options)
	correctDisplay := buildCorrectAnswerDisplay(correctAnswer, options)
	earning := questionEarningValue(question, isCorrect)

	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	var (
		currentIndex     int
		answersCount     int
		alreadySubmitted bool
		existingAnswer   storedSessionAnswer
		lockedRecord     models.OngoingQuiz
	)
	if err := utils.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, req.UserID, false).
			First(&lockedRecord).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return utils.NewAppError(http.StatusConflict, "SESSION_ALREADY_COMPLETED", "Quiz session has already been completed.")
			}
			return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to lock quiz session")
		}

		answers := parseStoredSessionAnswers(lockedRecord.Answers)
		for _, answer := range answers {
			if answer.QuizID == questionID && strings.TrimSpace(answer.SelectedAnswer) != "" {
				alreadySubmitted = true
				existingAnswer = answer
				currentIndex = len(answers)
				answersCount = len(answers)
				return nil
			}
		}

		answers = append(answers, storedSessionAnswer{
			QuizID:         questionID,
			SelectedAnswer: selectedAnswer,
			AnsweredAt:     now,
			IsCorrect:      isCorrect,
		})

		answersJSON, marshalErr := json.Marshal(answers)
		if marshalErr != nil {
			return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to persist answer")
		}

		currentIndex = len(answers)
		answersCount = len(answers)
		if err := tx.Model(&models.OngoingQuiz{}).
			Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, req.UserID, false).
			Updates(map[string]interface{}{
				"answers":      json.RawMessage(answersJSON),
				"currentIndex": currentIndex,
				"updatedAt":    now,
			}).Error; err != nil {
			return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to save answer")
		}
		return nil
	}); err != nil {
		return nil, err
	}

	totalQuestions := sessionTotalQuestions(&lockedRecord)

	if alreadySubmitted {
		alreadySubmittedCorrect := gradeAnswer(existingAnswer.SelectedAnswer, correctAnswer, options)
		alreadySubmittedEarning := questionEarningValue(question, alreadySubmittedCorrect)
		priorAnswers := parseStoredSessionAnswers(lockedRecord.Answers)

		feedback := buildAnswerFeedback(
			question,
			questionID,
			existingAnswer.SelectedAnswer,
			correctAnswer,
			correctDisplay,
			options,
			alreadySubmittedCorrect,
			alreadySubmittedEarning,
			existingAnswer.AnsweredAt,
		)
		feedback.QuestionIndex = answersCount
		feedback.TotalQuestions = totalQuestions

		return &models.SaveAnswerV2Result{
			Answer: feedback,
			Session: models.SaveAnswerV2Session{
				ID:             sessionID,
				CurrentIndex:   currentIndex,
				AnswersCount:   answersCount,
				IsLastQuestion: answersCount >= totalQuestions,
				Status:         deriveSessionStatus(&lockedRecord, false),
			},
			Streak:           s.buildStreakProgress(req.UserID, priorAnswers, questionID, alreadySubmittedCorrect, now),
			Tier:             s.buildTierProgress(req.UserID, sessionEarnedPoints(&lockedRecord, priorAnswers), 0),
			AlreadySubmitted: true,
		}, nil
	}

	feedback := buildAnswerFeedback(
		question,
		questionID,
		selectedAnswer,
		correctAnswer,
		correctDisplay,
		options,
		isCorrect,
		earning,
		now,
	)
	feedback.QuestionIndex = currentIndex
	feedback.TotalQuestions = totalQuestions

	priorAnswers := parseStoredSessionAnswers(lockedRecord.Answers)
	return &models.SaveAnswerV2Result{
		Answer: feedback,
		Session: models.SaveAnswerV2Session{
			ID:             sessionID,
			CurrentIndex:   currentIndex,
			AnswersCount:   answersCount,
			IsLastQuestion: currentIndex >= totalQuestions,
			Status:         deriveSessionStatus(&lockedRecord, false),
		},
		Streak: s.buildStreakProgress(req.UserID, priorAnswers, questionID, isCorrect, now),
		Tier:   s.buildTierProgress(req.UserID, sessionEarnedPoints(&lockedRecord, priorAnswers), earning),
	}, nil
}

// SaveAnswersBatch grades and persists multiple buffered answers in a single locked transaction.
func (s *QuizSessionV2Service) SaveAnswersBatch(sessionID string, req models.SaveAnswersBatchV2Request) (*models.SaveAnswersBatchV2Result, error) {
	if utils.DB == nil {
		return nil, utils.NewAppError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "postgres is not configured")
	}

	if strings.TrimSpace(sessionID) == "" {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_REQUEST", "sessionId is required")
	}

	if _, err := s.loadUser(req.UserID); err != nil {
		return nil, err
	}

	lookup, err := loadSessionByID(sessionID, req.UserID, false)
	if err != nil {
		return nil, err
	}

	if err := ensureSessionAcceptsAnswers(lookup); err != nil {
		return nil, err
	}

	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	type gradedItem struct {
		questionID     string
		selectedAnswer string
		isCorrect      bool
	}
	graded := make([]gradedItem, 0, len(req.Answers))
	seen := make(map[string]bool, len(req.Answers))

	for _, item := range req.Answers {
		qID := strings.TrimSpace(item.QuestionID)
		sel := strings.TrimSpace(item.SelectedAnswer)
		if qID == "" || sel == "" || seen[qID] {
			continue
		}
		seen[qID] = true

		question, qErr := findQuestionInSession(lookup.record, qID)
		if qErr != nil {
			return nil, qErr
		}
		answerPayload, aErr := s.quizService.GetQuizAnswerById(qID)
		if aErr != nil {
			return nil, utils.NewAppError(http.StatusUnprocessableEntity, "ANSWER_LOOKUP_FAILED", "Unable to verify answer for this question.")
		}
		correctAnswer := stringField(answerPayload, "answer")
		if correctAnswer == "" {
			return nil, utils.NewAppError(http.StatusUnprocessableEntity, "ANSWER_LOOKUP_FAILED", "Correct answer was not found for this question.")
		}
		options := stringSliceField(question["options"])
		graded = append(graded, gradedItem{
			questionID:     qID,
			selectedAnswer: sel,
			isCorrect:      gradeAnswer(sel, correctAnswer, options),
		})
	}

	var (
		savedCount   int
		currentIndex int
		answersCount int
		lockedRecord models.OngoingQuiz
	)
	if err := utils.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, req.UserID, false).
			First(&lockedRecord).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return utils.NewAppError(http.StatusConflict, "SESSION_ALREADY_COMPLETED", "Quiz session has already been completed.")
			}
			return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to lock quiz session")
		}

		answers := parseStoredSessionAnswers(lockedRecord.Answers)
		existing := make(map[string]bool, len(answers))
		for _, a := range answers {
			if strings.TrimSpace(a.SelectedAnswer) != "" {
				existing[a.QuizID] = true
			}
		}

		for _, g := range graded {
			if existing[g.questionID] {
				continue
			}
			existing[g.questionID] = true
			answers = append(answers, storedSessionAnswer{
				QuizID:         g.questionID,
				SelectedAnswer: g.selectedAnswer,
				AnsweredAt:     now,
				IsCorrect:      g.isCorrect,
			})
			savedCount++
		}

		currentIndex = len(answers)
		answersCount = len(answers)
		if savedCount == 0 {
			return nil
		}

		answersJSON, marshalErr := json.Marshal(answers)
		if marshalErr != nil {
			return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to persist answers")
		}

		if err := tx.Model(&models.OngoingQuiz{}).
			Where(`"id" = ? AND "userId" = ? AND "isCompleted" = ?`, sessionID, req.UserID, false).
			Updates(map[string]interface{}{
				"answers":      json.RawMessage(answersJSON),
				"currentIndex": currentIndex,
				"updatedAt":    now,
			}).Error; err != nil {
			return utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to save answers batch")
		}
		return nil
	}); err != nil {
		return nil, err
	}

	return &models.SaveAnswersBatchV2Result{
		SavedCount: savedCount,
		Session: models.SaveAnswerV2Session{
			ID:             sessionID,
			CurrentIndex:   currentIndex,
			AnswersCount:   answersCount,
			IsLastQuestion: currentIndex >= lockedRecord.TotalQuestions,
			Status:         deriveSessionStatus(&lockedRecord, false),
		},
	}, nil
}

// GradeLiveAnswer grades a single live quiz answer without requiring an ongoing session.
// This is used for live-quiz submissions that should not be correlated with Postgres sessions.
func (s *QuizSessionV2Service) GradeLiveAnswer(req models.SaveAnswerV2Request) (*models.SaveAnswerV2Result, error) {
	if _, err := s.loadUser(req.UserID); err != nil {
		return nil, err
	}

	questionID := strings.TrimSpace(req.QuestionID)
	selectedAnswer := strings.TrimSpace(req.SelectedAnswer)
	if !mongoObjectIDPattern.MatchString(questionID) {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_QUESTION", "questionId must be a valid quiz id.")
	}
	if selectedAnswer == "" {
		return nil, utils.NewAppError(http.StatusBadRequest, "INVALID_ANSWER", "selectedAnswer is required.")
	}

	now, err := lagosNow()
	if err != nil {
		return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to resolve timezone")
	}

	liveQuiz, liveErr := s.quizService.GetLiveQuiz(questionID)
	if liveErr == nil && liveQuiz != nil {
		if !liveQuiz.QuizScheduleDate.IsZero() && now.Before(liveQuiz.QuizScheduleDate) {
			return nil, utils.NewAppError(http.StatusBadRequest, "QUIZ_NOT_STARTED", "Submission window is not open yet.")
		}
		if !liveQuiz.QuizFinishDate.IsZero() && !now.Before(liveQuiz.QuizFinishDate) {
			return nil, utils.NewAppError(http.StatusForbidden, "QUIZ_WINDOW_CLOSED", "Submission window has closed for this live quiz.")
		}
	}

	answerPayload, err := s.quizService.GetQuizAnswerById(questionID)
	question := map[string]interface{}{}
	var correctAnswer string
	var options []string
	if err != nil {
		if liveErr != nil || liveQuiz == nil {
			return nil, utils.NewAppError(http.StatusUnprocessableEntity, "ANSWER_LOOKUP_FAILED", "Unable to verify answer for this question.")
		}
		correctAnswer = liveQuiz.Answer
		options = liveQuiz.Options
	} else {
		correctAnswer = stringField(answerPayload, "answer")
		if opts, ok := answerPayload["options"]; ok {
			question["options"] = opts
		}
	}

	if correctAnswer == "" {
		return nil, utils.NewAppError(http.StatusUnprocessableEntity, "ANSWER_LOOKUP_FAILED", "Correct answer was not found for this question.")
	}

	if len(options) == 0 {
		options = stringSliceField(question["options"])
	}

	isCorrect := gradeAnswer(selectedAnswer, correctAnswer, options)
	correctDisplay := buildCorrectAnswerDisplay(correctAnswer, options)
	earning := questionEarningValue(question, isCorrect)

	// if err := persistLiveQuizAnswer(req.UserID, questionID, selectedAnswer, now); err != nil {
	// 	return nil, utils.NewAppError(http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "failed to persist live quiz answer")
	// }
	submittedAnswer, alreadySubmitted, err := persistLiveQuizAnswer(
		req.UserID,
		questionID,
		selectedAnswer,
		now,
	)
	if err != nil {
		return nil, utils.NewAppError(
			http.StatusInternalServerError,
			"INTERNAL_SERVER_ERROR",
			fmt.Sprintf("failed to persist live quiz answer: %v", err),
		)
	}
	if alreadySubmitted {
		selectedAnswer = submittedAnswer
		isCorrect = gradeAnswer(selectedAnswer, correctAnswer, options)
		earning = questionEarningValue(question, isCorrect)
	}

	// Return a result without mutating Postgres session state.
	return &models.SaveAnswerV2Result{
		Answer: buildAnswerFeedback(
			question,
			questionID,
			selectedAnswer,
			correctAnswer,
			correctDisplay,
			options,
			isCorrect,
			earning,
			now,
		),
		Session: models.SaveAnswerV2Session{
			ID:             "",
			CurrentIndex:   0,
			AnswersCount:   0,
			IsLastQuestion: false,
			Status:         "live",
		},
		AlreadySubmitted: alreadySubmitted,
	}, nil
}

func buildSubmitResponsesFromSession(record *models.OngoingQuiz) []models.QuizAnswerRequest {
	answers := parseStoredSessionAnswers(record.Answers)
	responses := make([]models.QuizAnswerRequest, 0, len(answers))
	for _, answer := range answers {
		quizID := strings.TrimSpace(answer.QuizID)
		selected := strings.TrimSpace(answer.SelectedAnswer)
		if quizID == "" || selected == "" || !mongoObjectIDPattern.MatchString(quizID) {
			continue
		}
		responses = append(responses, models.QuizAnswerRequest{
			QuizID:         quizID,
			SelectedAnswer: selected,
		})
	}
	return responses
}

func buildAllStoredSubmitResponses(record *models.OngoingQuiz) []models.QuizAnswerRequest {
	answers := parseStoredSessionAnswers(record.Answers)
	responses := make([]models.QuizAnswerRequest, 0, len(answers))
	for _, answer := range answers {
		quizID := strings.TrimSpace(answer.QuizID)
		selected := strings.TrimSpace(answer.SelectedAnswer)
		if quizID == "" || selected == "" {
			continue
		}
		responses = append(responses, models.QuizAnswerRequest{
			QuizID:         quizID,
			SelectedAnswer: selected,
		})
	}
	return responses
}

func mapSubmissionResponses(submission models.QuizSubmission) []map[string]interface{} {
	items := make([]map[string]interface{}, 0, len(submission.Responses))
	for _, response := range submission.Responses {
		items = append(items, map[string]interface{}{
			"questionId":     response.QuizID.Hex(),
			"quizId":         response.QuizID.Hex(),
			"selectedAnswer": response.SelectedAnswer,
			"correctAnswer":  response.CorrectAnswer,
			"isCorrect":      response.IsCorrect,
			"earning":        response.Earning,
			"subject":        response.Subject,
		})
	}
	return items
}

func countCorrectResponses(submission models.QuizSubmission) int {
	total := 0
	for _, response := range submission.Responses {
		if response.IsCorrect {
			total++
		}
	}
	return total
}
