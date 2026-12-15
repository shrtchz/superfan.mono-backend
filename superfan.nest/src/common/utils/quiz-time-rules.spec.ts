import {
  getAllowedQuizDurations,
  isValidQuizTimePair,
} from './quiz-time-rules';

describe('quiz time rules', () => {
  it('allows 5-minute grid durations that keep 24-60 seconds per question', () => {
    expect(getAllowedQuizDurations(5)).toEqual([5]);
    expect(getAllowedQuizDurations(10)).toEqual([5, 10]);
    expect(getAllowedQuizDurations(15)).toEqual([10, 15]);
    expect(getAllowedQuizDurations(20)).toEqual([10, 15, 20]);
    expect(getAllowedQuizDurations(25)).toEqual([10, 15, 20, 25]);
    expect(getAllowedQuizDurations(30)).toEqual([15, 20, 25, 30]);
  });

  it('rejects disallowed counts, timers, and durations', () => {
    expect(isValidQuizTimePair(30, 15)).toBe(true);
    expect(isValidQuizTimePair(30, 40)).toBe(false);
    expect(isValidQuizTimePair(25, 5)).toBe(false);
    expect(isValidQuizTimePair(50, 15)).toBe(false);
    expect(isValidQuizTimePair(5, Number.NaN)).toBe(false);
  });
});
