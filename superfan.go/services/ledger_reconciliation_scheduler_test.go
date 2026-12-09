package services

import (
	"testing"
	"time"
)

func TestNextLedgerReconciliationTimeUsesUTC(t *testing.T) {
	cases := []struct {
		name string
		now  time.Time
		want time.Time
	}{
		{
			name: "before scheduled time",
			now:  time.Date(2026, 12, 4, 1, 59, 59, 0, time.UTC),
			want: time.Date(2026, 12, 4, 2, 0, 0, 0, time.UTC),
		},
		{
			name: "at scheduled time",
			now:  time.Date(2026, 12, 4, 2, 0, 0, 0, time.UTC),
			want: time.Date(2026, 12, 5, 2, 0, 0, 0, time.UTC),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := nextLedgerReconciliationTime(tc.now); !got.Equal(tc.want) {
				t.Fatalf("nextLedgerReconciliationTime() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestLedgerReconciliationDue(t *testing.T) {
	now := time.Date(2026, 12, 4, 3, 0, 0, 0, time.FixedZone("local", 3600))
	todayBeforeRun := time.Date(2026, 12, 4, 1, 59, 0, 0, time.UTC)
	todayAfterRun := time.Date(2026, 12, 4, 2, 1, 0, 0, time.UTC)

	if !ledgerReconciliationDue(now, nil) {
		t.Fatal("expected a run when no check exists")
	}
	if !ledgerReconciliationDue(now, &todayBeforeRun) {
		t.Fatal("expected a run when today's saved check predates the scheduled time")
	}
	if ledgerReconciliationDue(now, &todayAfterRun) {
		t.Fatal("did not expect another run after today's scheduled check")
	}
}

func TestLedgerReconciliationDueIsBasedOnScheduledRunNotManualRun(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	lastScheduledRun := time.Date(2026, 12, 3, 2, 0, 0, 0, time.UTC)

	if !ledgerReconciliationDue(now, &lastScheduledRun) {
		t.Fatal("expected a scheduled run even if a newer manual run exists")
	}
}
