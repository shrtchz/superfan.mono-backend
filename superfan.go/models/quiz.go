package models

import (
	"encoding/json"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

type StringOrSlice []string

func (s *StringOrSlice) UnmarshalJSON(data []byte) error {
	// Try array first
	var arr []string
	if err := json.Unmarshal(data, &arr); err == nil {
		*s = arr
		return nil
	}

	// Fall back to single string
	var str string
	if err := json.Unmarshal(data, &str); err != nil {
		return err
	}
	*s = []string{str}
	return nil
}

type Quiz struct {
	ID    bson.ObjectID `bson:"_id" json:"-"`
	IDHex string        `bson:"-" json:"id"`

	TestQuiz         string `json:"testQuiz" bson:"testQuiz"`
	TestLevel        string `json:"testLevel" bson:"testLevel"`
	Subject          string `json:"subject" bson:"subject"`
	AirtableRecordID string `json:"airtableRecordId,omitempty" bson:"airtableRecordId,omitempty"`

	Earning       string   `json:"earning" bson:"earning"`
	Question      string   `json:"question" bson:"question"`
	Options       []string `json:"options" bson:"options"`
	Answer        string   `json:"answer" bson:"answer"`
	IsTypedAnswer bool     `json:"isTypedAnswer" bson:"isTypedAnswer"`
	TypedAnswer   string   `json:"typedAnswer,omitempty" bson:"typedAnswer,omitempty"`
	ImageLink     []string          `json:"imageLink,omitempty" bson:"imageLink,omitempty"`
	AudioURL      string            `json:"audioUrl,omitempty" bson:"audioUrl,omitempty"`
	AudioURLs     map[string]string `json:"audioUrls,omitempty" bson:"audioUrls,omitempty"`
}

type LiveQuiz struct {
	ID                         bson.ObjectID          `bson:"_id" json:"-"`
	IDHex                      string                 `bson:"-" json:"id"`
	Question                   string                 `json:"question" bson:"question"`
	Options                    []string               `json:"options" bson:"options"`
	AudioURL                   string                 `json:"audioUrl,omitempty" bson:"audioUrl,omitempty"`
	AudioURLs                  map[string]string      `json:"audioUrls,omitempty" bson:"audioUrls,omitempty"`
	Answer                     string                 `bson:"answer,omitempty" json:"answer,omitempty"`
	CustomCountdownLabel       string                 `json:"customCountdownLabel,omitempty" bson:"customCountdownLabel,omitempty"`
	CustomCountdownLabelBefore string                 `json:"customCountdownLabelBefore,omitempty" bson:"customCountdownLabelBefore,omitempty"`
	CustomCountdownLabelDuring string                 `json:"customCountdownLabelDuring,omitempty" bson:"customCountdownLabelDuring,omitempty"`
	CustomCountdownLabelAfter  string                 `json:"customCountdownLabelAfter,omitempty" bson:"customCountdownLabelAfter,omitempty"`
	CustomCountdownLabels      []CustomCountdownLabel `json:"customCountdownLabels,omitempty" bson:"customCountdownLabels,omitempty"`
	IsTypedAnswer              bool                   `json:"isTypedAnswer,omitempty" bson:"isTypedAnswer,omitempty"`
	TypedAnswer                string                 `json:"typedAnswer,omitempty" bson:"typedAnswer,omitempty"`
	JackpotAmount              float64                `json:"jackpotAmount,omitempty" bson:"jackpotAmount,omitempty"`
	TotalPrize                 float64                `json:"totalPrize" bson:"totalPrize"`
	Recipients                 int                    `json:"recipients" bson:"recipients"`
	UnitPrize                  float64                `json:"unitPrize" bson:"unitPrize"`
	ShowAnswer                 bool                   `json:"showAnswer" bson:"showAnswer"`
	PostQuizToComment          bool                   `json:"postQuizToComment" bson:"postQuizToComment"`
	CreatedByUserID            int                    `json:"createdByUserId,omitempty" bson:"createdByUserId,omitempty"`
	CreatedByName              string                 `json:"createdByName,omitempty" bson:"createdByName,omitempty"`
	CreatedByUsername          string                 `json:"createdByUsername,omitempty" bson:"createdByUsername,omitempty"`
	CreatedByAvatar            string                 `json:"createdByAvatar,omitempty" bson:"createdByAvatar,omitempty"`
	CreatedAt                  time.Time              `json:"createdAt,omitempty" bson:"createdAt,omitempty"`
	QuizScheduleDate           time.Time              `json:"quizScheduleDate" bson:"quizScheduleDate"`
	QuizFinishDate             time.Time              `json:"quizFinishDate" bson:"quizFinishDate"`
	ImageLink                  []string               `json:"imageLink,omitempty" bson:"imageLink,omitempty"`
}

type CustomCountdownLabel struct {
	ID    string `json:"id" bson:"id"`
	Phase string `json:"phase" bson:"phase"`
	Text  string `json:"text" bson:"text"`
}

type QuizAnswer struct {
	QuizID         bson.ObjectID `json:"quizId" bson:"quizId"`
	SelectedAnswer string        `json:"selectedAnswer" bson:"selectedAnswer"`
	Subject        string        `json:"subject" bson:"subject"`
	IsCorrect      bool          `json:"isCorrect" bson:"isCorrect"`
	CorrectAnswer  string        `json:"correctAnswer" bson:"correctAnswer"`
	Earning        int           `json:"earning" bson:"earning"`
}

type QuizSubmission struct {
	ID            bson.ObjectID `json:"id,omitempty" bson:"_id,omitempty"`
	SessionID     string        `json:"sessionId,omitempty" bson:"sessionId,omitempty"`
	UserID        string        `json:"userId" bson:"userId"`
	Score         int           `json:"score" bson:"score"`
	Subject       string        `bson:"subject" json:"subject"`
	TotalAnswered int           `json:"totalAnswered" bson:"totalAnswered"`
	TotalEarning  int           `json:"totalEarning" bson:"totalEarning"`
	RewardType    string        `json:"rewardType" bson:"rewardType"`
	QuizTime      string        `json:"quizTime" bson:"quizTime"`
	Responses     []QuizAnswer  `json:"responses" bson:"responses"`
	SubmittedAt   time.Time     `json:"submittedAt" bson:"submittedAt"`
}

type QuizAnswerRequest struct {
	QuizID         string `json:"quizId"`
	SelectedAnswer string `json:"selectedAnswer"`
	QuizTime       string `json:"quizTime" bson:"quizTime"`
	RewardType     string `json:"rewardType" bson:"rewardType"`
}

type SubmitQuizRequest struct {
	UserID     string              `json:"userId"`
	SessionID  string              `json:"sessionId,omitempty"`
	QuizTime   string              `json:"quizTime" bson:"quizTime"`
	RewardType string              `json:"rewardType" bson:"rewardType"`
	Responses  []QuizAnswerRequest `json:"responses"`
}

type QuizCategory struct {
	ID bson.ObjectID `bson:"_id" json:"id"`

	TestQuiz string `json:"testQuiz" bson:"testQuiz"`
	Subject  string `json:"subject" bson:"subject"`
}

func (qc *QuizCategory) ToQuiz() *Quiz {
	return &Quiz{
		ID:       qc.ID,
		IDHex:    qc.ID.Hex(),
		TestQuiz: qc.TestQuiz,
		Subject:  qc.Subject,
	}
}

// Mirrors the flat DB document — used only for decoding
// LiveQuizAttempt maps to Postgres table "live_quiz_attempts" (Prisma LiveQuizAttempt).
type LiveQuizAttempt struct {
	ID                int        `gorm:"column:id;primaryKey" json:"id"`
	UserID            string     `gorm:"column:userId" json:"userId"`
	QuizID            string     `gorm:"column:quizId" json:"quizId"`
	OngoingLiveQuizID *int       `gorm:"column:ongoingLiveQuizId" json:"ongoingLiveQuizId"`
	TotalPrize        *int       `gorm:"column:totalPrize" json:"totalPrize"`
	Recipients        *int       `gorm:"column:recipients" json:"recipients"`
	UnitPrize         *int       `gorm:"column:unitPrize" json:"unitPrize"`
	Earning           int        `gorm:"column:earning" json:"earning"`
	IsWinner          bool       `gorm:"column:isWinner" json:"isWinner"`
	IsCompleted       bool       `gorm:"column:isCompleted" json:"isCompleted"`
	StartedAt         *time.Time `gorm:"column:startedAt" json:"startedAt"`
	CompletedAt       *time.Time `gorm:"column:completedAt" json:"completedAt"`
	CreatedAt         time.Time  `gorm:"column:createdAt" json:"createdAt"`
	UpdatedAt         time.Time  `gorm:"column:updatedAt" json:"updatedAt"`
}

func (LiveQuizAttempt) TableName() string {
	return "live_quiz_attempts"
}

type LiveQuizLeaderboardRow struct {
	UserID       string    `gorm:"column:userId" json:"userId"`
	QuizID       string    `gorm:"column:quizId" json:"quizId"`
	Question     string    `gorm:"column:question" json:"question"`
	Answer       string    `gorm:"column:answer" json:"answer"`
	RewardType   string    `gorm:"column:rewardType" json:"rewardType"`
	IsWinner     bool      `gorm:"column:isWinner" json:"isWinner"`
	Participants int       `gorm:"column:participants" json:"participants"`
	UnitPrize    int       `gorm:"column:unitPrize" json:"unitPrize"`
	RewardStatus string    `gorm:"column:rewardStatus" json:"rewardStatus"`
	QuizDate     time.Time `gorm:"column:quizDate" json:"quizDate"`
	CreatedAt    time.Time `gorm:"column:createdAt" json:"createdAt"`
}

func (LiveQuizLeaderboardRow) TableName() string {
	return "LiveQuizLeaderboard"
}

type QuizSubmissionDoc struct {
	ID             bson.ObjectID `bson:"_id,omitempty"`
	UserID         string        `bson:"userId"`
	QuizID         bson.ObjectID `bson:"quizId"`
	SelectedAnswer string        `bson:"selectedAnswer"`
	IsCorrect      bool          `bson:"isCorrect"`
	CorrectAnswer  string        `bson:"correctAnswer"`
	Earning        int           `bson:"earning"`
	SubmittedAt    time.Time     `bson:"submittedAt"`
}

func ToSubmissionDTO(doc QuizSubmissionDoc) QuizSubmission {
	score := 0
	if doc.IsCorrect {
		score = 1
	}
	return QuizSubmission{
		ID:            doc.ID,
		UserID:        doc.UserID,
		Score:         score,
		TotalAnswered: 1,
		TotalEarning:  doc.Earning,
		Responses: []QuizAnswer{
			{
				QuizID:         doc.QuizID,
				SelectedAnswer: doc.SelectedAnswer,
				IsCorrect:      doc.IsCorrect,
				CorrectAnswer:  doc.CorrectAnswer,
				Earning:        doc.Earning,
			},
		},
		SubmittedAt: doc.SubmittedAt,
	}
}
