package models

// CreateSessionV2Result is returned by POST /v2/quiz/sessions.
type CreateSessionV2Result struct {
	Session        SessionV2 `json:"session"`
	HasOngoingQuiz bool      `json:"hasOngoingQuiz"`
	Created        bool      `json:"created"`
}

// CreateSessionV2Request is the body for POST /v2/quiz/sessions.
type CreateSessionV2Request struct {
	UserID          int                   `json:"userId" binding:"required,min=1"`
	Mode            string                `json:"mode,omitempty" binding:"omitempty"`
	SubmissionMode  string                `json:"submissionMode" binding:"omitempty,oneof=interval end_of_quiz"`
	Preferences        *SessionV2Preferences `json:"preferences"`
	ReplaceExisting    bool                  `json:"replaceExisting"`
	ReplaceIfUnstarted bool                  `json:"replaceIfUnstarted"`
}

// SessionV2Preferences applies when mode is "custom".
type SessionV2Preferences struct {
	Language      string `json:"language"`
	Subject       string `json:"subject"`
	Level         string `json:"level"`
	QuestionCount int    `json:"questionCount"`
	TimerMinutes  *int   `json:"timerMinutes"`
}

// BeginSessionV2Request is the body for PATCH /v2/quiz/sessions/:sessionId/begin.
type BeginSessionV2Request struct {
	UserID int `json:"userId" binding:"required,min=1"`
}

// SaveAnswerV2Request is the body for PATCH /v2/quiz/sessions/:sessionId/answers.
type SaveAnswerV2Request struct {
	UserID         int    `json:"userId" binding:"required,min=1"`
	QuestionID     string `json:"questionId" binding:"required"`
	SelectedAnswer string `json:"selectedAnswer" binding:"required"`
}

type SaveAnswerBatchItem struct {
	QuestionID     string `json:"questionId" binding:"required"`
	SelectedAnswer string `json:"selectedAnswer" binding:"required"`
}

// SaveAnswersBatchV2Request is the body for PATCH /v2/quiz/sessions/:sessionId/answers/batch.
type SaveAnswersBatchV2Request struct {
	UserID  int                   `json:"userId" binding:"required,min=1"`
	Answers []SaveAnswerBatchItem `json:"answers" binding:"required,min=1,dive"`
}

type SaveAnswersBatchV2Result struct {
	SavedCount int                 `json:"savedCount"`
	Session    SaveAnswerV2Session `json:"session"`
}

// SaveAnswerV2Result is returned after saving an answer.
type SaveAnswerV2Result struct {
	Answer           SavedAnswerV2Feedback    `json:"answer"`
	Session          SaveAnswerV2Session      `json:"session"`
	Streak           *SessionV2StreakProgress `json:"streak,omitempty"`
	Tier             *SessionV2TierProgress   `json:"tier,omitempty"`
	AlreadySubmitted bool                     `json:"alreadySubmitted,omitempty"`
}

type SavedAnswerV2Feedback struct {
	QuestionID           string `json:"questionId"`
	SelectedAnswer       string `json:"selectedAnswer"`
	IsCorrect            bool   `json:"isCorrect"`
	CorrectAnswer        string `json:"correctAnswer"`
	CorrectAnswerDisplay string `json:"correctAnswerDisplay"`
	ChosenOptionID       string `json:"chosenOptionId,omitempty"`
	CorrectOptionID      string `json:"correctOptionId,omitempty"`
	ChosenOptionIndex    int    `json:"chosenOptionIndex"`
	CorrectOptionIndex   int    `json:"correctOptionIndex"`
	CorrectWord          string `json:"correctWord"`
	CorrectMeaning       string `json:"correctMeaning,omitempty"`
	EnglishWord          string `json:"englishWord"`
	Earning              int    `json:"earning"`
	PointsAwarded        int    `json:"pointsAwarded"`
	QuestionIndex        int    `json:"questionIndex"`
	TotalQuestions       int    `json:"totalQuestions"`
	AnsweredAt           string `json:"answeredAt"`
}

// SessionV2StreakProgress reports the streak state after a correct answer.
type SessionV2StreakProgress struct {
	Days                int  `json:"days"`
	IsFirstCorrectToday bool `json:"isFirstCorrectToday"`
}

