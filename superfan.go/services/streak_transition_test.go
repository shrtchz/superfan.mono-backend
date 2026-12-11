package services

import (
	"testing"
	"time"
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
