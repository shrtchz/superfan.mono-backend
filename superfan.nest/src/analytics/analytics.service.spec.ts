import {
  AnalyticsService,
  buildRevenueWindows,
  classifyRewardType,
} from './analytics.service';
import { prisma } from '../prisma/prisma';

jest.mock('../prisma/prisma', () => ({
  prisma: {
    user: {
      count: jest.fn(),
      findFirst: jest.fn(),
      groupBy: jest.fn(),
    },
    $queryRaw: jest.fn(),
  },
}));

describe('AnalyticsService', () => {
  let service: AnalyticsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AnalyticsService({} as any);
  });

  it('merges NG, Nigeria, and case variants in fetchUsersByCountry', async () => {
    (prisma.user.groupBy as jest.Mock).mockResolvedValue([
      { country: 'NG', _count: { country: 35 } },
      { country: 'Nigeria', _count: { country: 65 } },
      { country: 'nigeria', _count: { country: 5 } },
      { country: 'GH', _count: { country: 10 } },
      { country: null, _count: { country: 0 } },
    ]);

    const result = await service.fetchUsersByCountry();

    expect(result).toEqual([
      { country: 'Nigeria', count: 105 },
      { country: 'Ghana', count: 10 },
    ]);
  });

  it('normalizes and merges case variants in fetchUsersByState', async () => {
    (prisma.user.groupBy as jest.Mock).mockResolvedValue([
      { state: 'lagos', _count: { state: 12 } },
      { state: 'Lagos', _count: { state: 18 } },
      { state: 'Abuja', _count: { state: 7 } },
      { state: null, _count: { state: 0 } },
    ]);

    const result = await service.fetchUsersByState();

    expect(result).toEqual([
      { state: 'Lagos', count: 30 },
      { state: 'Abuja', count: 7 },
    ]);
  });

  it('aggregates locationByCountry and queries state (not address) in fetchAnalytics', async () => {
    (prisma.user.count as jest.Mock).mockResolvedValue(100);
    (prisma.user.findFirst as jest.Mock).mockResolvedValue({
      createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    });
    (prisma.user.groupBy as jest.Mock)
      .mockResolvedValueOnce([
        { country: 'NG', _count: { country: 50 } },
        { country: 'Nigeria', _count: { country: 30 } },
        { country: 'US', _count: { country: 5 } },
        { country: 'United States', _count: { country: 5 } },
      ])
      .mockResolvedValueOnce([
        { state: 'Lagos', _count: { state: 40 } },
        { state: 'lagos', _count: { state: 10 } },
      ]);

    const result = await service.fetchAnalytics();

    expect(prisma.user.groupBy).toHaveBeenNthCalledWith(2, {
      by: ['state'],
      _count: { state: true },
    });
    expect(result.locationByCountry).toEqual([
      { country: 'Nigeria', count: 80 },
      { country: 'United States', count: 10 },
    ]);
    expect(result.locationByState).toEqual([{ state: 'Lagos', count: 50 }]);
  });

  describe('revenue analytics', () => {
    const mockedQueryRaw = prisma.$queryRaw as jest.Mock;
    const DAY_MS = 24 * 60 * 60 * 1000;

    it('anchors rolling windows to UTC start of day inclusive of today', () => {
      const windows = buildRevenueWindows(new Date('2026-12-14T15:30:00.000Z'));

      expect(windows.daily.toISOString()).toBe('2026-12-14T00:00:00.000Z');
      expect(windows.weekly.getTime()).toBe(
        windows.daily.getTime() - 6 * DAY_MS,
      );
      expect(windows.monthly.getTime()).toBe(
        windows.daily.getTime() - 29 * DAY_MS,
      );
      expect(windows.quarterly.getTime()).toBe(
        windows.daily.getTime() - 89 * DAY_MS,
      );
      expect(windows.yearly.getTime()).toBe(
        windows.daily.getTime() - 364 * DAY_MS,
      );
    });

    it.each([
      ['REFERRAL_SIGNUP', 'referral'],
      ['referral-bonus', 'referral'],
      ['ad_reward', 'ads'],
      ['ADS_BONUS', 'ads'],
      ['quiz_reward', 'quiz'],
      ['live_quiz_winner', 'quiz'],
      ['live_quiz_consolation', 'quiz'],
      ['jackpot_reward', 'quiz'],
      ['mystery_bonus', 'other'],
      ['', 'other'],
    ])('classifies reward type %s as %s', (type, expected) => {
      expect(classifyRewardType(type)).toBe(expected);
    });

    it('aggregates paid revenue sources and classifies paid rewards', async () => {
      mockedQueryRaw
        .mockResolvedValueOnce([
          {
            daily: 1000,
            weekly: 5000,
            monthly: 10000,
            quarterly: 20000,
            yearly: 50000,
            all_time: 100000,
          },
        ])
        .mockResolvedValueOnce([
          {
            daily: 500,
            weekly: 2500,
            monthly: 5000,
            quarterly: 10000,
            yearly: 25000,
            all_time: 50000,
          },
        ])
        .mockResolvedValueOnce([
          {
            daily: 250,
            weekly: 1250,
            monthly: 2500,
            quarterly: 5000,
            yearly: 10000,
            all_time: 25000,
          },
        ])
        .mockResolvedValueOnce([
          { type: 'REFERRAL_SIGNUP', amount: 1000 },
          { type: 'quiz_reward', amount: 2500 },
          { type: 'live_quiz_winner', amount: 1000 },
          { type: 'ad_reward', amount: 1500 },
          { type: 'mystery_bonus', amount: 500 },
        ]);

      const result = await service.getRevenueAnalytics();

      expect(result.daily).toBe(1750);
      expect(result.weekly).toBe(8750);
      expect(result.monthly).toBe(17500);
      expect(result.quarterly).toBe(35000);
      expect(result.yearly).toBe(85000);
      expect(result.gross_revenue).toBe(175000);
      expect(result.total_expenses).toBe(6500);
      expect(result.net_revenue).toBe(168500);
      expect(result.profit_margin).toBe(96.29);
      expect(result.referral_bonuses).toBe(1000);
      expect(result.ads_rewards).toBe(1500);
      expect(result.quiz_rewards).toBe(3500);
      expect(result.other_rewards).toBe(500);
      expect(result.breakdown).toEqual({
        all_time: {
          ads: 100000,
          subscriptions: 50000,
          shop: 25000,
          total: 175000,
        },
        yearly: {
          ads: 50000,
          subscriptions: 25000,
          shop: 10000,
          total: 85000,
        },
      });
      expect(result.currency).toBe('NGN');
      expect(Number.isNaN(Date.parse(result.generated_at))).toBe(false);
      expect(mockedQueryRaw).toHaveBeenCalledTimes(4);
    });

    it('returns zeroed analytics when source tables have no matching rows', async () => {
      mockedQueryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{}])
        .mockResolvedValueOnce([null])
        .mockResolvedValueOnce([]);

      const result = await service.getRevenueAnalytics();

      expect(result.daily).toBe(0);
      expect(result.weekly).toBe(0);
      expect(result.monthly).toBe(0);
      expect(result.quarterly).toBe(0);
      expect(result.yearly).toBe(0);
      expect(result.gross_revenue).toBe(0);
      expect(result.total_expenses).toBe(0);
      expect(result.net_revenue).toBe(0);
      expect(result.profit_margin).toBe(0);
      expect(result.breakdown.all_time.total).toBe(0);
      expect(Number.isFinite(result.profit_margin)).toBe(true);
    });

    it('propagates database failures instead of reporting fabricated zeros', async () => {
      mockedQueryRaw.mockRejectedValueOnce(new Error('db unavailable'));

      await expect(service.getRevenueAnalytics()).rejects.toThrow(
        'db unavailable',
      );
    });
  });
});
