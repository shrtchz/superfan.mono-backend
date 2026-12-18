-- Production-grade UTC standardization:
-- Converts critical financial, streak, quiz, notification, and activity timestamp
-- columns from `timestamp without time zone` to `timestamptz(3)`, preserving
-- existing UTC wall-clock values without any host-timezone shift.
-- Idempotent: skips columns already migrated to `timestamp with time zone`.

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type = 'timestamp without time zone'
      AND table_name IN (
        'User',
        'ongoing_quizzes',
        'Notification',
        'ActivityMonitor',
        'ActivityWallet',
        'LedgerJournalLine',
        'Payout',
        'UserWithdrawalWallet',
        'VersusRequest',
        'WalletTransaction',
        'live_quiz_attempts',
        'ongoing_live_quiz',
        'platform_settings'
      )
    ORDER BY table_name, column_name
  LOOP
    EXECUTE format(
      'ALTER TABLE %I.%I ALTER COLUMN %I TYPE TIMESTAMPTZ(3) USING %I AT TIME ZONE ''UTC''',
      'public',
      rec.table_name,
      rec.column_name,
      rec.column_name
    );
  END LOOP;
END $$;
