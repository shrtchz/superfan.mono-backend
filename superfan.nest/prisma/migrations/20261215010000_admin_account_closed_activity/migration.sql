-- Track admin account closures in the dashboard Recent updates feed.
ALTER TYPE "ActivityType" ADD VALUE IF NOT EXISTS 'admin_account_closed';
