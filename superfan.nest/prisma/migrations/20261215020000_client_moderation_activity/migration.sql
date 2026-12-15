-- Track client self-closures, bans and unbans in the dashboard Recent updates feed.
ALTER TYPE "ActivityType" ADD VALUE IF NOT EXISTS 'client_account_closed';
ALTER TYPE "ActivityType" ADD VALUE IF NOT EXISTS 'client_account_banned';
ALTER TYPE "ActivityType" ADD VALUE IF NOT EXISTS 'client_account_unbanned';
