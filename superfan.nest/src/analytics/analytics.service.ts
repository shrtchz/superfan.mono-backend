import { Injectable } from '@nestjs/common';
import { prisma } from '../prisma/prisma';
import { WalletService } from '../wallet/wallet.service';
import {
  aggregateCountryCounts,
  aggregateStateCounts,
} from '../common/utils/country.util';


interface RevenueSourceRow {
  daily: number;
  weekly: number;
  monthly: number;
  quarterly: number;
  yearly: number;
  all_time: number;
}

interface RewardTypeRow {
  type: string;
  amount: number;
}

type RevenuePeriod = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly';
type RewardCategory = 'referral' | 'ads' | 'quiz' | 'other';

interface RevenueWindows {
  daily: Date;
  weekly: Date;
  monthly: Date;
  quarterly: Date;
  yearly: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function buildRevenueWindows(now: Date): RevenueWindows {
  const todayStartMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const startOfLastDays = (days: number) =>
    new Date(todayStartMs - (days - 1) * DAY_MS);

  return {
    daily: new Date(todayStartMs),
    weekly: startOfLastDays(7),
    monthly: startOfLastDays(30),
    quarterly: startOfLastDays(90),
    yearly: startOfLastDays(365),
  };
}

export function classifyRewardType(rawType: string): RewardCategory {
  const normalized = (rawType || '').toLowerCase();
  const tokens = normalized.split(/[^a-z]+/).filter(Boolean);

  if (tokens.includes('referral')) return 'referral';
  if (tokens.includes('ad') || tokens.includes('ads')) return 'ads';
  if (
    tokens.includes('quiz') ||
    tokens.includes('jackpot') ||
    tokens.includes('versus')
  ) {
    return 'quiz';
  }
  return 'other';
}

function toFiniteNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function normalizeSourceRow(row: RevenueSourceRow | undefined): RevenueSourceRow {
  return {
    daily: toFiniteNumber(row?.daily),
    weekly: toFiniteNumber(row?.weekly),
    monthly: toFiniteNumber(row?.monthly),
    quarterly: toFiniteNumber(row?.quarterly),
    yearly: toFiniteNumber(row?.yearly),
    all_time: toFiniteNumber(row?.all_time),
  };
}

@Injectable()
export class AnalyticsService {
  constructor(private walletService: WalletService) {}

  async fetchAdminAndInviteStats() {
    try {
      const now = new Date();

      // Start of today
      const startOfToday = new Date(now);
      startOfToday.setHours(0, 0, 0, 0);

      // Current week window: last 7 days
      const startOfCurrentWeek = new Date(now);
      startOfCurrentWeek.setDate(now.getDate() - 7);

      // Previous week window: 8–14 days ago (for true WoW comparison)
      const startOfPreviousWeek = new Date(now);
      startOfPreviousWeek.setDate(now.getDate() - 14);

      // Run all queries in parallel 🚀
      const [
        totalAdmins,
        newAdminsCurrentWeek,
        newAdminsPreviousWeek,
        totalInvites,
        invitesThisWeek,
        invitesToday,
        totalClients,
        newClientsToday,
      ] = await Promise.all([
        // ✅ Admins (superadmin + subadmin) — all active admin accounts
        prisma.user.count({
          where: {
            roleName: { in: ['superadmin', 'subadmin'] },
            active: true,
          },
        }),
        // New admins in the current 7-day window
        prisma.user.count({
          where: {
            roleName: { in: ['superadmin', 'subadmin'] },
            active: true,
            createdAt: { gte: startOfCurrentWeek },
          },
        }),
        // New admins in the prior 7-day window (for WoW delta baseline)
        prisma.user.count({
          where: {
            roleName: { in: ['superadmin', 'subadmin'] },
            active: true,
            createdAt: { gte: startOfPreviousWeek, lt: startOfCurrentWeek },
          },
        }),

        // ✅ Invites
        prisma.subAdminInvite.count(),
        prisma.subAdminInvite.count({
          where: { createdAt: { gte: startOfCurrentWeek } },
        }),
        prisma.subAdminInvite.count({
          where: { createdAt: { gte: startOfToday } },
        }),

        // ✅ Clients
        prisma.user.count({
          where: { roleName: 'client', active: true },
        }),
        prisma.user.count({
          where: {
            roleName: 'client',
            active: true,
            createdAt: { gte: startOfToday },
          },
        }),
      ]);

      // Week-over-week delta: positive means more admins added this week vs last week
      const weeklyDelta = newAdminsCurrentWeek - newAdminsPreviousWeek;

      return {
        admins: {
          total: totalAdmins,
          weeklyDelta,
          weeklyChange: weeklyDelta >= 0
            ? `+${newAdminsCurrentWeek} this week`
            : `${newAdminsCurrentWeek} this week`,
        },
        invites: {
          total: totalInvites,
          weeklyChange: `+${invitesThisWeek} this week`,
          today: `${invitesToday} sent today`,
        },
        clients: {
          total: totalClients,
          today: newClientsToday,
          dailyDelta: newClientsToday,
          dailyChange: `+${newClientsToday} today`,
        },
      };
    } catch (error) {
      throw error;
    }
  }


