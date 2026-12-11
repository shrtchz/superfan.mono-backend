/**
 * Daily-streak rules shared with the Go quiz finalizer. Both services write the
 * same `users.dailyStreak` / `users.lastStreakDate` columns, so they must agree
 * on the day boundary (Africa/Lagos, fixed UTC+1) and on the transition rules.
 */

// Must match finalizeLockNamespace in the Go backend
// (services/quiz_session_v2_finalize.go). Both services take this transaction
// advisory lock so a streak can only transition once per user.
export const FINALIZE_LOCK_NAMESPACE = 724001;

export type DailyStreakTransition = {
	previousDays: number;
	currentDays: number;
	bonusDays: number;
	incrementedToday: boolean;
};

const lagosDayFormatter = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'Africa/Lagos',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
});

export function formatLagosDateKey(date: Date): string {
	return lagosDayFormatter.format(date);
}

export function addDaysToLagosKey(dayKey: string, days: number): string {
	const anchor = new Date(`${dayKey}T12:00:00.000Z`);
	anchor.setUTCDate(anchor.getUTCDate() + days);
	return anchor.toISOString().slice(0, 10);
}

// Mirrors computeDailyStreakTransition in the Go finalizer:
// - no previous date: first counted day, streak 1, bonus applies
// - already counted today (or a future timestamp from clock skew): no change
// - counted yesterday: +1
// - anything older: reset to 1 with no streak bonus
export function computeDailyStreakTransition(
	currentStreak: number,
	lastStreakDate: Date | null,
	now: Date,
): DailyStreakTransition {
	const streak = Number.isFinite(currentStreak)
		? Math.max(0, Math.floor(currentStreak))
		: 0;

	if (!lastStreakDate) {
		return {
			previousDays: 0,
			currentDays: 1,
			bonusDays: 1,
			incrementedToday: true,
		};
	}

	if (Number.isNaN(lastStreakDate.getTime())) {
		return {
			previousDays: 0,
			currentDays: 1,
			bonusDays: 0,
			incrementedToday: true,
		};
	}

	const todayKey = formatLagosDateKey(now);
	const lastKey = formatLagosDateKey(lastStreakDate);

	// YYYY-MM-DD keys compare lexicographically; `>` also covers future dates
	// written by a misconfigured clock, which must never lower the streak.
	if (lastKey >= todayKey) {
		return {
			previousDays: streak,
			currentDays: streak,
			bonusDays: streak,
			incrementedToday: false,
		};
	}

	if (lastKey === addDaysToLagosKey(todayKey, -1)) {
		const nextStreak = streak + 1;
		return {
			previousDays: streak,
			currentDays: nextStreak,
			bonusDays: nextStreak,
			incrementedToday: true,
		};
	}

	return {
		previousDays: 0,
		currentDays: 1,
		bonusDays: 0,
		incrementedToday: true,
	};
}
