-- 1. Add explicit app-funded Jackpot discriminator & campaign linkage to VersusRequest
ALTER TABLE "VersusRequest"
  ADD COLUMN IF NOT EXISTS "isAppFunded" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "jackpotCampaignId" TEXT;

-- 2. Backfill historical app-funded Jackpot matches (zero player stake)
UPDATE "VersusRequest"
SET
  "isAppFunded" = true,
  "mode" = 'JACKPOT_1V1'
WHERE
  "hostShare" = 0
  AND "opponentShare" = 0;

-- 3. Normalize historical app-funded escrow & draw payout statuses (no user stake was refunded)
UPDATE "VersusRequest"
SET "payoutStatus" = 'NONE'
WHERE "isAppFunded" = true
  AND "outcome" = 'DRAW'
  AND "payoutStatus" = 'REFUNDED';

UPDATE "VersusRequest"
SET "escrowStatus" = 'RELEASED'
WHERE "isAppFunded" = true
  AND "status" IN ('CANCELLED', 'DECLINED', 'EXPIRED')
  AND "escrowStatus" = 'REFUNDED';

UPDATE "VersusRequest"
SET "escrowStatus" = 'APP_FUNDED'
WHERE "isAppFunded" = true
  AND "escrowStatus" = 'HELD';

-- 4. Reclassify historical player-funded Versus payouts in WalletTransaction
--    so VERSUS_JACKPOT_PAYOUT reflects app-funded Jackpot payouts only
UPDATE "WalletTransaction" AS wt
SET
  "transactionType" = 'VERSUS_ESCROW_PAYOUT',
  "payment_method" = 'versus_escrow'
FROM "VersusRequest" AS vr
WHERE
  vr."payoutTxRef" IS NOT NULL
  AND vr."payoutTxRef" = wt."trx_ref"
  AND vr."isAppFunded" = false
  AND wt."transactionType" = 'VERSUS_JACKPOT_PAYOUT';

-- 5. Indexes for fast admin ledger filtering, per-mode summaries, and campaign cap queries
CREATE INDEX IF NOT EXISTS "VersusRequest_isAppFunded_jackpotCampaignId_idx"
  ON "VersusRequest" ("isAppFunded", "jackpotCampaignId");

CREATE INDEX IF NOT EXISTS "VersusRequest_mode_idx"
  ON "VersusRequest" ("mode");