  async fetchTotalClients() {
    try {
      const now = new Date();

      // start of today
      const startOfToday = new Date(now);
      startOfToday.setHours(0, 0, 0, 0);

      // total clients
      const totalClients = await prisma.user.count({
        where: {
          roleName: 'client',
          active: true,
          isBanned: false,
          isDeleted: false,
        },
      });

      // clients created today
      const newClientsToday = await prisma.user.count({
        where: {
          roleName: 'client',
          isDeleted: false,
          createdAt: {
            gte: startOfToday,
          },
        },
      });

      return {
        total: totalClients,
        today: newClientsToday,
        dailyDelta: newClientsToday,
        deltaLabel: `+${newClientsToday} today`,
        totalClients,
        dailyChange: `+${newClientsToday} today`,
        asOf: now.toISOString(),
      };
    } catch (error) {
      throw error;
    }
  }

  async fetchAnalytics() {
    try {
      const now = new Date();

      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);

      const totalUsers = await prisma.user.count();

      const activeUsers = await prisma.user.count({
        where: {
          active: true,
          isBanned: false,
        },
      });

      const newUsersToday = await prisma.user.count({
        where: {
          createdAt: {
            gte: startOfToday,
          },
        },
      });

      const bannedUsers = await prisma.user.count({
        where: {
          isBanned: true,
        },
      });

      // FIRST USER DATE
      const firstUser = await prisma.user.findFirst({
        orderBy: {
          createdAt: 'asc',
        },
        select: {
          createdAt: true,
        },
      });

      let averageDailyUsers = 0;

      if (firstUser) {
        const diffTime = now.getTime() - firstUser.createdAt.getTime();
        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

        averageDailyUsers = totalUsers / diffDays;
      }

      const usersByCountry = await prisma.user.groupBy({
        by: ['country'],
        _count: {
          country: true,
        },
      });

      const usersByState = await prisma.user.groupBy({
        by: ['state'],
        _count: {
          state: true,
        },
      });

      return {
        quickStats: {
          totalUsers,
          activeUsers,
          newUsersToday,
          bannedUsers,
          averageDailyUsers: Number(averageDailyUsers.toFixed(2)),
        },

        locationByCountry: aggregateCountryCounts(
          usersByCountry.map((item) => ({
            country: item.country,
            count: item._count.country,
          })),
        ),

        locationByState: aggregateStateCounts(
          usersByState.map((item) => ({
            state: item.state,
            count: item._count.state,
          })),
        ),

        lastUpdated: now,
      };
    } catch (error) {
      throw error;
    }
  }

  async fetchAverageUsers() {
    const now = new Date();

    const startOfYear = new Date(now.getFullYear(), 0, 1);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );

    const totalUsers = await prisma.user.count();