// SessionV2TierProgress reports Dúdú tier state including this answer's points.
type SessionV2TierProgress struct {
	Current        string  `json:"current"`
	Next           string  `json:"next,omitempty"`
	LifetimePoints int     `json:"lifetimePoints"`
	PointsToNext   int     `json:"pointsToNext"`
	PercentToNext  float64 `json:"percentToNext"`
	JustCrossed    bool    `json:"justCrossed"`
}

// SessionV2SummaryResult is returned by GET /v2/quiz/sessions/:sessionId/summary.
type SessionV2SummaryResult struct {
	Correct          int                      `json:"correct"`
	Total            int                      `json:"total"`
	AccuracyPercent  int                      `json:"accuracyPercent"`
	TimeTakenSeconds int                      `json:"timeTakenSeconds"`
	Points           SessionV2PointsBreakdown `json:"points"`
	TotalNaira       float64                  `json:"totalNaira"`
	StreakDays       int                      `json:"streakDays"`
}

type SessionV2PointsBreakdown struct {
	BaseScore        int `json:"baseScore"`
	AccuracyBonus    int `json:"accuracyBonus"`
	SpeedBonus       int `json:"speedBonus"`
	StreakMultiplier int `json:"streakMultiplier"`
	AdBonuses        int `json:"adBonuses"`
	TotalPoints      int `json:"totalPoints"`
}

// ConversionRate is returned by GET /config/conversion-rate.
type ConversionRate struct {
	PointsPerNaira int `json:"pointsPerNaira"`
}

type SaveAnswerV2Session struct {
	ID             string `json:"id"`
	CurrentIndex   int    `json:"currentIndex"`
	AnswersCount   int    `json:"answersCount"`
	IsLastQuestion bool   `json:"isLastQuestion"`
	Status         string `json:"status"`
}

// FinalizeSessionV2Request is the body for submit and quit endpoints.
type FinalizeSessionV2Request struct {
	UserID          int    `json:"userId" binding:"required,min=1"`
	RewardType      string `json:"rewardType" binding:"required,oneof=cash points stablecoin"`
	QuizTimeSeconds int    `json:"quizTimeSeconds" binding:"required,min=0"`
	AdBonuses       int    `json:"adBonuses"`
}

// FinalizeSessionV2Result is returned by submit and quit.
type FinalizeSessionV2Result struct {
	Result    map[string]interface{}   `json:"result"`
	Responses []map[string]interface{} `json:"responses"`
	Streak    map[string]interface{}   `json:"streak"`
	Session   SessionV2Summary         `json:"session"`
	Submitted bool                     `json:"submitted"`
}

type SessionV2Summary struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

// SessionV2 is the normalized quiz session returned by v2 endpoints.
type SessionV2 struct {
	ID               string              `json:"id"`
	UserID           int                 `json:"userId"`
	Mode             string              `json:"mode,omitempty"`
	SubmissionMode   string              `json:"submissionMode"`
	Status           string              `json:"status"`
	Questions        []SessionV2Question `json:"questions"`
	Answers          []SessionV2Answer   `json:"answers"`
	CurrentIndex     int                 `json:"currentIndex"`
	TotalQuestions   int                 `json:"totalQuestions"`
	TimeLimitSeconds *int                `json:"timeLimitSeconds"`
	StartedAt        *string             `json:"startedAt"`
	ExpiresAt        *string             `json:"expiresAt"`
	CreatedAt        string              `json:"createdAt"`
}

// SessionV2Question is the client-facing question shape.
type SessionV2Question struct {
	ID             string   `json:"id"`
	Text           string   `json:"text"`
	Options        []string `json:"options"`
	Level          string   `json:"level"`
	Subject        string   `json:"subject"`
	Language       string   `json:"language"`
	Earning        int      `json:"earning"`
	Images         []string `json:"images"`
	Videos         []string `json:"videos"`
	ImageLink      []string `json:"imageLink,omitempty"`
	VideoLink      []string `json:"videoLink,omitempty"`
	EnglishMeaning string   `json:"englishMeaning,omitempty"`
	InputRequired  bool     `json:"inputRequired"`
}

// SessionV2Answer is a saved answer on the session.
type SessionV2Answer struct {
	QuestionID     string `json:"questionId"`
	SelectedAnswer string `json:"selectedAnswer"`
	IsCorrect      bool   `json:"isCorrect"`
	AnsweredAt     string `json:"answeredAt"`
}
