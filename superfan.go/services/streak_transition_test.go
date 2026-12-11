package services

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"quiz.superfan.com/apis/models"
)

func TestComputeDailyStreakTransition(t *testing.T) {
	loc := lagosLocation()
	now := time.Date(2026, 12, 11, 14, 0, 0, 0, loc)

	t.Run("first ever quiz starts streak at 1", func(t *testing.T) {
		got := computeDailyStreakTransition(0, nil, now)
		if got.previousDays != 0 || got.currentDays != 1 || got.bonusDays != 1 || !got.incrementedToday {
			t.Fatalf("unexpected transition: %+v", got)
		}
	})

	t.Run("second quiz on same Lagos day does not increment", func(t *testing.T) {
		lastUTC := time.Date(2026, 12, 11, 0, 30, 0, 0, time.UTC) // 01:30 Lagos same day
		got := computeDailyStreakTransition(5, &lastUTC, now)
		if got.previousDays != 5 || got.currentDays != 5 || got.bonusDays != 5 || got.incrementedToday {
			t.Fatalf("unexpected transition: %+v", got)
		}
	})

	t.Run("first quiz after yesterday increments streak even across UTC midnight", func(t *testing.T) {
		// 2026-12-10 23:30 UTC == 2026-12-11 00:30 Lagos? No, 2026-12-10 22:30 UTC == 2026-12-10 23:30 Lagos (yesterday).
		lastUTC := time.Date(2026, 12, 10, 22, 30, 0, 0, time.UTC)
		got := computeDailyStreakTransition(4, &lastUTC, now)
		if got.previousDays != 4 || got.currentDays != 5 || got.bonusDays != 5 || !got.incrementedToday {
			t.Fatalf("unexpected transition: %+v", got)
		}
	})

	t.Run("missed day resets streak to 1 with 0 bonus days", func(t *testing.T) {
		twoDaysAgo := time.Date(2026, 12, 9, 12, 0, 0, 0, loc)
		got := computeDailyStreakTransition(7, &twoDaysAgo, now)
		if got.previousDays != 0 || got.currentDays != 1 || got.bonusDays != 0 || !got.incrementedToday {
			t.Fatalf("unexpected transition: %+v", got)
		}
	})
}

func TestEffectiveStreakDays(t *testing.T) {
	loc := lagosLocation()
	now := time.Date(2026, 12, 11, 14, 0, 0, 0, loc)

	t.Run("zero streak and nil date stay zero", func(t *testing.T) {
		if got := effectiveStreakDays(0, nil, now); got != 0 {
			t.Fatalf("got %d, want 0", got)
		}
	})

	t.Run("negative streak clamps to zero", func(t *testing.T) {
		if got := effectiveStreakDays(-4, nil, now); got != 0 {
			t.Fatalf("got %d, want 0", got)
		}
	})

	t.Run("quiz yesterday WAT keeps streak alive across UTC midnight", func(t *testing.T) {
		// 2026-12-10 22:30 UTC == 2026-12-10 23:30 Lagos (yesterday).
		lastUTC := time.Date(2026, 12, 10, 22, 30, 0, 0, time.UTC)
		if got := effectiveStreakDays(3, &lastUTC, now); got != 3 {
			t.Fatalf("got %d, want 3", got)
		}
	})

	t.Run("quiz today WAT keeps streak", func(t *testing.T) {
		lastUTC := time.Date(2026, 12, 11, 1, 0, 0, 0, time.UTC) // 02:00 Lagos today
		if got := effectiveStreakDays(5, &lastUTC, now); got != 5 {
			t.Fatalf("got %d, want 5", got)
		}
	})

	t.Run("missing a full WAT day lapses the streak", func(t *testing.T) {
		// 2026-12-09 23:30 Lagos — before the 2026-12-10 00:00 Lagos cutoff.
		lastUTC := time.Date(2026, 12, 9, 22, 30, 0, 0, time.UTC)
		if got := effectiveStreakDays(7, &lastUTC, now); got != 0 {
			t.Fatalf("got %d, want 0", got)
		}
	})
}

func TestResolveSessionElapsedSeconds(t *testing.T) {
	now := time.Date(2026, 12, 11, 14, 0, 0, 0, time.UTC)
	minutes := func(m int) *int { return &m }

	t.Run("nil record falls back to client value", func(t *testing.T) {
		if got := resolveSessionElapsedSeconds(nil, now, 42); got != 42 {
			t.Fatalf("got %d, want 42", got)
		}
	})

	t.Run("fallback below one second floors at one", func(t *testing.T) {
		record := &models.OngoingQuiz{}
		if got := resolveSessionElapsedSeconds(record, now, 0); got != 1 {
			t.Fatalf("got %d, want 1", got)
		}
	})

	t.Run("server start time wins over client fallback", func(t *testing.T) {
		startedAt := now.Add(-10 * time.Second)
		record := &models.OngoingQuiz{StartedAt: &startedAt, TotalTime: minutes(1)}
		if got := resolveSessionElapsedSeconds(record, now, 999); got != 10 {
			t.Fatalf("got %d, want 10", got)
		}
	})

	t.Run("TotalTime is minutes so a one-minute quiz clamps at 60s", func(t *testing.T) {
		startedAt := now.Add(-500 * time.Second)
		record := &models.OngoingQuiz{StartedAt: &startedAt, TotalTime: minutes(1)}
		if got := resolveSessionElapsedSeconds(record, now, 0); got != 60 {
			t.Fatalf("got %d, want 60", got)
		}
	})

	t.Run("falls back to attempt start time when record start is nil", func(t *testing.T) {
		startedAt := now.Add(-30 * time.Second)
		record := &models.OngoingQuiz{QuizAttempt: &models.QuizAttempt{StartedAt: &startedAt}}
		if got := resolveSessionElapsedSeconds(record, now, 0); got != 30 {
			t.Fatalf("got %d, want 30", got)
		}
	})
}

