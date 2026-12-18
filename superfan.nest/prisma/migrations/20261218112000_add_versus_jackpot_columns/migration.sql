-- Add explicit app-funded Jackpot discriminator & campaign linkage to VersusRequest
ALTER TABLE "VersusRequest"
  ADD COLUMN IF NOT EXISTS "isAppFunded" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "jackpotCampaignId" TEXT;

-- Backfill historical app-funded Jackpot matches (zero player stake)
UPDATE "VersusRequest"
SET
  "isAppFunded" = true,
  "mode" = 'JACKPOT_1V1'
WHERE
  "hostShare" = 0
  AND "opponentShare" = 0;

-- Indexes for fast admin ledger filtering, per-mode summaries, and campaign cap queries
CREATE INDEX IF NOT EXISTS "VersusRequest_isAppFunded_jackpotCampaignId_idx"
  ON "VersusRequest" ("isAppFunded", "jackpotCampaignId");

CREATE INDEX IF NOT EXISTS "VersusRequest_mode_idx"
  ON "VersusRequest" ("mode");
