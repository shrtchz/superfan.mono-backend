-- Timed quizzes only: duration must keep 24-60 seconds per question in 5-minute steps.
-- Question counts: 5, 10, 15, 20, 25, 30
-- Durations (minutes): 5, 10, 15, 20, 25, 30

BEGIN;

CREATE TYPE "QuestionPreference_new" AS ENUM ('5', '10', '15', '20', '25', '30');
CREATE TYPE "TimePreference_new" AS ENUM ('5', '10', '15', '20', '25', '30');

ALTER TABLE "User" ALTER COLUMN "questionPreference" TYPE TEXT USING "questionPreference"::text;
ALTER TABLE "User" ALTER COLUMN "timePreference" TYPE TEXT USING "timePreference"::text;

UPDATE "User"
SET
  "timePreference" = CASE
    WHEN "questionPreference" IS NULL THEN NULL
    WHEN "timePreference" IS NULL THEN NULL
    WHEN "questionPreference" = '5' THEN '5'
    WHEN "questionPreference" = '25' THEN
      CASE
        WHEN "timePreference" = '5' THEN '10'
        WHEN "timePreference" IN ('10', '15') THEN '15'
        WHEN "timePreference" IN ('20', '25') THEN '25'
        WHEN "timePreference" IN ('30', '45', '60', 'unlimited') THEN '25'
        ELSE '10'
      END
    ELSE
      CASE
        WHEN "timePreference" IN ('5', '10', '15') THEN '15'
        WHEN "timePreference" = '20' THEN '20'
        WHEN "timePreference" = '25' THEN '25'
        WHEN "timePreference" IN ('30', '45', '60', 'unlimited') THEN '30'
        ELSE '15'
      END
  END,
  "questionPreference" = CASE
    WHEN "questionPreference" IN ('5', '10', '15', '20', '25') THEN "questionPreference"
    WHEN "questionPreference" IN ('50', '100', '200', '400', '1000') THEN '30'
    ELSE NULL
  END;

ALTER TABLE "User"
  ALTER COLUMN "questionPreference" TYPE "QuestionPreference_new"
  USING ("questionPreference"::text::"QuestionPreference_new"),
  ALTER COLUMN "timePreference" TYPE "TimePreference_new"
  USING ("timePreference"::text::"TimePreference_new");

ALTER TYPE "QuestionPreference" RENAME TO "QuestionPreference_old";
ALTER TYPE "TimePreference" RENAME TO "TimePreference_old";
ALTER TYPE "QuestionPreference_new" RENAME TO "QuestionPreference";
ALTER TYPE "TimePreference_new" RENAME TO "TimePreference";
DROP TYPE "QuestionPreference_old";
DROP TYPE "TimePreference_old";

COMMIT;
