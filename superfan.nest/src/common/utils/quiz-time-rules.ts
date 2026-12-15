export const QUIZ_QUESTION_COUNTS = [5, 10, 15, 20, 25, 30] as const;
export const QUIZ_DURATION_GRID_MINUTES = [5, 10, 15, 20, 25, 30] as const;
export const QUIZ_PREFERENCE_VALUES = ['5', '10', '15', '20', '25', '30'] as const;

export const MIN_QUIZ_SECONDS_PER_QUESTION = 24;
export const MAX_QUIZ_SECONDS_PER_QUESTION = 60;

export const DEFAULT_QUIZ_QUESTION_COUNT = 10;
export const DEFAULT_QUIZ_DURATION_MINUTES = 5;

export function getAllowedQuizDurations(questionCount: number): number[] {
  if (!Number.isFinite(questionCount) || questionCount <= 0) {
    return [...QUIZ_DURATION_GRID_MINUTES];
  }
  const minSeconds = questionCount * MIN_QUIZ_SECONDS_PER_QUESTION;
  const maxSeconds = questionCount * MAX_QUIZ_SECONDS_PER_QUESTION;
  return QUIZ_DURATION_GRID_MINUTES.filter(
    (minutes) => minutes * 60 >= minSeconds && minutes * 60 <= maxSeconds,
  );
}

export function isValidQuizTimePair(
  questionCount: number,
  durationMinutes: number,
): boolean {
  if (!Number.isFinite(questionCount) || !Number.isFinite(durationMinutes)) {
    return false;
  }
  if (!(QUIZ_QUESTION_COUNTS as readonly number[]).includes(questionCount)) {
    return false;
  }
  return getAllowedQuizDurations(questionCount).includes(durationMinutes);
}