    const firstUser = await prisma.user.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });

    if (!firstUser) {
      return {
        dailyAverage: 0,
        monthlyAverage: 0,
        yearlyAverage: 0,
      };
    }

    const daysDiff =
      (now.getTime() - firstUser.createdAt.getTime()) / (1000 * 60 * 60 * 24);

    const monthsDiff =
      (now.getFullYear() - firstUser.createdAt.getFullYear()) * 12 +
      (now.getMonth() - firstUser.createdAt.getMonth()) +
      1;

    const yearsDiff = now.getFullYear() - firstUser.createdAt.getFullYear() + 1;

    const dailyAverage = totalUsers / daysDiff;
    const monthlyAverage = totalUsers / monthsDiff;
    const yearlyAverage = totalUsers / yearsDiff;

    return {
      dailyAverageUsers: Number(dailyAverage.toFixed(2)),
      monthlyAverageUsers: Number(monthlyAverage.toFixed(2)),
      yearlyAverageUsers: Number(yearlyAverage.toFixed(2)),
    };
  }

  async fetchUsersByCountry() {
    try {
      const usersByCountry = await prisma.user.groupBy({
        by: ['country'],
        _count: {
          country: true,
        },
      });

      return aggregateCountryCounts(
        usersByCountry.map((item) => ({
          country: item.country,
          count: item._count.country,
        })),
      );
    } catch (error) {
      throw error;
    }
  }

  async fetchUsersByState() {
    try {
      const usersByState = await prisma.user.groupBy({
        by: ['state'],
        _count: {
          state: true,
        },
      });

      return aggregateStateCounts(
        usersByState.map((item) => ({
          state: item.state,
          count: item._count.state,
        })),
      );
    } catch (error) {
      throw error;
    }
  }

  async getRevenueAnalytics() {
    const now = new Date();
    const windows = buildRevenueWindows(now);

    // Totals mirror the Go ledger summary source-table definitions:
    // ads = AdCampaign.totalFee (paid), subs = SubscriptionDebit.amount (successful),
    // shop = Order.totalAmount (paid, non-cancelled), expenses = paid NGN rewards.
    const [adsRows, subscriptionRows, orderRows, rewardRows] =
      await Promise.all([
        prisma.$queryRaw<RevenueSourceRow[]>`
          SELECT
            COALESCE(SUM("totalFee") FILTER (WHERE "createdAt" >= ${windows.daily}), 0)::double precision AS "daily",
            COALESCE(SUM("totalFee") FILTER (WHERE "createdAt" >= ${windows.weekly}), 0)::double precision AS "weekly",
            COALESCE(SUM("totalFee") FILTER (WHERE "createdAt" >= ${windows.monthly}), 0)::double precision AS "monthly",
            COALESCE(SUM("totalFee") FILTER (WHERE "createdAt" >= ${windows.quarterly}), 0)::double precision AS "quarterly",
            COALESCE(SUM("totalFee") FILTER (WHERE "createdAt" >= ${windows.yearly}), 0)::double precision AS "yearly",
            COALESCE(SUM("totalFee"), 0)::double precision AS "all_time"
          FROM "AdCampaign"
          WHERE UPPER(COALESCE("paymentStatus", '')) IN ('PAID', 'SUCCESS', 'COMPLETED')
        `,
        prisma.$queryRaw<RevenueSourceRow[]>`
          SELECT
            COALESCE(SUM(amount) FILTER (WHERE "debitDate" >= ${windows.daily}), 0)::double precision AS "daily",
            COALESCE(SUM(amount) FILTER (WHERE "debitDate" >= ${windows.weekly}), 0)::double precision AS "weekly",
            COALESCE(SUM(amount) FILTER (WHERE "debitDate" >= ${windows.monthly}), 0)::double precision AS "monthly",
            COALESCE(SUM(amount) FILTER (WHERE "debitDate" >= ${windows.quarterly}), 0)::double precision AS "quarterly",
            COALESCE(SUM(amount) FILTER (WHERE "debitDate" >= ${windows.yearly}), 0)::double precision AS "yearly",
            COALESCE(SUM(amount), 0)::double precision AS "all_time"
          FROM "SubscriptionDebit"
          WHERE UPPER(COALESCE(status, '')) IN ('SUCCESS', 'PAID', 'COMPLETED')
        `,
        prisma.$queryRaw<RevenueSourceRow[]>`
          SELECT
            COALESCE(SUM("totalAmount") FILTER (WHERE "createdAt" >= ${windows.daily}), 0)::double precision AS "daily",
            COALESCE(SUM("totalAmount") FILTER (WHERE "createdAt" >= ${windows.weekly}), 0)::double precision AS "weekly",
            COALESCE(SUM("totalAmount") FILTER (WHERE "createdAt" >= ${windows.monthly}), 0)::double precision AS "monthly",
            COALESCE(SUM("totalAmount") FILTER (WHERE "createdAt" >= ${windows.quarterly}), 0)::double precision AS "quarterly",
            COALESCE(SUM("totalAmount") FILTER (WHERE "createdAt" >= ${windows.yearly}), 0)::double precision AS "yearly",
            COALESCE(SUM("totalAmount"), 0)::double precision AS "all_time"
          FROM "Order"
          WHERE UPPER(COALESCE("paymentStatus", '')) = 'PAID'
            AND UPPER(COALESCE(status::text, '')) <> 'CANCELLED'
            AND UPPER(COALESCE(currency, 'NGN')) = 'NGN'
        `,
        prisma.$queryRaw<RewardTypeRow[]>`
          SELECT
            "type" AS "type",
            COALESCE(SUM(amount), 0)::double precision AS "amount"
          FROM "Reward"
          WHERE UPPER(COALESCE(currency, 'NGN')) = 'NGN'
            AND UPPER(COALESCE(status::text, '')) IN ('PAID_OUT', 'SUCCESS', 'COMPLETED')
          GROUP BY "type"
        `,
      ]);

    const ads = normalizeSourceRow(adsRows[0]);
    const subscriptions = normalizeSourceRow(subscriptionRows[0]);
    const shop = normalizeSourceRow(orderRows[0]);

    const periodTotal = (period: RevenuePeriod | 'all_time') =>
      roundMoney(ads[period] + subscriptions[period] + shop[period]);

    const rewardTotals: Record<RewardCategory, number> = {
      referral: 0,
      ads: 0,
      quiz: 0,
      other: 0,
    };

    for (const row of rewardRows) {
      const category = classifyRewardType(String(row?.type ?? ''));
      rewardTotals[category] += toFiniteNumber(row?.amount);
    }

    const grossRevenue = roundMoney(
      ads.all_time + subscriptions.all_time + shop.all_time,
    );
    const totalExpenses = roundMoney(
      rewardTotals.referral +
        rewardTotals.ads +
        rewardTotals.quiz +
        rewardTotals.other,
    );
    const netRevenue = roundMoney(grossRevenue - totalExpenses);
    const profitMargin =
      grossRevenue > 0
        ? roundMoney((netRevenue / grossRevenue) * 100)
        : 0;

    const toBreakdown = (period: RevenuePeriod | 'all_time') => ({
      ads: roundMoney(ads[period]),
      subscriptions: roundMoney(subscriptions[period]),
      shop: roundMoney(shop[period]),
      total: periodTotal(period),
    });

    return {
      daily: periodTotal('daily'),
      weekly: periodTotal('weekly'),
      monthly: periodTotal('monthly'),
      quarterly: periodTotal('quarterly'),
      yearly: periodTotal('yearly'),
      gross_revenue: grossRevenue,
      total_expenses: totalExpenses,
      net_revenue: netRevenue,
      profit_margin: profitMargin,
      referral_bonuses: roundMoney(rewardTotals.referral),
      ads_rewards: roundMoney(rewardTotals.ads),
      quiz_rewards: roundMoney(rewardTotals.quiz),
      other_rewards: roundMoney(rewardTotals.other),
      breakdown: {
        all_time: toBreakdown('all_time'),
        yearly: toBreakdown('yearly'),
      },
      currency: 'NGN',
      generated_at: now.toISOString(),
    };
  }

    // Reset revenue
  async resetRevenue() {
    // If you have a revenue table, reset all values in DB
    // Example using Prisma (pseudo code):
    // await prisma.revenue.updateMany({ data: { amount: 0 } });

    // For now, just return 0 values
    return {
      daily: 0,
      weekly: 0,
      monthly: 0,
      quarterly: 0,
      yearly: 0,
      gross_revenue: 0,
      total_expenses: 0,
      net_revenue: 0,
      profit_margin: 0.00,
      referral_bonuses: 0,
      ads_rewards: 0,
      quiz_rewards: 0
    };
  }

  async getReferralsAnalytics(userId: number) {
    try {
      // Total referrals made by the user (where user is referrer)
      const totalReferrals = await prisma.referral.count({
        where: {
          referrerId: userId,
        },
      });

      // Total earned from referrals (sum of all referral rewards for the user that are available or paid out)
      const referralRewards = await prisma.reward.findFirst({
        where: {
          userId: userId,
          status: {
            in: ['AVAILABLE', 'PAID_OUT'],
          },
        },

      });

      const totalEarned = referralRewards.amount || 0;

      // Pending referrals (referrals made by user that haven't reached FIRST_TEST_COMPLETED status)
      const pendingReferrals = await prisma.referral.count({
        where: {
          referrerId: userId,
          status: {
            not: 'FIRST_TEST_COMPLETED',
          },
        },
      });

      // Average per referral
      const averagePerReferral = totalReferrals > 0 ? Number((totalEarned / totalReferrals).toFixed(2)) : 0;

      return {
        totalReferrals,
        totalEarned,
        pendingReferrals,
        averagePerReferral,
      };
    } catch (error) {
      throw error;
    }
  }
  

  async getfullwalletSummaryPerClient(userId: number) {
    try {
      // Fetch all wallet transactions for the user
      const transactions = await prisma.walletTransaction.findMany({
        where: { userId },
        select: {
          id: true,
          amount: true,
          type: true,
          currency: true,
          account_type: true,
          payment_method: true,
          description: true,
          status: true,
          reference: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      // Calculate balances
      const savings_balance = transactions
        .filter(tx => tx.type === 'credit' && (tx.account_type === 'Savings' || tx.account_type == null))
        .reduce((sum, tx) => sum + tx.amount, 0);

      const checking_balance = transactions
        .filter(tx => tx.type === 'credit' && tx.account_type === 'Checking')
        .reduce((sum, tx) => sum + tx.amount, 0);

      const wallet_balance = savings_balance + checking_balance;

      // Total deposits: sum of deposit credits into checking wallet (excluding quiz/reward earnings)
      const total_deposits = transactions
        .filter(tx => {
          const typeLower = (tx.type || '').toLowerCase();
          const descLower = (tx.description || '').toLowerCase();
          const accLower = (tx.account_type || '').toLowerCase();
          const isDeposit = typeLower === 'credit' || typeLower === 'deposit';
          const isNotReward = !descLower.includes('quiz') && !descLower.includes('reward') && !descLower.includes('bonus') && !descLower.includes('referral');
          const isChecking = accLower === 'checking' || accLower === '' || accLower == null;
          return isDeposit && isNotReward && isChecking;
        })
        .reduce((sum, tx) => sum + Math.abs(tx.amount), 0);

      // Total earnings: sum of savings account credits that are rewards/bonuses/quiz earnings)
      const total_earnings = transactions
        .filter(tx => {
          const typeUpper = (tx.type || '').toUpperCase();
          const accLower = (tx.account_type || '').toLowerCase();
          const isSavings = accLower === 'savings' || accLower === '' || accLower == null;
          const isReward = tx.description?.toLowerCase().includes('reward') ||
                           tx.description?.toLowerCase().includes('earned') ||
                           tx.description?.toLowerCase().includes('quiz') ||
                           tx.description?.toLowerCase().includes('bonus');
          return typeUpper === 'CREDIT' && isSavings && isReward;
        })
        .reduce((sum, tx) => sum + Math.abs(tx.amount), 0);

      // Total withdrawals: sum of debits from checking wallet
      const total_withdrawals = transactions
        .filter(tx => {
          const typeLower = (tx.type || '').toLowerCase();
          const descLower = (tx.description || '').toLowerCase();
          const isWithdrawal = typeLower === 'debit' || typeLower === 'withdrawal' || descLower.includes('withdraw');
          return isWithdrawal;
        })
        .reduce((sum, tx) => sum + Math.abs(tx.amount), 0);

      // Currencies used: for now, assume NGN, but could be extended
      const currencies_used = ['NGN'];

      // Last activity date: latest transaction date
      const last_activity_date = transactions.length > 0 
        ? transactions.reduce((latest, tx) => tx.createdAt > latest ? tx.createdAt : latest, transactions[0].createdAt)
        : null;

      return {
        savings_balance,
        checking_balance,
        wallet_balance,
        account_type: 'Savings', // Assuming this summary is for Savings account as per platform-earned
        total_deposits,
        total_earnings,
        total_withdrawals,
        currencies_used,
        last_activity_date,
        transactions: transactions.map(t => ({
          id: String(t.id),
          date: t.createdAt.toISOString(),
          description: t.description || (t.type?.toLowerCase() === 'debit' ? 'Debit' : 'Credit'),
          currency: t.currency || 'NGN',
          amount: t.amount,
          type: t.type,
          status: t.status,
          reference: t.reference,
          payment_method: t.payment_method,
          account_type: t.account_type,
        })),
      };
    } catch (error) {
      throw error;
    }
  }
}