func TestDecideStreakModal(t *testing.T) {
	loc := lagosLocation()
	now := time.Date(2026, 12, 11, 14, 0, 0, 0, loc)
	incremented := dailyStreakTransition{previousDays: 0, currentDays: 1, bonusDays: 1, incrementedToday: true}
	steady := dailyStreakTransition{previousDays: 5, currentDays: 5, bonusDays: 5, incrementedToday: false}
	twoHoursAgo := now.Add(-2 * time.Hour)
	threeHoursAgo := now.Add(-3 * time.Hour)

	cases := []struct {
		name          string
		transition    dailyStreakTransition
		quit          bool
		attempted     int
		first         time.Time
		hasFirst      bool
		laterSessions int64
		want          string
	}{
		{"first counted quiz shows A2", incremented, false, 5, time.Time{}, false, 0, "A2"},
		{"quit never shows a modal", incremented, true, 5, time.Time{}, false, 0, ""},
		{"zero answers never show a modal", steady, false, 0, threeHoursAgo, true, 0, ""},
		{"zero effective streak never shows a modal", dailyStreakTransition{currentDays: 1, incrementedToday: true}, false, 5, time.Time{}, false, 0, "A2"},
		{"no first qualified session shows none", dailyStreakTransition{currentDays: 0}, false, 5, time.Time{}, false, 0, ""},
		{"later quiz inside the two hour window shows none", steady, false, 5, now.Add(-time.Hour), true, 0, ""},
		{"first later quiz after the window shows B", steady, false, 5, threeHoursAgo, true, 0, "B"},
		{"exactly at the window boundary shows B", steady, false, 5, twoHoursAgo, true, 0, "B"},
		{"a second later quiz the same day shows none", steady, false, 5, threeHoursAgo, true, 1, ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := decideStreakModal(now, tc.transition, tc.quit, tc.attempted, tc.first, tc.hasFirst, tc.laterSessions)
			if got != tc.want {
				t.Fatalf("decideStreakModal() = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestResolveStreakModalForSubmitIntegration runs the real SQL against a
// Postgres schema when TEST_DATABASE_URL is provided. Everything happens inside
// a transaction that is always rolled back, so no data is persisted.
func TestResolveStreakModalForSubmitIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL to run the Postgres-backed streak modal test")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("connect test database: %v", err)
	}
	var userID int
	if err := db.Raw("SELECT id FROM users ORDER BY id LIMIT 1").Scan(&userID).Error; err != nil || userID == 0 {
		t.Skip("test database has no users row to reference")
	}

	tx := db.Begin()
	if tx.Error != nil {
		t.Fatalf("begin test transaction: %v", tx.Error)
	}
	defer tx.Rollback()

	loc := lagosLocation()
	emptyJSON := json.RawMessage("[]")
	insertSession := func(id string, completedAt time.Time, attempted int) {
		att := attempted
		row := models.OngoingQuiz{
			ID:               id,
			UserID:           userID,
			TestQuiz:         "yoruba",
			Subject:          "numbers",
			TestLevel:        "basic",
			TotalEarning:     0,
			TotalQuestions:   1,
			Questions:        emptyJSON,
			Answers:          emptyJSON,
			IsCompleted:      true,
			CompletedAt:      &completedAt,
			AttemptedAnswers: &att,
			CreatedAt:        completedAt,
			UpdatedAt:        completedAt,
		}
		if err := tx.Create(&row).Error; err != nil {
			t.Fatalf("insert session %s: %v", id, err)
		}
	}
	steady := dailyStreakTransition{previousDays: 5, currentDays: 5, bonusDays: 5, incrementedToday: false}

	t.Run("first later quiz shows B", func(t *testing.T) {
		now := time.Date(2026, 12, 11, 12, 0, 0, 0, loc)
		insertSession(fmt.Sprintf("it-b-%d", time.Now().UnixNano()), now.Add(-3*time.Hour), 5)
		if got := resolveStreakModalForSubmit(tx, userID, now, steady, false, 5); got != "B" {
			t.Fatalf("got %q, want B", got)
		}
	})

	t.Run("second later quiz the same day shows none", func(t *testing.T) {
		now := time.Date(2026, 12, 12, 12, 0, 0, 0, loc)
		insertSession(fmt.Sprintf("it-b2a-%d", time.Now().UnixNano()), now.Add(-4*time.Hour), 5)
		insertSession(fmt.Sprintf("it-b2b-%d", time.Now().UnixNano()+1), now.Add(-3*time.Hour), 5)
		if got := resolveStreakModalForSubmit(tx, userID, now, steady, false, 5); got != "" {
			t.Fatalf("got %q, want empty", got)
		}
	})

	t.Run("inside the two hour window shows none", func(t *testing.T) {
		now := time.Date(2026, 12, 13, 12, 0, 0, 0, loc)
		insertSession(fmt.Sprintf("it-window-%d", time.Now().UnixNano()), now.Add(-time.Hour), 5)
		if got := resolveStreakModalForSubmit(tx, userID, now, steady, false, 5); got != "" {
			t.Fatalf("got %q, want empty", got)
		}
	})

	t.Run("zero-answer sessions do not count as the first quiz", func(t *testing.T) {
		now := time.Date(2026, 12, 14, 12, 0, 0, 0, loc)
		insertSession(fmt.Sprintf("it-zero-%d", time.Now().UnixNano()), now.Add(-3*time.Hour), 0)
		if got := resolveStreakModalForSubmit(tx, userID, now, steady, false, 5); got != "" {
			t.Fatalf("got %q, want empty", got)
		}
	})
}
