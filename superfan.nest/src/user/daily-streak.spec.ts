import {
	addDaysToLagosKey,
	computeDailyStreakTransition,
	formatLagosDateKey,
} from './daily-streak';

describe('daily streak (Africa/Lagos)', () => {
	it('formats and shifts WAT day keys', () => {
		expect(formatLagosDateKey(new Date('2026-12-11T00:30:00+01:00'))).toBe('2026-12-11');
		expect(formatLagosDateKey(new Date('2026-12-11T23:30:00+01:00'))).toBe('2026-12-11');
		expect(addDaysToLagosKey('2026-12-11', -1)).toBe('2026-12-10');
		expect(addDaysToLagosKey('2026-12-31', 1)).toBe('2027-01-01');
	});

	it('counts the first ever quiz as streak 1 with a bonus', () => {
		expect(
			computeDailyStreakTransition(0, null, new Date('2026-12-11T09:00:00+01:00')),
		).toEqual({ previousDays: 0, currentDays: 1, bonusDays: 1, incrementedToday: true });
	});

	it('does not increment twice on the same WAT day', () => {
		const now = new Date('2026-12-11T18:00:00+01:00');
		const last = new Date('2026-12-11T08:00:00+01:00');
		expect(computeDailyStreakTransition(4, last, now)).toEqual({
			previousDays: 4,
			currentDays: 4,
			bonusDays: 4,
			incrementedToday: false,
		});
	});

	it('increments when the last quiz was yesterday in WAT even though it was the same UTC day', () => {
		// 23:30 WAT = 22:30 UTC; 00:30 WAT the next day = 23:30 UTC, still the previous UTC day.
		const last = new Date('2026-12-10T23:30:00+01:00');
		const now = new Date('2026-12-11T00:30:00+01:00');
		expect(computeDailyStreakTransition(6, last, now)).toEqual({
			previousDays: 6,
			currentDays: 7,
			bonusDays: 7,
			incrementedToday: true,
		});
	});

	it('resets to 1 without a streak bonus after a missed day', () => {
		const last = new Date('2026-12-09T20:00:00+01:00');
		const now = new Date('2026-12-11T09:00:00+01:00');
		expect(computeDailyStreakTransition(9, last, now)).toEqual({
			previousDays: 0,
			currentDays: 1,
			bonusDays: 0,
			incrementedToday: true,
		});
	});

	it('never lowers the streak for a future timestamp', () => {
		const last = new Date('2026-12-12T09:00:00+01:00');
		const now = new Date('2026-12-11T09:00:00+01:00');
		expect(computeDailyStreakTransition(3, last, now)).toEqual({
			previousDays: 3,
			currentDays: 3,
			bonusDays: 3,
			incrementedToday: false,
		});
	});

	it('treats an invalid stored date as a missed day instead of throwing', () => {
		const now = new Date('2026-12-11T09:00:00+01:00');
		expect(computeDailyStreakTransition(4, new Date('not-a-date'), now)).toEqual({
			previousDays: 0,
			currentDays: 1,
			bonusDays: 0,
			incrementedToday: true,
		});
	});
});
