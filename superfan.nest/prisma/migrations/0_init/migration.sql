-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "HistoryType" AS ENUM ('REPORT', 'FEEDBACK');

-- CreateEnum
CREATE TYPE "SubmittedBy" AS ENUM ('ADMIN', 'USER', 'SYSTEM');

-- CreateEnum
CREATE TYPE "PayoutStatus" AS ENUM ('COMPLETED', 'PENDING');

-- CreateEnum
CREATE TYPE "PayoutMethod" AS ENUM ('BUSHA', 'FLUTTERWAVE', 'MONNIFY');

-- CreateEnum
CREATE TYPE "TaskPriority" AS ENUM ('HIGH', 'MEDIUM', 'LOW');

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('PENDING', 'COMPLETED');

-- CreateEnum
CREATE TYPE "ActivityType" AS ENUM ('user_registered', 'content_approved', 'report_submitted', 'subadmin_registered', 'credit', 'debit');

-- CreateEnum
CREATE TYPE "ActivityStatus" AS ENUM ('PENDING', 'SUCCESS', 'FAILED');

-- CreateEnum
CREATE TYPE "ReferralStatus" AS ENUM ('CLICKED', 'SIGNED_UP', 'FIRST_TEST_COMPLETED');

-- CreateEnum
CREATE TYPE "SubscriptionPlan" AS ENUM ('FREE', 'PREMIUM_PRO', 'PREMIUM_PRO_MAX');

-- CreateEnum
CREATE TYPE "TestLevel" AS ENUM ('basic', 'intermediate', 'advanced');

-- CreateEnum
CREATE TYPE "EarningStatus" AS ENUM ('PENDING', 'AVAILABLE', 'PAID_OUT');

-- CreateEnum
CREATE TYPE "QuestionPreference" AS ENUM ('5', '25', '50', '100', '200', '400', '1000');

-- CreateEnum
CREATE TYPE "TimePreference" AS ENUM ('5', '25', '15', '30', '45', '60', 'unlimited');

-- CreateEnum
CREATE TYPE "BankTransferStatus" AS ENUM ('PENDING', 'PAID', 'EXPIRED', 'FAILED', 'CANCELLED', 'SUCCESS');

