-- Add updated question count and duration enum values (5..30 questions, 5m..30m durations)
ALTER TYPE "QuestionPreference" ADD VALUE IF NOT EXISTS '10';
ALTER TYPE "QuestionPreference" ADD VALUE IF NOT EXISTS '15';
ALTER TYPE "QuestionPreference" ADD VALUE IF NOT EXISTS '20';
ALTER TYPE "QuestionPreference" ADD VALUE IF NOT EXISTS '30';

ALTER TYPE "TimePreference" ADD VALUE IF NOT EXISTS '10';
ALTER TYPE "TimePreference" ADD VALUE IF NOT EXISTS '20';
