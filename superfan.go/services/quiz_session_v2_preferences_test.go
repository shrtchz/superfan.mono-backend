package services

import (
	"testing"

	"quiz.superfan.com/apis/models"
)

func TestQuizDurationRules24To60SecondsPerQuestion(t *testing.T) {
	expected := map[int][]int{
		5:  {5},
		10: {5, 10},
		15: {10, 15},
		20: {10, 15, 20},
		25: {10, 15, 20, 25},
		30: {15, 20, 25, 30},
	}

	for count, wantAllowed := range expected {
		if !isSupportedQuizQuestionCount(count) {
			t.Fatalf("expected question count %d to be supported", count)
		}
		allowedSet := make(map[int]bool, len(wantAllowed))
		for _, m := range wantAllowed {
			allowedSet[m] = true
		}
		for _, duration := range []int{5, 10, 15, 20, 25, 30, 40, 45, 60} {
			got := isAllowedQuizDuration(count, duration)
			want := allowedSet[duration]
			if got != want {
				t.Fatalf("isAllowedQuizDuration(%d, %d) = %v, want %v", count, duration, got, want)
			}
		}
	}
}

func TestResolvePreferencesEnforcesAllowedCountsAndDurations(t *testing.T) {
	svc := &QuizSessionV2Service{}

	legacyCount := "Q100"
	legacyTime := "UNLIMITED"
	user := &models.User{
		QuestionPreference: &legacyCount,
		TimePreference:     &legacyTime,
	}

	// Legacy user preferences normalize to valid timed values (30 questions, 15 mins)
	resolved, err := svc.resolvePreferences(user, nil)
	if err != nil {
		t.Fatalf("unexpected error resolving legacy preferences: %v", err)
	}
	if resolved.questionPreference != "30" || resolved.timePreference != "15" || resolved.timefree {
		t.Fatalf("got normalized (%s, %s, timefree=%v), want (30, 15, false)", resolved.questionPreference, resolved.timePreference, resolved.timefree)
	}

	// Untimed request is rejected
	zero := 0
	if _, err := svc.resolvePreferences(user, &models.SessionV2Preferences{QuestionCount: 10, TimerMinutes: &zero}); err == nil {
		t.Fatalf("expected error for untimed timerMinutes=0")
	}

	// 40 minutes is not offered
	forty := 40
	if _, err := svc.resolvePreferences(user, &models.SessionV2Preferences{QuestionCount: 30, TimerMinutes: &forty}); err == nil {
		t.Fatalf("expected error for unsupported timerMinutes=40")
	}

	// 5 minutes for 30 questions violates 24-60s/question
	five := 5
	if _, err := svc.resolvePreferences(user, &models.SessionV2Preferences{QuestionCount: 30, TimerMinutes: &five}); err == nil {
		t.Fatalf("expected error for 30 questions with 5 minutes")
	}

	// Valid pairing succeeds
	twentyFive := 25
	valid, err := svc.resolvePreferences(user, &models.SessionV2Preferences{QuestionCount: 30, TimerMinutes: &twentyFive})
	if err != nil {
		t.Fatalf("unexpected error for valid (30, 25): %v", err)
	}
	if valid.questionPreference != "30" || valid.timePreference != "25" {
		t.Fatalf("got (%s, %s), want (30, 25)", valid.questionPreference, valid.timePreference)
	}
}