-- CreateEnum
CREATE TYPE "KycStatus" AS ENUM ('UNVERIFIED', 'PENDING', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "KycTier" AS ENUM ('TIER_0', 'TIER_1');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('ORDERED', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReturnStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'COMPLETED');

-- CreateEnum
CREATE TYPE "AdStatus" AS ENUM ('PENDING', 'ACTIVE', 'PAUSED', 'COMPLETED');

-- CreateEnum
CREATE TYPE "AdEventType" AS ENUM ('VIEW_START', 'COMPLETION', 'CLICK', 'REWARD_AWARDED', 'REWARD_SUPPRESSED');

-- CreateTable
CREATE TABLE "User" (
    "id" SERIAL NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT,
    "email" TEXT NOT NULL,
    "password" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "referral_code" TEXT,
    "phone" TEXT,
    "clerkUserId" TEXT,
    "roleName" TEXT NOT NULL,
    "login_timestamp" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT false,
    "verificationCode" TEXT,
    "verificationCodeExpiry" TIMESTAMP(3),
    "profilePicture" TEXT,
    "profileThumb" TEXT,
    "profilePicturePublicId" TEXT,
    "profileThumbPublicId" TEXT,
    "verify_photo" TEXT,
    "address" TEXT,
    "bvn" TEXT,
    "country" TEXT,
    "postal_code" TEXT,
    "dob" TIMESTAMP(3),
    "nin" TEXT,
    "resetToken" TEXT,
    "resetTokenExpiry" TIMESTAMP(3),
    "banReason" TEXT,
    "unBanReason" TEXT,
    "banCategory" TEXT,
    "userCode" TEXT,
    "isBanned" BOOLEAN NOT NULL DEFAULT false,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "state" TEXT,
    "referredByCode" TEXT,
    "languagePreference" TEXT,
    "subjectPreference" TEXT,
    "subscriptionPlan" "SubscriptionPlan",
    "testLevel" "TestLevel",
    "login_method" TEXT,
    "ip_address" TEXT,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "lastSeen" TIMESTAMP(3),
    "subAccountCode" TEXT,
    "accountNumber" TEXT,
    "accounts" JSONB,
    "bankCode" TEXT,
    "location" TEXT,
    "flw_customer_id" TEXT,
    "busha_customer_id" TEXT,
    "busha_balance_id" TEXT,
    "bitnob_customer_id" TEXT,
    "kyc_status" "KycStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "kyc_tier" "KycTier" NOT NULL DEFAULT 'TIER_0',
    "didit_session_id" TEXT,
    "didit_verification_id" TEXT,
    "kyc_rejection_reason" TEXT,
    "kyc_verified_at" TIMESTAMP(3),
    "lifetime_points" INTEGER NOT NULL DEFAULT 0,
    "dailyStreak" INTEGER NOT NULL DEFAULT 0,
    "lastStreakDate" TIMESTAMP(3),
    "questionPreference" "QuestionPreference",
    "timePreference" "TimePreference",
    "submissionMode" TEXT DEFAULT 'interval',
    "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
    "twoFactorMethod" TEXT,
    "twoFactorSecret" TEXT,
    "twoFactorPhone" TEXT,
    "twoFactorOtp" TEXT,
    "twoFactorOtpExpiry" TIMESTAMP(3),
    "accountReference" TEXT,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Reward" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "reference" TEXT,
    "type" TEXT NOT NULL,
    "status" "EarningStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Reward_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Point" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "points" INTEGER NOT NULL,
    "reference" TEXT,
    "type" TEXT NOT NULL,
    "accountType" TEXT NOT NULL DEFAULT 'Gold',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Point_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Admin" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "roleId" INTEGER NOT NULL,

    CONSTRAINT "Admin_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subscription" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "subscriptionPlan" "SubscriptionPlan" NOT NULL,
    "status" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "debitAmount" INTEGER NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3) NOT NULL,
    "paymentMethod" TEXT,
    "mandateReference" TEXT,
    "paymentReference" TEXT,
    "cardToken" TEXT,
    "paymentDates" JSONB,
    "paymentStatus" TEXT NOT NULL,
    "mandateCode" TEXT,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionDebit" (
    "id" SERIAL NOT NULL,
    "subscriptionId" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "debitDate" TIMESTAMP(3) NOT NULL,
    "paymentReference" TEXT NOT NULL,
    "transactionRef" TEXT,
    "status" TEXT NOT NULL,
    "narration" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionDebit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentProcessor" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "publicKey" TEXT,
    "secretKey" TEXT,
    "additionalFields" JSONB,
    "isEnabled" BOOLEAN NOT NULL DEFAULT false,
    "isConnected" BOOLEAN NOT NULL DEFAULT false,
    "lastSync" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentProcessor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankTransfer" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "transactionReference" TEXT NOT NULL,
    "paymentReference" TEXT NOT NULL,
    "accountNumber" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "bankCode" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "fee" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "totalPayable" DECIMAL(18,2) NOT NULL,
    "ussdPayment" TEXT,
    "collectionChannel" TEXT,
    "productInformation" TEXT,
    "status" "BankTransferStatus" NOT NULL DEFAULT 'PENDING',
    "requestTime" TIMESTAMP(3) NOT NULL,
    "expiresOn" TIMESTAMP(3) NOT NULL,
    "accountDurationSeconds" INTEGER NOT NULL,
    "paidAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentPlan" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "amount" TEXT,
    "interval" TEXT,
    "duration" INTEGER,
    "payment_plan_id" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubAdmin" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "roleId" INTEGER NOT NULL,

    CONSTRAINT "SubAdmin_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubAdminInvite" (
    "id" SERIAL NOT NULL,
    "email" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "adminType" TEXT NOT NULL DEFAULT 'subadmin',
    "invitedById" INTEGER,

    CONSTRAINT "SubAdminInvite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Permission" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,

    CONSTRAINT "Permission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_settings" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "Role" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Role_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RolePermission" (
    "id" SERIAL NOT NULL,
    "roleId" INTEGER NOT NULL,
    "permissionId" INTEGER NOT NULL,

    CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubAdminPermission" (
    "id" SERIAL NOT NULL,
    "subAdminId" INTEGER,
    "permissionId" INTEGER NOT NULL,
    "inviteId" INTEGER,

    CONSTRAINT "SubAdminPermission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Task" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "priority" "TaskPriority" NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'PENDING',
    "dueDate" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "assignTo" TEXT NOT NULL,
    "assignmentDate" TIMESTAMP(3) NOT NULL,
    "assignerId" INTEGER NOT NULL,
    "assignerFirstName" TEXT NOT NULL,
    "assignerLastName" TEXT NOT NULL,
    "assignerUserName" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "isDeleted" BOOLEAN NOT NULL,
    "isMemo" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaskMessage" (
    "id" SERIAL NOT NULL,
    "taskId" INTEGER NOT NULL,
    "senderId" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Sent',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "amount" DOUBLE PRECISION,
    "type" TEXT,
    "data" JSONB,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminAccessAudit" (
    "id" SERIAL NOT NULL,
    "targetAdminId" INTEGER NOT NULL,
    "targetAdminName" TEXT NOT NULL,
    "changedById" INTEGER NOT NULL,
    "changedByName" TEXT NOT NULL,
    "roleBefore" TEXT NOT NULL,
    "roleAfter" TEXT NOT NULL,
    "permissionsAdded" JSONB NOT NULL,
    "permissionsRemoved" JSONB NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAccessAudit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Quote" (
    "id" SERIAL NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Quote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Referral" (
    "id" SERIAL NOT NULL,
    "referrerId" INTEGER NOT NULL,
    "refereeId" INTEGER NOT NULL,
    "status" "ReferralStatus" NOT NULL DEFAULT 'SIGNED_UP',
    "signupRewardGiven" BOOLEAN NOT NULL DEFAULT false,
    "testRewardGiven" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Referral_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChallengeInvite" (
    "id" SERIAL NOT NULL,
    "senderId" INTEGER NOT NULL,
    "receiverId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChallengeInvite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VersusRequest" (
    "id" SERIAL NOT NULL,
    "hostId" INTEGER NOT NULL,
    "opponentId" INTEGER NOT NULL,
    "mode" TEXT NOT NULL,
    "jackpot" DOUBLE PRECISION NOT NULL,
    "hostShare" DOUBLE PRECISION NOT NULL,
    "opponentShare" DOUBLE PRECISION NOT NULL,
    "hostFundingAccount" TEXT NOT NULL,
    "opponentFundingAccount" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "escrowStatus" TEXT NOT NULL DEFAULT 'HELD',
    "escrowTxRef" TEXT NOT NULL,
    "refundTxRef" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "language" TEXT NOT NULL DEFAULT 'Yoruba',
    "subject" TEXT NOT NULL DEFAULT 'General',
    "level" TEXT NOT NULL DEFAULT 'Basic',
    "questionsCount" INTEGER NOT NULL DEFAULT 25,
    "durationMinutes" INTEGER NOT NULL DEFAULT 5,
    "hostReady" BOOLEAN NOT NULL DEFAULT true,
    "opponentReady" BOOLEAN NOT NULL DEFAULT false,
    "opponentFunded" BOOLEAN NOT NULL DEFAULT false,
    "matchReference" TEXT,
    "hostScore" INTEGER,
    "hostTimeSeconds" DOUBLE PRECISION,
    "hostAccuracy" DOUBLE PRECISION,
    "hostStreak" INTEGER,
    "hostCompletedAt" TIMESTAMP(3),
    "hostOutcome" TEXT,
    "opponentScore" INTEGER,
    "opponentTimeSeconds" DOUBLE PRECISION,
    "opponentAccuracy" DOUBLE PRECISION,
    "opponentStreak" INTEGER,
    "opponentCompletedAt" TIMESTAMP(3),
    "opponentOutcome" TEXT,
    "winnerId" INTEGER,
    "outcome" TEXT,
    "jackpotWon" DOUBLE PRECISION DEFAULT 0,
    "payoutStatus" TEXT NOT NULL DEFAULT 'UNPAID',
    "payoutTxRef" TEXT,
    "settledAt" TIMESTAMP(3),
    "questions" JSONB,
    "hostAnswers" JSONB,
    "opponentAnswers" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VersusRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Friend" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "friendId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Friend_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_devices" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "userAgent" TEXT NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserWithdrawalBank" (
    "id" SERIAL NOT NULL,
    "accountName" TEXT NOT NULL,
    "accountNumber" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "bankCode" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserWithdrawalBank_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserWithdrawalWallet" (
    "id" SERIAL NOT NULL,
    "walletAddress" TEXT NOT NULL,
    "recipientId" TEXT,
    "symbol" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserWithdrawalWallet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserCard" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "cardToken" TEXT,
    "cardNumber" TEXT,
    "maskedPan" TEXT,
    "cardType" TEXT,
    "expiry" TEXT,
    "issuer" TEXT,
    "country" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ongoing_quizzes" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "testQuiz" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "testLevel" TEXT NOT NULL,
    "totalEarning" INTEGER NOT NULL,
    "totalEarninginUSDC" INTEGER,
    "totalEarninginUSDT" INTEGER,
    "totalEarninginNaira" DOUBLE PRECISION,
    "totalQuestions" INTEGER NOT NULL,
    "totalTime" INTEGER,
    "baseScore" INTEGER,
    "accuracyPercent" INTEGER,
    "correctAnswers" INTEGER,
    "attemptedAnswers" INTEGER,
    "isRandom" BOOLEAN NOT NULL DEFAULT false,
    "submissionMode" TEXT NOT NULL DEFAULT 'interval',
    "accuracyBonus" INTEGER,
    "speedBonus" INTEGER,
    "streakMultiplier" INTEGER,
    "adBonuses" INTEGER,
    "quizTimeSeconds" INTEGER,
    "quizTime" TEXT,
    "timeRemaining" INTEGER NOT NULL,
    "questions" JSONB NOT NULL,
    "answers" JSONB NOT NULL DEFAULT '[]',
    "currentIndex" INTEGER NOT NULL DEFAULT 0,
    "earnedAmount" INTEGER NOT NULL DEFAULT 0,
    "isCompleted" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ongoing_quizzes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuizAttempt" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "quizId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "isStarted" BOOLEAN NOT NULL,
    "isCompleted" BOOLEAN NOT NULL,

    CONSTRAINT "QuizAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ongoing_live_quiz" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "quizIds" TEXT[],
    "streamId" INTEGER,
    "questions" JSONB,
    "answers" JSONB,
    "totalEarning" INTEGER,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ongoing_live_quiz_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "live_quiz_attempts" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "quizId" TEXT NOT NULL,
    "ongoingLiveQuizId" INTEGER,
    "totalPrize" INTEGER,
    "recipients" INTEGER,
    "unitPrize" INTEGER,
    "earning" INTEGER NOT NULL DEFAULT 0,
    "isWinner" BOOLEAN NOT NULL DEFAULT false,
    "isCompleted" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "live_quiz_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LiveQuizLeaderboard" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "quizId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "rewardType" TEXT,
    "isWinner" BOOLEAN NOT NULL DEFAULT false,
    "participants" INTEGER NOT NULL DEFAULT 0,
    "unitPrize" INTEGER NOT NULL DEFAULT 0,
    "rewardStatus" TEXT NOT NULL DEFAULT 'pending',
    "quizDate" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LiveQuizLeaderboard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuizLeaderboard" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "quizId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "testLevel" TEXT NOT NULL,
    "score" INTEGER,
    "selectedAnswer" TEXT NOT NULL,
    "quizTimeSeconds" INTEGER,
    "quizTime" TEXT,
    "accuracyBonus" TEXT,
    "position" INTEGER,
    "correctAnswer" TEXT NOT NULL,
    "earning" INTEGER NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuizLeaderboard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Wallet" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "balance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "savingsBalance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "checkingBalance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "usdcBalance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "usdtBalance" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "Wallet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletTransaction" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "provider" VARCHAR(64),
    "fee" DOUBLE PRECISION DEFAULT 0,
    "net_amount" DOUBLE PRECISION,
    "type" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "username" TEXT,
    "account_name" TEXT,
    "payment_method" TEXT,
    "bank_name" TEXT,
    "cardToken" TEXT,
    "wallet_address" TEXT,
    "account_no" TEXT,
    "account_type" TEXT,
    "settlement_date" TIMESTAMP(3),
    "reference" TEXT,
    "status" TEXT,
    "total_earnings" DOUBLE PRECISION,
    "payouts" DOUBLE PRECISION,
    "last_payout" TIMESTAMP(3),
    "payment_date" TIMESTAMP(3),
    "pending_balance" DOUBLE PRECISION,
    "rewardType" TEXT,
    "transactionType" TEXT,
    "description" TEXT,
    "trx_ref" TEXT,
    "holdUntil" TIMESTAMP(3),
    "walletId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerJournalLine" (
    "id" SERIAL NOT NULL,
    "transactionId" INTEGER NOT NULL,
    "trx_ref" VARCHAR(128) NOT NULL,
    "accountCode" VARCHAR(32) NOT NULL,
    "accountName" VARCHAR(128) NOT NULL,
    "accountType" VARCHAR(32) NOT NULL,
    "debit" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "credit" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "currency" VARCHAR(16) NOT NULL DEFAULT 'NGN',
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LedgerJournalLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exchangeRate" (
    "id" SERIAL NOT NULL,
    "fromCurrency" TEXT NOT NULL,
    "toCurrency" TEXT NOT NULL,
    "rate" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "exchangeRate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CardFunding" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "walletId" INTEGER,
    "amount" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "flwRef" TEXT,
    "status" TEXT NOT NULL,
    "cardLast4" TEXT,
    "cardToken" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CardFunding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActivityMonitor" (
    "id" SERIAL NOT NULL,
    "type" "ActivityType" NOT NULL,
    "actorId" INTEGER,
    "actorName" TEXT NOT NULL,
    "actorEmail" TEXT NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ActivityMonitor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActivityWallet" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "type" "ActivityType" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL,
    "reference" TEXT,
    "status" "ActivityStatus" NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ActivityWallet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BushaBalance" (
    "id" SERIAL NOT NULL,
    "balance_id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,

    CONSTRAINT "BushaBalance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BushaQuotes" (
    "id" SERIAL NOT NULL,
    "quote_id" TEXT NOT NULL,
    "user_id" INTEGER NOT NULL,
    "customer_id" TEXT NOT NULL,
    "source_currency" TEXT NOT NULL,
    "target_currency" TEXT NOT NULL,
    "source_amount" TEXT NOT NULL,
    "target_amount" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BushaQuotes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BushaTransfer" (
    "id" SERIAL NOT NULL,
    "trf_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "pay_in" JSONB,
    "fees" JSONB,
    "quote_id" TEXT,
    "profile_id" TEXT,
    "source_currency" TEXT,
    "target_currency" TEXT,
    "source_amount" TEXT,
    "target_amount" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BushaTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payout" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "method" "PayoutMethod" NOT NULL,
    "reference" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "PayoutStatus" NOT NULL DEFAULT 'PENDING',
    "provider" TEXT,
    "metadata" JSONB,
    "providerRef" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Payout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bitnobWithdrawal" (
    "id" SERIAL NOT NULL,
    "transactionId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "memo" TEXT,
    "description" TEXT,
    "hash" TEXT,
    "fee" TEXT,
    "success_timestamp" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bitnobWithdrawal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserHistory" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "creatorId" INTEGER NOT NULL,
    "type" "HistoryType" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "submittedBy" "SubmittedBy" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Stream" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "privacyStatus" TEXT NOT NULL,
    "broadcastId" TEXT,
    "streamId" TEXT,
    "rtmpUrl" TEXT,
    "streamKey" TEXT,
    "networkPlatform" TEXT NOT NULL DEFAULT 'unknown',
    "streamUrl" TEXT,
    "liveTiming" TEXT,
    "preRecordedTiming" TEXT,
    "status" TEXT NOT NULL,
    "scheduledDate" TIMESTAMP(3),
    "category" TEXT,
    "thumbnailUrl" TEXT,
    "recordedVideoUrl" TEXT,
    "duration" TEXT,
    "lockChat" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Stream_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Podcast" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "episode" INTEGER NOT NULL,
    "host" TEXT NOT NULL,
    "guest" TEXT,
    "youtubeVideoId" TEXT NOT NULL,
    "youtubeUrl" TEXT NOT NULL,
    "thumbnailUrl" TEXT,
    "duration" TEXT,
    "privacyStatus" TEXT NOT NULL DEFAULT 'private',
    "uploadStatus" TEXT NOT NULL DEFAULT 'PROCESSING',
    "publishedAt" TIMESTAMP(3),
    "createdById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Podcast_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stream_chat_lock_logs" (
    "id" SERIAL NOT NULL,
    "streamId" INTEGER NOT NULL,
    "adminId" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stream_chat_lock_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StreamUserBan" (
    "id" SERIAL NOT NULL,
    "streamId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "banReason" TEXT,
    "bannedBy" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StreamUserBan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "YouTubeToken" (
    "id" SERIAL NOT NULL,
    "service" TEXT NOT NULL DEFAULT 'youtube',
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "expiryDate" TIMESTAMP(3),
    "scope" TEXT,
    "tokenType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "YouTubeToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StreamComment" (
    "id" SERIAL NOT NULL,
    "streamId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "parentId" INTEGER,
    "rootId" INTEGER,
    "replyToUserId" INTEGER,
    "depth" INTEGER NOT NULL DEFAULT 0,
    "legacyReplyId" INTEGER,
    "message" TEXT NOT NULL,
    "likesCount" INTEGER NOT NULL DEFAULT 0,
    "reportsCount" INTEGER NOT NULL DEFAULT 0,
    "isDeleted" BOOLEAN NOT NULL,
    "isWinner" BOOLEAN NOT NULL DEFAULT false,
    "isPinned" BOOLEAN NOT NULL DEFAULT false,
    "winAmount" DOUBLE PRECISION,
    "liveQuizId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StreamComment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommentLike" (
    "id" SERIAL NOT NULL,
    "commentId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentLike_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommentReply" (
    "id" SERIAL NOT NULL,
    "commentId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    "likesCount" INTEGER NOT NULL DEFAULT 0,
    "reportsCount" INTEGER NOT NULL DEFAULT 0,
    "isDeleted" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommentReply_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommentReplyLike" (
    "id" SERIAL NOT NULL,
    "replyId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentReplyLike_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommentReplyReport" (
    "id" SERIAL NOT NULL,
    "replyId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentReplyReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommentReport" (
    "id" SERIAL NOT NULL,
    "commentId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Product" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "price" TEXT NOT NULL,
    "priceAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "images" TEXT[],
    "colors" TEXT[],
    "sizes" TEXT[],
    "badge" TEXT,
    "description" TEXT,
    "stock" INTEGER NOT NULL DEFAULT 100,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" SERIAL NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'ORDERED',
    "totalAmount" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "shippingFee" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "vatAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "paymentMethod" TEXT NOT NULL,
    "subWallet" TEXT,
    "paymentStatus" TEXT NOT NULL DEFAULT 'PAID',
    "fullName" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "phoneCode" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "productId" INTEGER,
    "productName" TEXT NOT NULL,
    "productImage" TEXT,
    "price" DOUBLE PRECISION NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "color" TEXT,
    "size" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderReturn" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "productId" INTEGER,
    "productName" TEXT NOT NULL,
    "productImage" TEXT,
    "price" DOUBLE PRECISION NOT NULL,
    "reason" TEXT NOT NULL,
    "refundMethod" TEXT NOT NULL DEFAULT 'mastercard',
    "status" "ReturnStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderReturn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdCampaign" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER,
    "username" TEXT,
    "headline" TEXT NOT NULL,
    "description" TEXT,
    "buttonLabel" TEXT,
    "websiteUrl" TEXT,
    "mediaUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mediaType" TEXT,
    "dailyFee" INTEGER NOT NULL DEFAULT 500,
    "totalFee" INTEGER NOT NULL,
    "days" INTEGER NOT NULL DEFAULT 1,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3),
    "runContinuously" BOOLEAN NOT NULL DEFAULT true,
    "ageRange" TEXT,
    "placementType" TEXT,
    "pricingModel" TEXT,
    "questionBlocks" INTEGER NOT NULL DEFAULT 0,
    "guaranteedDailyViews" INTEGER NOT NULL DEFAULT 1000,
    "pausedByAdmin" BOOLEAN NOT NULL DEFAULT false,
    "approvedByAdmin" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "views" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "paymentStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "paymentRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdPlacement" (
    "id" SERIAL NOT NULL,
    "campaignId" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "placementType" TEXT,
    "mediaUrl" TEXT NOT NULL,
    "durationSec" INTEGER NOT NULL DEFAULT 30,
    "skipAllowed" BOOLEAN NOT NULL DEFAULT false,
    "skipAfterSec" INTEGER NOT NULL DEFAULT 0,
    "pointsAwardActive" BOOLEAN NOT NULL DEFAULT false,
    "pointsAwardAmount" INTEGER NOT NULL DEFAULT 0,
    "pricingModel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdPlacement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdEvent" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER,
    "campaignId" INTEGER NOT NULL,
    "placementId" INTEGER,
    "quizId" TEXT,
    "eventType" "AdEventType" NOT NULL DEFAULT 'VIEW_START',
    "pointsGiven" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuizSession" (
    "id" TEXT NOT NULL,
    "quizId" TEXT NOT NULL,
    "quizTitle" TEXT NOT NULL,
    "creatorId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "finalRankings" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuizSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuizSessionParticipant" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "score" INTEGER NOT NULL DEFAULT 0,
    "accuracy" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "correctAnswers" INTEGER NOT NULL DEFAULT 0,
    "attemptedAnswers" INTEGER NOT NULL DEFAULT 0,
    "totalQuestions" INTEGER NOT NULL DEFAULT 0,
    "timeSeconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "rank" INTEGER,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuizSessionParticipant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuizInvitation" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "quizId" TEXT NOT NULL,
    "quizTitle" TEXT NOT NULL,
    "senderId" INTEGER NOT NULL,
    "recipientId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuizInvitation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");

-- CreateIndex
CREATE UNIQUE INDEX "User_referral_code_key" ON "User"("referral_code");

-- CreateIndex
CREATE UNIQUE INDEX "User_clerkUserId_key" ON "User"("clerkUserId");

-- CreateIndex
CREATE UNIQUE INDEX "User_didit_session_id_key" ON "User"("didit_session_id");

-- CreateIndex
CREATE UNIQUE INDEX "Admin_userId_key" ON "Admin"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionDebit_paymentReference_key" ON "SubscriptionDebit"("paymentReference");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransfer_transactionReference_key" ON "BankTransfer"("transactionReference");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransfer_paymentReference_key" ON "BankTransfer"("paymentReference");

-- CreateIndex
CREATE INDEX "BankTransfer_userId_idx" ON "BankTransfer"("userId");

-- CreateIndex
CREATE INDEX "BankTransfer_transactionReference_idx" ON "BankTransfer"("transactionReference");

-- CreateIndex
CREATE INDEX "BankTransfer_paymentReference_idx" ON "BankTransfer"("paymentReference");

-- CreateIndex
CREATE INDEX "BankTransfer_status_idx" ON "BankTransfer"("status");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentPlan_name_key" ON "PaymentPlan"("name");

-- CreateIndex
CREATE UNIQUE INDEX "SubAdmin_userId_key" ON "SubAdmin"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "SubAdminInvite_token_key" ON "SubAdminInvite"("token");

-- CreateIndex
CREATE UNIQUE INDEX "Permission_name_key" ON "Permission"("name");

-- CreateIndex
CREATE UNIQUE INDEX "RolePermission_roleId_permissionId_key" ON "RolePermission"("roleId", "permissionId");

-- CreateIndex
CREATE UNIQUE INDEX "SubAdminPermission_inviteId_permissionId_key" ON "SubAdminPermission"("inviteId", "permissionId");

-- CreateIndex
CREATE INDEX "AdminAccessAudit_targetAdminId_idx" ON "AdminAccessAudit"("targetAdminId");

-- CreateIndex
CREATE INDEX "AdminAccessAudit_changedById_idx" ON "AdminAccessAudit"("changedById");

-- CreateIndex
CREATE INDEX "AdminAccessAudit_changedAt_idx" ON "AdminAccessAudit"("changedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ChallengeInvite_senderId_receiverId_key" ON "ChallengeInvite"("senderId", "receiverId");

-- CreateIndex
CREATE UNIQUE INDEX "VersusRequest_escrowTxRef_key" ON "VersusRequest"("escrowTxRef");

-- CreateIndex
CREATE UNIQUE INDEX "VersusRequest_refundTxRef_key" ON "VersusRequest"("refundTxRef");

-- CreateIndex
CREATE INDEX "VersusRequest_hostId_idx" ON "VersusRequest"("hostId");

-- CreateIndex
CREATE INDEX "VersusRequest_opponentId_idx" ON "VersusRequest"("opponentId");

-- CreateIndex
CREATE INDEX "VersusRequest_status_expiresAt_idx" ON "VersusRequest"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Friend_userId_friendId_key" ON "Friend"("userId", "friendId");

-- CreateIndex
CREATE INDEX "user_devices_userId_idx" ON "user_devices"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_devices_userId_fingerprint_key" ON "user_devices"("userId", "fingerprint");

-- CreateIndex
CREATE INDEX "UserCard_userId_idx" ON "UserCard"("userId");

-- CreateIndex
CREATE INDEX "ongoing_quizzes_userId_idx" ON "ongoing_quizzes"("userId");

-- CreateIndex
CREATE INDEX "ongoing_quizzes_userId_isCompleted_idx" ON "ongoing_quizzes"("userId", "isCompleted");

-- CreateIndex
CREATE UNIQUE INDEX "QuizAttempt_quizId_key" ON "QuizAttempt"("quizId");

-- CreateIndex
CREATE INDEX "live_quiz_attempts_quizId_idx" ON "live_quiz_attempts"("quizId");

-- CreateIndex
CREATE INDEX "live_quiz_attempts_userId_idx" ON "live_quiz_attempts"("userId");

-- CreateIndex
CREATE INDEX "live_quiz_attempts_quizId_isCompleted_idx" ON "live_quiz_attempts"("quizId", "isCompleted");

-- CreateIndex
CREATE UNIQUE INDEX "live_quiz_attempts_userId_quizId_key" ON "live_quiz_attempts"("userId", "quizId");

-- CreateIndex
CREATE INDEX "LiveQuizLeaderboard_userId_idx" ON "LiveQuizLeaderboard"("userId");

-- CreateIndex
CREATE INDEX "LiveQuizLeaderboard_quizId_idx" ON "LiveQuizLeaderboard"("quizId");

-- CreateIndex
CREATE INDEX "LiveQuizLeaderboard_quizDate_idx" ON "LiveQuizLeaderboard"("quizDate");

-- CreateIndex
CREATE INDEX "QuizLeaderboard_userId_idx" ON "QuizLeaderboard"("userId");

-- CreateIndex
CREATE INDEX "QuizLeaderboard_quizId_idx" ON "QuizLeaderboard"("quizId");

-- CreateIndex
CREATE UNIQUE INDEX "Wallet_userId_key" ON "Wallet"("userId");

-- CreateIndex
CREATE INDEX "WalletTransaction_userId_createdAt_idx" ON "WalletTransaction"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "WalletTransaction_type_idx" ON "WalletTransaction"("type");

-- CreateIndex
CREATE INDEX "WalletTransaction_status_idx" ON "WalletTransaction"("status");

-- CreateIndex
CREATE INDEX "WalletTransaction_account_type_idx" ON "WalletTransaction"("account_type");

-- CreateIndex
CREATE INDEX "WalletTransaction_currency_idx" ON "WalletTransaction"("currency");

-- CreateIndex
CREATE INDEX "LedgerJournalLine_transactionId_idx" ON "LedgerJournalLine"("transactionId");

-- CreateIndex
CREATE INDEX "LedgerJournalLine_trx_ref_idx" ON "LedgerJournalLine"("trx_ref");

-- CreateIndex
CREATE UNIQUE INDEX "exchangeRate_fromCurrency_toCurrency_key" ON "exchangeRate"("fromCurrency", "toCurrency");

-- CreateIndex
CREATE UNIQUE INDEX "CardFunding_reference_key" ON "CardFunding"("reference");

-- CreateIndex
CREATE INDEX "ActivityMonitor_createdAt_idx" ON "ActivityMonitor"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BushaBalance_balance_id_key" ON "BushaBalance"("balance_id");

-- CreateIndex
CREATE UNIQUE INDEX "BushaQuotes_quote_id_key" ON "BushaQuotes"("quote_id");

-- CreateIndex
CREATE UNIQUE INDEX "BushaTransfer_trf_id_key" ON "BushaTransfer"("trf_id");

-- CreateIndex
CREATE UNIQUE INDEX "Payout_reference_key" ON "Payout"("reference");

-- CreateIndex
CREATE INDEX "UserHistory_userId_idx" ON "UserHistory"("userId");

-- CreateIndex
CREATE INDEX "UserHistory_createdAt_idx" ON "UserHistory"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Podcast_youtubeVideoId_key" ON "Podcast"("youtubeVideoId");

-- CreateIndex
CREATE INDEX "Podcast_publishedAt_idx" ON "Podcast"("publishedAt");

-- CreateIndex
CREATE INDEX "Podcast_createdById_idx" ON "Podcast"("createdById");

-- CreateIndex
CREATE INDEX "stream_chat_lock_logs_streamId_idx" ON "stream_chat_lock_logs"("streamId");

-- CreateIndex
CREATE INDEX "stream_chat_lock_logs_adminId_idx" ON "stream_chat_lock_logs"("adminId");

-- CreateIndex
CREATE INDEX "stream_chat_lock_logs_createdAt_idx" ON "stream_chat_lock_logs"("createdAt");

-- CreateIndex
CREATE INDEX "StreamUserBan_streamId_idx" ON "StreamUserBan"("streamId");

-- CreateIndex
CREATE INDEX "StreamUserBan_userId_idx" ON "StreamUserBan"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "StreamUserBan_streamId_userId_key" ON "StreamUserBan"("streamId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "YouTubeToken_service_key" ON "YouTubeToken"("service");

-- CreateIndex
CREATE UNIQUE INDEX "StreamComment_legacyReplyId_key" ON "StreamComment"("legacyReplyId");

-- CreateIndex
CREATE INDEX "StreamComment_streamId_createdAt_idx" ON "StreamComment"("streamId", "createdAt");

-- CreateIndex
CREATE INDEX "StreamComment_parentId_createdAt_idx" ON "StreamComment"("parentId", "createdAt");

-- CreateIndex
CREATE INDEX "StreamComment_rootId_createdAt_idx" ON "StreamComment"("rootId", "createdAt");

-- CreateIndex
CREATE INDEX "StreamComment_replyToUserId_idx" ON "StreamComment"("replyToUserId");

-- CreateIndex
CREATE INDEX "StreamComment_liveQuizId_idx" ON "StreamComment"("liveQuizId");

-- CreateIndex
CREATE UNIQUE INDEX "CommentLike_commentId_userId_key" ON "CommentLike"("commentId", "userId");

-- CreateIndex
CREATE INDEX "CommentReply_commentId_idx" ON "CommentReply"("commentId");

-- CreateIndex
CREATE UNIQUE INDEX "CommentReplyLike_replyId_userId_key" ON "CommentReplyLike"("replyId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "CommentReplyReport_replyId_userId_key" ON "CommentReplyReport"("replyId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "CommentReport_commentId_userId_key" ON "CommentReport"("commentId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_orderNumber_key" ON "Order"("orderNumber");

-- CreateIndex
CREATE INDEX "Order_userId_idx" ON "Order"("userId");

-- CreateIndex
CREATE INDEX "OrderItem_orderId_idx" ON "OrderItem"("orderId");

-- CreateIndex
CREATE INDEX "OrderReturn_orderId_idx" ON "OrderReturn"("orderId");

-- CreateIndex
CREATE INDEX "OrderReturn_userId_idx" ON "OrderReturn"("userId");

-- CreateIndex
CREATE INDEX "QuizSession_creatorId_idx" ON "QuizSession"("creatorId");

-- CreateIndex
CREATE INDEX "QuizSession_status_idx" ON "QuizSession"("status");

-- CreateIndex
CREATE INDEX "QuizSessionParticipant_userId_idx" ON "QuizSessionParticipant"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "QuizSessionParticipant_sessionId_userId_key" ON "QuizSessionParticipant"("sessionId", "userId");

-- CreateIndex
CREATE INDEX "QuizInvitation_recipientId_status_idx" ON "QuizInvitation"("recipientId", "status");

-- CreateIndex
CREATE INDEX "QuizInvitation_senderId_idx" ON "QuizInvitation"("senderId");

-- CreateIndex
CREATE UNIQUE INDEX "QuizInvitation_sessionId_recipientId_key" ON "QuizInvitation"("sessionId", "recipientId");

-- AddForeignKey
ALTER TABLE "Admin" ADD CONSTRAINT "Admin_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Admin" ADD CONSTRAINT "Admin_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionDebit" ADD CONSTRAINT "SubscriptionDebit_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankTransfer" ADD CONSTRAINT "BankTransfer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubAdmin" ADD CONSTRAINT "SubAdmin_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubAdmin" ADD CONSTRAINT "SubAdmin_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubAdminInvite" ADD CONSTRAINT "SubAdminInvite_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubAdminPermission" ADD CONSTRAINT "SubAdminPermission_inviteId_fkey" FOREIGN KEY ("inviteId") REFERENCES "SubAdminInvite"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubAdminPermission" ADD CONSTRAINT "SubAdminPermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubAdminPermission" ADD CONSTRAINT "SubAdminPermission_subAdminId_fkey" FOREIGN KEY ("subAdminId") REFERENCES "SubAdmin"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskMessage" ADD CONSTRAINT "TaskMessage_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_refereeId_fkey" FOREIGN KEY ("refereeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_referrerId_fkey" FOREIGN KEY ("referrerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChallengeInvite" ADD CONSTRAINT "ChallengeInvite_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChallengeInvite" ADD CONSTRAINT "ChallengeInvite_receiverId_fkey" FOREIGN KEY ("receiverId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VersusRequest" ADD CONSTRAINT "VersusRequest_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VersusRequest" ADD CONSTRAINT "VersusRequest_opponentId_fkey" FOREIGN KEY ("opponentId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Friend" ADD CONSTRAINT "Friend_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Friend" ADD CONSTRAINT "Friend_friendId_fkey" FOREIGN KEY ("friendId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserCard" ADD CONSTRAINT "UserCard_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ongoing_quizzes" ADD CONSTRAINT "ongoing_quizzes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuizAttempt" ADD CONSTRAINT "QuizAttempt_quizId_fkey" FOREIGN KEY ("quizId") REFERENCES "ongoing_quizzes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "live_quiz_attempts" ADD CONSTRAINT "live_quiz_attempts_ongoingLiveQuizId_fkey" FOREIGN KEY ("ongoingLiveQuizId") REFERENCES "ongoing_live_quiz"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Wallet" ADD CONSTRAINT "Wallet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CardFunding" ADD CONSTRAINT "CardFunding_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ActivityWallet" ADD CONSTRAINT "ActivityWallet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserHistory" ADD CONSTRAINT "UserHistory_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserHistory" ADD CONSTRAINT "UserHistory_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Podcast" ADD CONSTRAINT "Podcast_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stream_chat_lock_logs" ADD CONSTRAINT "stream_chat_lock_logs_streamId_fkey" FOREIGN KEY ("streamId") REFERENCES "Stream"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamUserBan" ADD CONSTRAINT "StreamUserBan_streamId_fkey" FOREIGN KEY ("streamId") REFERENCES "Stream"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamComment" ADD CONSTRAINT "StreamComment_streamId_fkey" FOREIGN KEY ("streamId") REFERENCES "Stream"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamComment" ADD CONSTRAINT "StreamComment_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "StreamComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamComment" ADD CONSTRAINT "StreamComment_rootId_fkey" FOREIGN KEY ("rootId") REFERENCES "StreamComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommentLike" ADD CONSTRAINT "CommentLike_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "StreamComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommentReply" ADD CONSTRAINT "CommentReply_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "StreamComment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommentReplyLike" ADD CONSTRAINT "CommentReplyLike_replyId_fkey" FOREIGN KEY ("replyId") REFERENCES "CommentReply"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommentReplyReport" ADD CONSTRAINT "CommentReplyReport_replyId_fkey" FOREIGN KEY ("replyId") REFERENCES "CommentReply"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommentReport" ADD CONSTRAINT "CommentReport_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "StreamComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderReturn" ADD CONSTRAINT "OrderReturn_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderReturn" ADD CONSTRAINT "OrderReturn_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdPlacement" ADD CONSTRAINT "AdPlacement_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "AdCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdEvent" ADD CONSTRAINT "AdEvent_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "AdCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdEvent" ADD CONSTRAINT "AdEvent_placementId_fkey" FOREIGN KEY ("placementId") REFERENCES "AdPlacement"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuizSession" ADD CONSTRAINT "QuizSession_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuizSessionParticipant" ADD CONSTRAINT "QuizSessionParticipant_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuizSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuizSessionParticipant" ADD CONSTRAINT "QuizSessionParticipant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuizInvitation" ADD CONSTRAINT "QuizInvitation_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuizSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuizInvitation" ADD CONSTRAINT "QuizInvitation_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuizInvitation" ADD CONSTRAINT "QuizInvitation_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
