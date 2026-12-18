package services

import (
	"encoding/json"
	"testing"
	"time"

	"quiz.superfan.com/apis/models"
)

func TestCreateSessionV2RequestParsesReplaceIfUnstarted(t *testing.T) {
	var req models.CreateSessionV2Request
	if err := json.Unmarshal([]byte(`{"userId":42,"replaceIfUnstarted":true}`), &req); err != nil {
		t.Fatalf("failed to unmarshal request: %v", err)
	}
	if !req.ReplaceIfUnstarted {
		t.Fatalf("expected ReplaceIfUnstarted to be true")
	}

	var defaultReq models.CreateSessionV2Request
	if err := json.Unmarshal([]byte(`{"userId":42}`), &defaultReq); err != nil {
		t.Fatalf("failed to unmarshal default request: %v", err)
	}
	if defaultReq.ReplaceIfUnstarted {
		t.Fatalf("expected ReplaceIfUnstarted to default to false for backward compatibility")
	}
}

func TestShouldReplaceUnstartedSession(t *testing.T) {
	now := time.Now().UTC()
	reqWithFlag := models.CreateSessionV2Request{
		UserID:             42,
		ReplaceIfUnstarted: true,
	}
	reqWithoutFlag := models.CreateSessionV2Request{
		UserID:             42,
		ReplaceIfUnstarted: false,
	}

	t.Run("replaces unstarted incomplete session when flag is true", func(t *testing.T) {
		active := &activeSessionLookup{
			record: &models.OngoingQuiz{
				ID:           "unstarted-1",
				UserID:       42,
				Answers:      json.RawMessage("[]"),
				CurrentIndex: 0,
				QuizAttempt:  &models.QuizAttempt{IsStarted: false},
			},
			expired: false,
		}
		if !shouldReplaceUnstartedSession(active, reqWithFlag) {
			t.Fatalf("expected unstarted session to be replaceable when ReplaceIfUnstarted=true")
		}
		if shouldReplaceUnstartedSession(active, reqWithoutFlag) {
			t.Fatalf("expected unstarted session NOT to be replaced when ReplaceIfUnstarted=false")
		}
	})

	t.Run("replaces expired incomplete session when flag is true", func(t *testing.T) {
		active := &activeSessionLookup{
			record: &models.OngoingQuiz{
				ID:        "expired-1",
				UserID:    42,
				StartedAt: &now,
				Answers:   json.RawMessage(`[{"questionId":"q1","selectedAnswer":"A","isCorrect":true}]`),
			},
			expired: true,
		}
		if !shouldReplaceUnstartedSession(active, reqWithFlag) {
			t.Fatalf("expected expired incomplete session to be replaceable when ReplaceIfUnstarted=true")
		}
	})

	t.Run("preserves session with StartedAt", func(t *testing.T) {
		active := &activeSessionLookup{
			record: &models.OngoingQuiz{
				ID:           "started-at-1",
				UserID:       42,
				StartedAt:    &now,
				Answers:      json.RawMessage("[]"),
				CurrentIndex: 0,
			},
			expired: false,
		}
		if shouldReplaceUnstartedSession(active, reqWithFlag) {
			t.Fatalf("expected session with StartedAt to be preserved")
		}
	})

	t.Run("preserves session with QuizAttempt.IsStarted", func(t *testing.T) {
		active := &activeSessionLookup{
			record: &models.OngoingQuiz{
				ID:           "attempt-started-1",
				UserID:       42,
				Answers:      json.RawMessage("[]"),
				CurrentIndex: 0,
				QuizAttempt:  &models.QuizAttempt{IsStarted: true},
			},
			expired: false,
		}
		if shouldReplaceUnstartedSession(active, reqWithFlag) {
			t.Fatalf("expected session with QuizAttempt.IsStarted=true to be preserved")
		}
	})

	t.Run("preserves session with existing answers", func(t *testing.T) {
		active := &activeSessionLookup{
			record: &models.OngoingQuiz{
				ID:           "answered-1",
				UserID:       42,
				Answers:      json.RawMessage(`[{"questionId":"q1","selectedAnswer":"A","isCorrect":true}]`),
				CurrentIndex: 0,
			},
			expired: false,
		}
		if shouldReplaceUnstartedSession(active, reqWithFlag) {
			t.Fatalf("expected session with existing answers to be preserved")
		}
	})

	t.Run("preserves session with CurrentIndex > 0", func(t *testing.T) {
		active := &activeSessionLookup{
			record: &models.OngoingQuiz{
				ID:           "index-gt-zero-1",
				UserID:       42,
				Answers:      json.RawMessage("[]"),
				CurrentIndex: 2,
			},
			expired: false,
		}
		if shouldReplaceUnstartedSession(active, reqWithFlag) {
			t.Fatalf("expected session with CurrentIndex > 0 to be preserved")
		}
	})
}
