import {
  BadRequestException,
  ForbiddenException,
  Inject,
  forwardRef,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../config/database/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { NotificationGateway } from '../notification/notification.gateway';
import { QuizService } from '../quiz/quiz.service';

import {
  AcceptVersusDto,
  ConfigureJackpotDto,
  CreateVersusDto,
  FundVersusDto,
  SubmitVersusResultDto,
  ToggleReadyDto,
} from './dto/create-versus.dto';

export type VersusMatchOutcome = 'HOST_WON' | 'OPPONENT_WON' | 'DRAW';

export interface ParticipantMetrics {
  score: number;
  timeSeconds: number;
  accuracy: number;
  streak: number;
}

/**
 * Deterministic winner determination hierarchy:
 * 1) Highest score wins
 * 2) Tied score: fastest completion time wins
 * 3) Tied score and time: highest accuracy wins
 * 4) If score, time, and accuracy are equal, draw. Streak is displayed but is NOT a tie-breaker.
 */
export function determineVersusWinner(
  host: ParticipantMetrics,
  opponent: ParticipantMetrics,
): { outcome: VersusMatchOutcome; reason: string } {
  // 1) Highest score
  if (host.score > opponent.score) {
    return { outcome: 'HOST_WON', reason: 'Highest score' };
  }
  if (opponent.score > host.score) {
    return { outcome: 'OPPONENT_WON', reason: 'Highest score' };
  }

  // 2) Tied score -> fastest completion time wins
  const hostTime = Math.round(host.timeSeconds * 100) / 100;
  const oppTime = Math.round(opponent.timeSeconds * 100) / 100;
  if (hostTime < oppTime) {
    return { outcome: 'HOST_WON', reason: 'Fastest completion time' };
  }
  if (oppTime < hostTime) {
    return { outcome: 'OPPONENT_WON', reason: 'Fastest completion time' };
  }

  // 3) Tied score and time -> highest accuracy wins
  const hostAcc = Math.round(host.accuracy * 100) / 100;
  const oppAcc = Math.round(opponent.accuracy * 100) / 100;
  if (hostAcc > oppAcc) {
    return { outcome: 'HOST_WON', reason: 'Highest accuracy' };
  }
  if (oppAcc > hostAcc) {
    return { outcome: 'OPPONENT_WON', reason: 'Highest accuracy' };
  }

  // 4) All three equal -> DRAW (Streak is NOT a tie-breaker)
  return { outcome: 'DRAW', reason: 'Equal score, time, and accuracy' };
}

export type JackpotScheduleStatus = 'unconfigured' | 'inactive' | 'scheduled' | 'active' | 'expired';

export interface JackpotScheduleEvaluation {
  isActive: boolean;
  status: JackpotScheduleStatus;
}

/**
 * Pure, deterministic schedule-window evaluation for Versus Jackpot config.
 * Enforces explicit `isActive` flag, `alertSendDate` start gate, and optional
 * `alertExpiryDate` end gate.
 */
export function resolveJackpotScheduleState(
  config: {
    isActive?: boolean;
    alertSendDate?: string | null;
    alertExpiryDate?: string | null;
  } | null | undefined,
  now: Date = new Date(),
): JackpotScheduleEvaluation {
  if (!config) {
    return { isActive: false, status: 'unconfigured' };
  }
  if (config.isActive === false) {
    return { isActive: false, status: 'inactive' };
  }

  const nowMs = now.getTime();

  if (config.alertSendDate) {
    const sendMs = Date.parse(String(config.alertSendDate));
    if (Number.isFinite(sendMs) && nowMs < sendMs) {
      return { isActive: false, status: 'scheduled' };
    }
  }

  if (config.alertExpiryDate) {
    const expiryMs = Date.parse(String(config.alertExpiryDate));
    if (Number.isFinite(expiryMs) && nowMs > expiryMs) {
      return { isActive: false, status: 'expired' };
    }
  }

  return { isActive: true, status: 'active' };
}

@Injectable()
export class VersusService {
  private readonly logger = new Logger(VersusService.name);

  /** Jackpot matches are reserved for clients with a full 7-day streak. */
  static readonly JACKPOT_MIN_STREAK = 7;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
    private readonly notificationGateway: NotificationGateway,
    @Inject(forwardRef(() => QuizService)) private readonly quizService: QuizService,
  ) {}

  /**
   * Configure Versus Jackpot event settings (Admin)
   */
  async configureJackpot(dto: ConfigureJackpotDto) {
    const participantsTarget = Math.floor(Number(dto.participantsTarget));
    if (!Number.isFinite(participantsTarget) || participantsTarget < 2) {
      throw new BadRequestException('Participants target must be at least 2 (minimum 1 match)');
    }
    const amountToDisburse = Math.max(0, Number(dto.amountToDisburse));
    // 2 eligible participants play 1 Jackpot 1v1 match -> 1 winner per match
    const maxWinners = Math.max(1, Math.floor(participantsTarget / 2));
    const maxUnitPay = Math.floor((amountToDisburse / maxWinners) * 100) / 100;
    const requestedUnitPay =
      dto.unitPayPerMatch && !isNaN(dto.unitPayPerMatch) && dto.unitPayPerMatch > 0
        ? Math.floor(Number(dto.unitPayPerMatch) * 100) / 100
        : maxUnitPay;
    const unitPayPerMatch = Math.min(requestedUnitPay, maxUnitPay);
    const actualPayout =
      dto.actualPayout !== undefined
        ? Number(dto.actualPayout)
        : Math.round(unitPayPerMatch * maxWinners * 100) / 100;
    const remainder =
      dto.remainder !== undefined
        ? Number(dto.remainder)
        : Math.round((amountToDisburse - actualPayout) * 100) / 100;

    if (dto.alertSendDate && dto.alertExpiryDate) {
      const sendMs = Date.parse(String(dto.alertSendDate));
      const expiryMs = Date.parse(String(dto.alertExpiryDate));
      if (Number.isFinite(sendMs) && Number.isFinite(expiryMs) && expiryMs < sendMs) {
        throw new BadRequestException('Alert expiry date cannot be earlier than alert send date');
      }
    }

    const now = new Date();
    const config = {
      campaignId: randomUUID(),
      participantsTarget,
      amountToDisburse,
      unitPayPerMatch,
      alertSendDate: dto.alertSendDate,
      ...(dto.alertExpiryDate ? { alertExpiryDate: dto.alertExpiryDate } : {}),
      maxWinners,
      actualPayout,
      remainder,
      userStakeRequired: 0,
      isActive: dto.isActive !== undefined ? dto.isActive : true,
      alertDispatchedAt: null as string | null,
      updatedAt: now.toISOString(),
    };

    await this.prisma.platformSetting.upsert({
      where: { key: 'versus_jackpot_config' },
      update: { value: JSON.stringify(config) },
      create: { key: 'versus_jackpot_config', value: JSON.stringify(config) },
    });

    // Preserve append-only audit history of configured Jackpot campaigns
    try {
      const historySetting = await this.prisma.platformSetting.findUnique({
        where: { key: 'versus_jackpot_campaigns_history' },
      });
      const existingHistory = historySetting?.value ? JSON.parse(historySetting.value) : [];
      const historyList = Array.isArray(existingHistory) ? existingHistory : [];
      historyList.unshift(config);
      await this.prisma.platformSetting.upsert({
        where: { key: 'versus_jackpot_campaigns_history' },
        update: { value: JSON.stringify(historyList.slice(0, 100)) },
        create: { key: 'versus_jackpot_campaigns_history', value: JSON.stringify(historyList.slice(0, 100)) },
      });
    } catch (err: any) {
      this.logger.warn(`Failed to append jackpot campaign history: ${err?.message || err}`);
    }

    const runtime = resolveJackpotScheduleState(config, now);

    // If the configured jackpot is already live (alertSendDate <= now), dispatch alerts right away.
    if (runtime.isActive) {
      await this.dispatchDueJackpotAlerts(now).catch((err: any) => {
        this.logger.warn(`Immediate jackpot alert dispatch failed: ${err?.message || err}`);
      });
    } else {
      // Broadcast state change so connected clients drop stale active badges immediately.
      try {
        this.notificationGateway.broadcastVersusEvent?.('versus:jackpot_updated', {
          isActive: runtime.isActive,
          status: runtime.status,
          campaignId: config.campaignId,
          updatedAt: config.updatedAt,
        });
      } catch (err: any) {
        this.logger.warn(`Failed to broadcast versus:jackpot_updated: ${err?.message || err}`);
      }
    }

    return {
      success: true,
      data: {
        ...config,
        isActive: runtime.isActive,
        status: runtime.status,
      },
      message: 'Versus Jackpot configured successfully',
    };
  }

  /**
   * Idempotently dispatches in-app `versus_jackpot_alert` notifications and broadcasts
   * `versus:jackpot_updated` once a configured jackpot enters its active window.
   */
  async dispatchDueJackpotAlerts(now: Date = new Date()): Promise<{ dispatched: boolean; recipients: number }> {
    const setting = await this.prisma.platformSetting.findUnique({
      where: { key: 'versus_jackpot_config' },
    });
    if (!setting?.value) {
      return { dispatched: false, recipients: 0 };
    }

    let config: Record<string, any>;
    try {
      config = JSON.parse(setting.value);
    } catch {
      return { dispatched: false, recipients: 0 };
    }

    const runtime = resolveJackpotScheduleState(config, now);
    if (!runtime.isActive || config.alertDispatchedAt) {
      return { dispatched: false, recipients: 0 };
    }

    const campaignId = String(config.campaignId || config.updatedAt || config.alertSendDate || 'default');
    const updatedAt = String(config.updatedAt || now.toISOString());
    const updatedConfig: Record<string, any> = {
      ...config,
      campaignId,
      updatedAt,
      alertDispatchedAt: now.toISOString(),
    };

    // Persist alertDispatchedAt before dispatching so concurrent cron ticks never double-send.
    await this.prisma.platformSetting.upsert({
      where: { key: 'versus_jackpot_config' },
      update: { value: JSON.stringify(updatedConfig) },
      create: { key: 'versus_jackpot_config', value: JSON.stringify(updatedConfig) },
    });

    const alertCap = Number(config.participantsTarget);
    const eligibleUsers = await this.prisma.user.findMany({
      where: {
        roleName: 'client',
        active: true,
        isBanned: false,
        dailyStreak: { gte: VersusService.JACKPOT_MIN_STREAK },
      },
      select: { id: true },
      orderBy: [{ dailyStreak: 'desc' }, { id: 'asc' }],
      ...(Number.isFinite(alertCap) && alertCap > 0 ? { take: Math.floor(alertCap) } : {}),
    });

    const formattedUnitPay = Number(config.unitPayPerMatch || 0).toLocaleString();
    const title = 'Versus Jackpot Live!';
    const message = `You qualified for the app-funded Versus Jackpot! Play a Live 1v1 match to win ₦${formattedUnitPay} with zero stake.`;

    const BATCH_SIZE = 50;
    for (let i = 0; i < eligibleUsers.length; i += BATCH_SIZE) {
      const batch = eligibleUsers.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(
        batch.map((u) =>
          this.notificationService.createVersusNotification(
            u.id,
            title,
            message,
            'versus_jackpot_alert',
            `versus_jackpot_alert_${campaignId}_${u.id}`,
          ),
        ),
      );
    }

    try {
      this.notificationGateway.broadcastVersusEvent?.('versus:jackpot_updated', {
        isActive: true,
        status: 'active',
        campaignId,
        updatedAt: updatedConfig.updatedAt,
      });
    } catch (err: any) {
      this.logger.warn(`Failed to broadcast versus:jackpot_updated: ${err?.message || err}`);
    }

    return { dispatched: true, recipients: eligibleUsers.length };
  }

  /**
   * Count platform users eligible for Jackpot (100% 7-day streak).
   */
  async getJackpotEligibleCount() {
    const eligibleCount = await this.prisma.user.count({
      where: {
        roleName: 'client',
        active: true,
        isBanned: false,
        dailyStreak: { gte: VersusService.JACKPOT_MIN_STREAK },
      },
    });

    return {
      success: true,
      eligibleCount,
      criteria: `dailyStreak >= ${VersusService.JACKPOT_MIN_STREAK}`,
    };
  }

  /**
   * Same criteria as getJackpotEligibleCount, enforced for both host and opponent
   * creating a jackpot versus so the client-side badge is not the only gate.
   */
  assertJackpotEligibility(
    user: {
      username?: string | null;
      roleName?: string | null;
      active?: boolean | null;
      isBanned?: boolean | null;
      dailyStreak?: number | null;
    },
    role: 'host' | 'opponent' = 'host',
  ) {
    const accountRole = String(user?.roleName || '').toLowerCase();
    const streak = Number(user?.dailyStreak || 0);

    if (
      accountRole !== 'client' ||
      user?.active === false ||
      Boolean(user?.isBanned) ||
      streak < VersusService.JACKPOT_MIN_STREAK
    ) {
      if (role === 'opponent') {
        const handle = user?.username ? `@${user.username}` : 'This opponent';
        throw new ForbiddenException(
          `${handle} is not eligible for the Versus Jackpot (requires an active client account with a ${VersusService.JACKPOT_MIN_STREAK}-day streak).`,
        );
      }
      throw new ForbiddenException(
        `The Versus Jackpot is only available to active client accounts with a ${VersusService.JACKPOT_MIN_STREAK}-day streak.`,
      );
    }
  }

  /**
   * Authoritative check for whether a VersusRequest is an Admin-configured, App-funded Jackpot.
   * Supports both the explicit `isAppFunded` / `JACKPOT_1V1` columns and legacy zero-stake rows.
   */
  public isAppFundedMatch(record: {
    isAppFunded?: boolean | null;
    mode?: string | null;
    hostShare?: number | null;
    opponentShare?: number | null;
  }): boolean {
    if (record?.isAppFunded === true) return true;
    const mode = String(record?.mode || '').trim().toUpperCase();
    if (mode.includes('JACKPOT')) return true;
    return Number(record?.hostShare) === 0 && Number(record?.opponentShare) === 0;
  }

  /**
   * True when the match uses real-time 60-second invite mechanics (Live 1v1 or Jackpot 1v1).
   */
  public isLiveMechanicsMode(mode?: string | null): boolean {
    const upper = String(mode || '').trim().toUpperCase();
    return upper === 'LIVE_1V1' || upper === 'JACKPOT_1V1' || upper.includes('LIVE') || upper.includes('JACKPOT');
  }

  /**
   * Human-readable mode label for notifications, ledger, and transaction descriptions.
   */
  public formatModeLabel(record: {
    mode?: string | null;
    isAppFunded?: boolean | null;
    hostShare?: number | null;
    opponentShare?: number | null;
  }): 'Jackpot 1v1' | 'Schedule H2H' | 'Live 1v1' {
    if (this.isAppFundedMatch(record)) return 'Jackpot 1v1';
    const upper = String(record?.mode || '').trim().toUpperCase();
    if (upper.includes('SCHEDULE') || upper.includes('H2H')) return 'Schedule H2H';
    return 'Live 1v1';
  }

  /**
   * Get active Versus Jackpot configuration, strictly enforcing schedule window.
   * When `userId` is provided, also returns authoritative `userEligible` and
   * `hasPlayedCurrentCampaign` flags so clients never rely on stale notifications.
   */
  async getActiveJackpot(now: Date = new Date(), userId?: number) {
    try {
      const setting = await this.prisma.platformSetting.findUnique({
        where: { key: 'versus_jackpot_config' },
      });

      if (setting && setting.value) {
        const parsed = JSON.parse(setting.value);
        const runtime = resolveJackpotScheduleState(parsed, now);

        let userEligible: boolean | undefined;
        let hasPlayedCurrentCampaign: boolean | undefined;

        if (userId && Number.isFinite(userId) && userId > 0) {
          const user = await this.prisma.user.findUnique({
            where: { id: userId },
            select: { roleName: true, active: true, isBanned: true, dailyStreak: true },
          });
          const role = String(user?.roleName || '').toLowerCase();
          const meetsCriteria =
            Boolean(user) &&
            role === 'client' &&
            user?.active !== false &&
            !user?.isBanned &&
            Number(user?.dailyStreak || 0) >= VersusService.JACKPOT_MIN_STREAK;

          hasPlayedCurrentCampaign = false;
          if (runtime.isActive && typeof (this.prisma.versusRequest as any).findFirst === 'function') {
            const campaignId = parsed?.campaignId ? String(parsed.campaignId) : null;
            const campaignStart = parsed?.updatedAt ? new Date(parsed.updatedAt) : null;
            const existing = await this.prisma.versusRequest.findFirst({
              where: {
                AND: [
                  campaignId
                    ? {
                        OR: [
                          { jackpotCampaignId: campaignId },
                          {
                            jackpotCampaignId: null,
                            isAppFunded: true,
                            ...(campaignStart ? { createdAt: { gte: campaignStart } } : {}),
                          },
                        ],
                      }
                    : {
                        hostShare: 0,
                        opponentShare: 0,
                        ...(campaignStart ? { createdAt: { gte: campaignStart } } : {}),
                      },
                  { status: { in: ['PENDING', 'ACCEPTED', 'STARTED', 'COMPLETED'] } },
                  { OR: [{ hostId: userId }, { opponentId: userId }] },
                ],
              },
              select: { id: true },
            });
            hasPlayedCurrentCampaign = Boolean(existing);
          }

          userEligible = runtime.isActive && meetsCriteria && !hasPlayedCurrentCampaign;
        }

        return {
          ...parsed,
          isActive: runtime.isActive,
          status: runtime.status,
          ...(userEligible !== undefined ? { userEligible } : {}),
          ...(hasPlayedCurrentCampaign !== undefined ? { hasPlayedCurrentCampaign } : {}),
        };
      }
    } catch (err: any) {
      this.logger.warn(`Failed to fetch versus_jackpot_config from DB: ${err.message}`);
    }

    return {
      isActive: false,
      status: 'unconfigured' as JackpotScheduleStatus,
      participantsTarget: 0,
      amountToDisburse: 0,
      unitPayPerMatch: 0,
      alertSendDate: null,
      maxWinners: 0,
      actualPayout: 0,
      remainder: 0,
      userStakeRequired: 0,
    };
  }

  /**
   * Helper to normalize account type string to standard 'savings' or 'checking'
   */
  public normalizeAccountType(acc: string): 'savings' | 'checking' {
    const lower = (acc || '').toLowerCase().trim();
    if (lower === 'savings') return 'savings';
    if (lower === 'checking') return 'checking';
    throw new BadRequestException(
      `Invalid funding account: '${acc}'. Must be Savings ('savings') or Checking ('checking').`,
    );
  }

  /**
   * Helper to normalize mode to 'LIVE_1V1', 'SCHEDULE_H2H', or 'JACKPOT_1V1'
   */
  public normalizeMode(mode: string): 'LIVE_1V1' | 'SCHEDULE_H2H' | 'JACKPOT_1V1' {
    const lower = (mode || '').toLowerCase();
    if (lower.includes('jackpot')) return 'JACKPOT_1V1';
    if (lower.includes('live') || lower.includes('1v1')) return 'LIVE_1V1';
    if (lower.includes('schedule') || lower.includes('h2h')) return 'SCHEDULE_H2H';
    throw new BadRequestException(
      `Invalid versus mode: '${mode}'. Must be Live 1v1, Schedule H2H, or Jackpot 1v1.`,
    );
  }

  /**
   * Helper to emit versus event to authorized participants
   */
  public emitVersusEvent(hostId: number, opponentId: number, event: string, payload: any) {
    try {
      this.notificationGateway.sendVersusEvent([hostId, opponentId], event, payload);
    } catch (err: any) {
      this.logger.warn(`Failed to emit socket event ${event}: ${err.message}`);
    }
  }

  /**
   * Helper to emit wallet_updated event to users to synchronize balances in real-time
   */
  public emitWalletUpdated(...userIds: (number | undefined)[]) {
    try {
      const validIds = userIds.filter((id): id is number => typeof id === 'number' && !isNaN(id));
      if (validIds.length > 0) {
        this.notificationGateway.sendVersusEvent(validIds, 'wallet_updated', { updated: true });
      }
    } catch (err: any) {
      this.logger.warn(`Failed to emit wallet_updated socket event: ${err.message}`);
    }
  }

  /**
   * Create a new versus request with atomic host escrow debit.
   */
  async createRequest(hostUserId: number, dto: CreateVersusDto) {
    if (!hostUserId || isNaN(hostUserId)) {
      throw new ForbiddenException('User not authenticated');
    }

    const cleanOpponent = (dto.opponent || '').replace(/^@/, '').trim();
    if (!cleanOpponent) {
      throw new BadRequestException('Opponent username is required');
    }

    const host = await this.prisma.user.findUnique({
      where: { id: hostUserId },
      include: { wallet: true },
    });

    if (!host) {
      throw new NotFoundException('Host user not found');
    }

    if (host.username.toLowerCase() === cleanOpponent.toLowerCase()) {
      throw new BadRequestException('You cannot challenge yourself to a Versus');
    }

    const opponent = await this.prisma.user.findFirst({
      where: {
        username: {
          equals: cleanOpponent,
          mode: 'insensitive',
        },
      },
    });

    if (!opponent) {
      throw new NotFoundException(`User @${cleanOpponent} not found`);
    }

    if (opponent.isBanned) {
      throw new BadRequestException(`User @${cleanOpponent} is currently unable to accept challenges`);
    }

    const isJackpot = Boolean(
      dto.isJackpot ||
        String(dto.mode || '').toUpperCase().includes('JACKPOT') ||
        (dto.hostShare === 0 && dto.opponentShare === 0),
    );
    let jackpot = Number(dto.jackpot);
    let hostShare = Number(dto.hostShare);
    let opponentShare = Number(dto.opponentShare);
    let jackpotCampaignId: string | null = null;
    let jackpotMaxBudget = 0;
    let jackpotCampaignStart: Date | null = null;

    if (isJackpot) {
      this.assertJackpotEligibility(host, 'host');
      this.assertJackpotEligibility(opponent, 'opponent');

      const activeJackpot = await this.getActiveJackpot();
      if (activeJackpot?.isActive === false) {
        throw new ForbiddenException('The Versus Jackpot is currently inactive');
      }

      const configuredUnitPay = Number(activeJackpot?.unitPayPerMatch);
      if (!Number.isFinite(configuredUnitPay) || configuredUnitPay <= 0) {
        throw new BadRequestException('Versus Jackpot payout is not configured');
      }
      // Never trust client-supplied jackpot amount on app-funded jackpot matches
      jackpot = Math.round(configuredUnitPay * 100) / 100;
      hostShare = 0;
      opponentShare = 0;
      jackpotCampaignId = activeJackpot?.campaignId ? String(activeJackpot.campaignId) : null;
      jackpotMaxBudget = Number(activeJackpot?.amountToDisburse || 0);
      jackpotCampaignStart = activeJackpot?.updatedAt
        ? new Date(activeJackpot.updatedAt)
        : new Date(Date.now() - 24 * 60 * 60 * 1000);
    } else {
      if (isNaN(jackpot) || jackpot <= 0) {
        throw new BadRequestException('Jackpot must be a positive number');
      }
      if (isNaN(hostShare) || hostShare <= 0) {
        throw new BadRequestException('Your contribution must be a positive number');
      }
      if (isNaN(opponentShare) || opponentShare <= 0) {
        throw new BadRequestException("Opponent's contribution must be a positive number");
      }

      hostShare = Math.round(hostShare * 100) / 100;
      opponentShare = Math.round(opponentShare * 100) / 100;
      jackpot = Math.round(jackpot * 100) / 100;
      const sum = Math.round((hostShare + opponentShare) * 100) / 100;
      if (sum !== jackpot) {
        throw new BadRequestException(
          `Host contribution (₦${hostShare}) and opponent contribution (₦${opponentShare}) must sum exactly to jackpot (₦${jackpot})`,
        );
      }
    }

    const accountType = isJackpot
      ? 'savings'
      : this.normalizeAccountType(dto.fundingAccount || 'savings');
    const mode = isJackpot ? 'JACKPOT_1V1' : this.normalizeMode(dto.mode);

    // Snapshot & lock the HOST's Test Quiz Settings onto the match (Live 1v1, Schedule H2H, Jackpot).
    // Later changes to the host's settings only affect future matches; guest settings are ignored.
    const parseHostQuestionCount = (pref: unknown): number | null => {
      if (typeof pref === 'number' && Number.isFinite(pref) && pref > 0) return Math.round(pref);
      if (typeof pref === 'string') {
        const match = pref.trim().match(/^Q?(\d+)$/i);
        if (match) {
          const n = Number(match[1]);
          if (Number.isFinite(n) && n > 0) return n;
        }
      }
      return null;
    };
    const parseHostDurationMinutes = (pref: unknown): number | null => {
      if (typeof pref === 'number' && Number.isFinite(pref) && pref > 0) return Math.round(pref);
      if (typeof pref === 'string') {
        const trimmed = pref.trim().toUpperCase();
        if (trimmed === 'UNLIMITED') return 60;
        const match = trimmed.match(/^T?(\d+)$/i);
        if (match) {
          const n = Number(match[1]);
          if (Number.isFinite(n) && n > 0) return n;
        }
      }
      return null;
    };

    const language = (host.languagePreference || dto.language || 'Yoruba').trim();
    const subject = (host.subjectPreference || dto.subject || 'General').trim();
    const level = String(host.testLevel || dto.level || 'Basic').trim();
    const questionsCount =
      parseHostQuestionCount((host as any).questionPreference) ??
      (dto.questionsCount && dto.questionsCount > 0 ? Math.round(dto.questionsCount) : 5);
    const durationMinutes =
      parseHostDurationMinutes((host as any).timePreference) ??
      (dto.durationMinutes && dto.durationMinutes > 0 ? Math.round(dto.durationMinutes) : 5);

    const now = new Date();
    const expiresAt =
      this.isLiveMechanicsMode(mode)
        ? new Date(now.getTime() + 60 * 1000)
        : new Date(now.getTime() + 48 * 60 * 60 * 1000);

    const escrowTxRef = `VERSUS_ESCROW_${Date.now()}_${randomBytes(4).toString('hex').toUpperCase()}`;

    const createdRequest = await this.prisma.$transaction(async (tx) => {
      if (isJackpot) {
        // Serialize concurrent Jackpot creations for this campaign to prevent
        // READ COMMITTED double-spend on the last pool slot or double-click invites.
        if (typeof (tx as any).$executeRaw === 'function') {
          const lockKey = `versus_jackpot_campaign:${jackpotCampaignId || 'default'}`;
          await (tx as any).$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        }

        const campaignScopeWhere: Prisma.VersusRequestWhereInput = jackpotCampaignId
          ? {
              OR: [
                { jackpotCampaignId },
                {
                  jackpotCampaignId: null,
                  isAppFunded: true,
                  ...(jackpotCampaignStart ? { createdAt: { gte: jackpotCampaignStart } } : {}),
                },
              ],
            }
          : {
              hostShare: 0,
              opponentShare: 0,
              ...(jackpotCampaignStart ? { createdAt: { gte: jackpotCampaignStart } } : {}),
            };

        const activeCampaignStatuses = ['PENDING', 'ACCEPTED', 'STARTED', 'COMPLETED'];

        // 1. Per-user campaign participation cap (prevents win-trading / infinite farming)
        if (typeof (tx.versusRequest as any).findFirst === 'function') {
          const existingParticipantMatch = await tx.versusRequest.findFirst({
            where: {
              AND: [
                campaignScopeWhere,
                { status: { in: activeCampaignStatuses } },
                {
                  OR: [
                    { hostId: { in: [hostUserId, opponent.id] } },
                    { opponentId: { in: [hostUserId, opponent.id] } },
                  ],
                },
              ],
            },
            select: { id: true, hostId: true, opponentId: true },
          });

          if (existingParticipantMatch) {
            const hostAlreadyPlayed =
              existingParticipantMatch.hostId === hostUserId ||
              existingParticipantMatch.opponentId === hostUserId;
            if (hostAlreadyPlayed) {
              throw new ForbiddenException(
                'You have already participated in the current Versus Jackpot event.',
              );
            }
            throw new ForbiddenException(
              `@${opponent.username} has already participated in the current Versus Jackpot event.`,
            );
          }
        }

        // 2. Transactional Jackpot disbursement budget cap check
        const aggregateTarget =
          typeof (tx.versusRequest as any).aggregate === 'function'
            ? tx.versusRequest
            : typeof (this.prisma.versusRequest as any).aggregate === 'function'
              ? this.prisma.versusRequest
              : null;

        if (jackpotMaxBudget > 0 && aggregateTarget) {
          const committed = await aggregateTarget.aggregate({
            _sum: { jackpot: true },
            where: {
              AND: [
                campaignScopeWhere,
                { status: { in: activeCampaignStatuses } },
              ],
            },
          });
          const totalCommitted = Number(committed?._sum?.jackpot || 0);
          if (totalCommitted + jackpot > jackpotMaxBudget) {
            throw new ForbiddenException('The Versus Jackpot pool has been exhausted');
          }
        }
      }

      let wallet = await tx.wallet.findUnique({
        where: { userId: hostUserId },
      });

      if (!wallet) {
        wallet = await tx.wallet.create({
          data: {
            userId: hostUserId,
            balance: 0,
          },
        });
      }

      if (!isJackpot && hostShare > 0) {
        let availableBalance = 0;
        if (accountType === 'savings') {
          availableBalance = Number(wallet.savingsBalance) || 0;
        } else {
          availableBalance = Number(wallet.checkingBalance) || 0;
          const held = await tx.walletTransaction.aggregate({
            _sum: { amount: true },
            where: {
              userId: hostUserId,
              account_type: { in: ['checking'] },
              holdUntil: { gt: now },
            },
          });
          availableBalance = Math.max(0, availableBalance - Number(held._sum.amount || 0));
        }

        if (availableBalance < hostShare) {
          const accountLabel = accountType === 'savings' ? 'Savings' : 'Checking';
          throw new BadRequestException(
            `Insufficient ${accountLabel} balance. Required: ₦${hostShare.toLocaleString()}, Available: ₦${availableBalance.toLocaleString()}`,
          );
        }

        // Atomic conditional wallet debit prevents concurrent double-spend
        if (typeof (tx.wallet as any).updateMany === 'function') {
          const debited = await tx.wallet.updateMany({
            where: {
              userId: hostUserId,
              ...(accountType === 'savings'
                ? { savingsBalance: { gte: hostShare } }
                : { checkingBalance: { gte: hostShare } }),
            },
            data:
              accountType === 'savings'
                ? {
                    savingsBalance: { decrement: hostShare },
                    balance: { decrement: hostShare },
                  }
                : {
                    checkingBalance: { decrement: hostShare },
                    balance: { decrement: hostShare },
                  },
          });
          if (debited.count === 0) {
            const accountLabel = accountType === 'savings' ? 'Savings' : 'Checking';
            throw new BadRequestException(
              `Insufficient ${accountLabel} balance. Required: ₦${hostShare.toLocaleString()}`,
            );
          }
        } else if (accountType === 'savings') {
          await tx.wallet.update({
            where: { userId: hostUserId },
            data: {
              savingsBalance: { decrement: hostShare },
              balance: { decrement: hostShare },
            },
          });
        } else {
          await tx.wallet.update({
            where: { userId: hostUserId },
            data: {
              checkingBalance: { decrement: hostShare },
              balance: { decrement: hostShare },
            },
          });
        }

        await tx.walletTransaction.create({
          data: {
            userId: hostUserId,
            amount: hostShare,
            type: 'debit',
            currency: 'NGN',
            status: 'HELD',
            payment_method: 'versus_escrow',
            account_type: accountType,
            transactionType: 'VERSUS_ESCROW_DEBIT',
            trx_ref: escrowTxRef,
            reference: escrowTxRef,
            description: `Versus ${mode === 'LIVE_1V1' ? 'Live 1v1' : 'H2H'} for challenge with @${opponent.username}`,
          },
        });
      }

      return tx.versusRequest.create({
        data: {
          hostId: hostUserId,
          opponentId: opponent.id,
          mode,
          isAppFunded: isJackpot,
          jackpotCampaignId,
          jackpot,
          hostShare,
          opponentShare,
          hostFundingAccount: accountType,
          language,
          subject,
          level,
          questionsCount,
          durationMinutes,
          hostReady: true,
          opponentReady: false,
          opponentFunded: isJackpot ? true : false,
          status: 'PENDING',
          escrowStatus: isJackpot ? 'APP_FUNDED' : 'HELD',
          escrowTxRef,
          expiresAt,
        },
        include: {
          host: {
            select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true },
          },
          opponent: {
            select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true },
          },
        },
      });
    });

    try {
      const settingsSummary = `${createdRequest.language} · ${createdRequest.subject} · ${createdRequest.level} · ${createdRequest.questionsCount} Questions · ${createdRequest.durationMinutes}m`;
      await this.notificationService.versusRequestSent(
        opponent.id,
        host.username,
        createdRequest.mode,
        jackpot,
        createdRequest.id,
        settingsSummary,
      );
    } catch (_) {}

    this.emitVersusEvent(hostUserId, opponent.id, 'versus:updated', createdRequest);
    this.emitWalletUpdated(hostUserId);
    return createdRequest;
  }

  /**
   * Idempotent atomic refund for expired, declined, or cancelled unstarted versus requests.
   */
  async refundEscrow(
    requestId: number,
    newStatus: 'EXPIRED' | 'DECLINED' | 'CANCELLED',
  ): Promise<{ refunded: boolean; request: any }> {
    const refundRef = `VERSUS_REFUND_${Date.now()}_${randomBytes(4).toString('hex').toUpperCase()}`;

    const res = await this.prisma.$transaction(async (tx) => {
      const request = await tx.versusRequest.findUnique({
        where: { id: requestId },
        include: {
          host: { select: { id: true, username: true } },
          opponent: { select: { id: true, username: true } },
        },
      });

      if (!request) {
        throw new NotFoundException(`Versus request ${requestId} not found`);
      }

      if (request.status !== 'PENDING' && request.status !== 'ACCEPTED') {
        return { refunded: false, request };
      }

      if (request.escrowStatus !== 'HELD' && request.escrowStatus !== 'APP_FUNDED') {
        return { refunded: false, request };
      }

      const isAppFunded = this.isAppFundedMatch(request);
      const nextEscrowStatus = isAppFunded ? 'RELEASED' : 'REFUNDED';
      const nextRefundTxRef = isAppFunded ? null : refundRef;

      // Atomic conditional claim prevents concurrent double-refunds under READ COMMITTED
      if (typeof (tx.versusRequest as any).updateMany === 'function') {
        const claimed = await tx.versusRequest.updateMany({
          where: {
            id: requestId,
            status: { in: ['PENDING', 'ACCEPTED'] },
            escrowStatus: { in: ['HELD', 'APP_FUNDED'] },
          },
          data: {
            status: newStatus,
            escrowStatus: nextEscrowStatus,
            ...(nextRefundTxRef ? { refundTxRef: nextRefundTxRef } : {}),
          },
        });
        if (claimed.count === 0) {
          return { refunded: false, request };
        }
      }

      const updated = await tx.versusRequest.update({
        where: { id: requestId },
        data: {
          status: newStatus,
          escrowStatus: nextEscrowStatus,
          ...(nextRefundTxRef ? { refundTxRef: nextRefundTxRef } : {}),
        },
        include: {
          host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        },
      });

      const isHostSavings = request.hostFundingAccount === 'savings';
      if (request.hostShare > 0) {
        if (isHostSavings) {
          await tx.wallet.update({
            where: { userId: request.hostId },
            data: {
              savingsBalance: { increment: request.hostShare },
              balance: { increment: request.hostShare },
            },
          });
        } else {
          await tx.wallet.update({
            where: { userId: request.hostId },
            data: {
              checkingBalance: { increment: request.hostShare },
              balance: { increment: request.hostShare },
            },
          });
        }

        await tx.walletTransaction.create({
          data: {
            userId: request.hostId,
            amount: request.hostShare,
            type: 'credit',
            currency: 'NGN',
            status: 'SUCCESS',
            payment_method: 'versus_escrow',
            account_type: isHostSavings ? 'savings' : 'checking',
            transactionType: 'VERSUS_ESCROW_REFUND',
            trx_ref: refundRef,
            reference: refundRef,
            description: `Versus Challenge - Refund for @${request.opponent.username}`,
          },
        });
      }

      if (request.opponentFunded && request.opponentFundingAccount && request.opponentShare > 0) {
        const oppRefundRef = `VERSUS_REFUND_OPP_${Date.now()}_${randomBytes(4).toString('hex').toUpperCase()}`;
        const isOppSavings = request.opponentFundingAccount === 'savings';
        if (isOppSavings) {
          await tx.wallet.update({
            where: { userId: request.opponentId },
            data: {
              savingsBalance: { increment: request.opponentShare },
              balance: { increment: request.opponentShare },
            },
          });
        } else {
          await tx.wallet.update({
            where: { userId: request.opponentId },
            data: {
              checkingBalance: { increment: request.opponentShare },
              balance: { increment: request.opponentShare },
            },
          });
        }

        await tx.walletTransaction.create({
          data: {
            userId: request.opponentId,
            amount: request.opponentShare,
            type: 'credit',
            currency: 'NGN',
            status: 'SUCCESS',
            payment_method: 'versus_escrow',
            account_type: isOppSavings ? 'savings' : 'checking',
            transactionType: 'VERSUS_ESCROW_REFUND',
            trx_ref: oppRefundRef,
            reference: oppRefundRef,
            description: `Versus Challenge - Refund for @${request.host.username}`,
          },
        });
      }

      return { refunded: true, request: updated };
    });

    if (res.refunded && res.request) {
      const hId = res.request.hostId;
      const oId = res.request.opponentId;
      if (hId && oId) {
        this.emitVersusEvent(hId, oId, 'versus:updated', res.request);
        this.emitWalletUpdated(hId, oId);
      }
      if (newStatus === 'EXPIRED') {
        try {
          await this.notificationService.versusRequestExpired(
            res.request.id,
            res.request.hostId,
            res.request.opponentId,
            res.request.host?.username || '',
            res.request.opponent?.username || '',
            res.request.mode,
          );
        } catch (_) {}
      }
    }

    return res;
  }

  /**
   * Opponent funds their share using Superfan Vault picker.
   */
  async fundOpponentShare(opponentUserId: number, requestId: number, dto: FundVersusDto) {
    const now = new Date();

    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }

    if (request.opponentId !== opponentUserId) {
      throw new ForbiddenException('You are not authorized to fund this challenge');
    }

    if (request.status !== 'PENDING' && request.status !== 'ACCEPTED') {
      throw new BadRequestException(`Cannot fund request in status '${request.status}'`);
    }

    if (request.expiresAt <= now) {
      await this.refundEscrow(requestId, 'EXPIRED');
      throw new BadRequestException('This versus request has expired');
    }

    if (request.opponentFunded) {
      return request;
    }

    const accountType = this.normalizeAccountType(dto?.fundingAccount);
    const opponentTxRef = `VERSUS_ESCROW_OPP_${Date.now()}_${randomBytes(4).toString('hex').toUpperCase()}`;

    const { updated, alreadyFunded } = await this.prisma.$transaction(async (tx) => {
      // Re-query within transaction lock to prevent concurrent double-deductions
      const freshRequest = await tx.versusRequest.findUnique({
        where: { id: requestId },
        include: {
          host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        },
      });

      if (!freshRequest) {
        throw new NotFoundException(`Versus request ${requestId} not found`);
      }

      if (freshRequest.opponentFunded) {
        return { updated: freshRequest, alreadyFunded: true };
      }

      if (freshRequest.status !== 'PENDING' && freshRequest.status !== 'ACCEPTED') {
        throw new BadRequestException(`Cannot fund request in status '${freshRequest.status}'`);
      }

      if (freshRequest.expiresAt <= now) {
        throw new BadRequestException('This versus request has expired');
      }

      // Atomic conditional claim prevents concurrent double-debit on opponent funding
      if (typeof (tx.versusRequest as any).updateMany === 'function') {
        const claimed = await tx.versusRequest.updateMany({
          where: {
            id: requestId,
            opponentFunded: false,
            status: { in: ['PENDING', 'ACCEPTED'] },
          },
          data: {
            opponentFunded: true,
            opponentFundingAccount: accountType,
          },
        });
        if (claimed.count === 0) {
          return { updated: freshRequest, alreadyFunded: true };
        }
      }

      let wallet = await tx.wallet.findUnique({
        where: { userId: opponentUserId },
      });

      if (!wallet) {
        wallet = await tx.wallet.create({
          data: {
            userId: opponentUserId,
            balance: 0,
          },
        });
      }

      let availableBalance = 0;
      if (accountType === 'savings') {
        availableBalance = Number(wallet.savingsBalance) || 0;
      } else {
        availableBalance = Number(wallet.checkingBalance) || 0;
        const held = await tx.walletTransaction.aggregate({
          _sum: { amount: true },
          where: {
            userId: opponentUserId,
            account_type: { in: ['checking'] },
            holdUntil: { gt: now },
          },
        });
        availableBalance = Math.max(0, availableBalance - Number(held._sum.amount || 0));
      }

      if (availableBalance < freshRequest.opponentShare) {
        const accountLabel = accountType === 'savings' ? 'Savings' : 'Checking';
        throw new BadRequestException(
          `Insufficient ${accountLabel} balance. Required: ₦${freshRequest.opponentShare.toLocaleString()}, Available: ₦${availableBalance.toLocaleString()}`,
        );
      }

      // Atomic conditional wallet debit prevents concurrent double-spend
      if (typeof (tx.wallet as any).updateMany === 'function') {
        const debited = await tx.wallet.updateMany({
          where: {
            userId: opponentUserId,
            ...(accountType === 'savings'
              ? { savingsBalance: { gte: freshRequest.opponentShare } }
              : { checkingBalance: { gte: freshRequest.opponentShare } }),
          },
          data:
            accountType === 'savings'
              ? {
                  savingsBalance: { decrement: freshRequest.opponentShare },
                  balance: { decrement: freshRequest.opponentShare },
                }
              : {
                  checkingBalance: { decrement: freshRequest.opponentShare },
                  balance: { decrement: freshRequest.opponentShare },
                },
        });
        if (debited.count === 0) {
          const accountLabel = accountType === 'savings' ? 'Savings' : 'Checking';
          throw new BadRequestException(
            `Insufficient ${accountLabel} balance. Required: ₦${freshRequest.opponentShare.toLocaleString()}`,
          );
        }
      } else if (accountType === 'savings') {
        await tx.wallet.update({
          where: { userId: opponentUserId },
          data: {
            savingsBalance: { decrement: freshRequest.opponentShare },
            balance: { decrement: freshRequest.opponentShare },
          },
        });
      } else {
        await tx.wallet.update({
          where: { userId: opponentUserId },
          data: {
            checkingBalance: { decrement: freshRequest.opponentShare },
            balance: { decrement: freshRequest.opponentShare },
          },
        });
      }

      await tx.walletTransaction.create({
        data: {
          userId: opponentUserId,
          amount: freshRequest.opponentShare,
          type: 'debit',
          currency: 'NGN',
          status: 'HELD',
          payment_method: 'versus_escrow',
          account_type: accountType,
          transactionType: 'VERSUS_ESCROW_DEBIT',
          trx_ref: opponentTxRef,
          reference: opponentTxRef,
          description: `Versus ${freshRequest.mode === 'LIVE_1V1' ? 'Live 1v1' : 'H2H'} for challenge with @${freshRequest.host.username}`,
        },
      });

      const updatedRecord = await tx.versusRequest.update({
        where: { id: requestId },
        data: {
          opponentFundingAccount: accountType,
          opponentFunded: true,
        },
        include: {
          host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        },
      });

      return { updated: updatedRecord, alreadyFunded: false };
    });

    if (!alreadyFunded) {
      this.emitVersusEvent(updated.hostId, updated.opponentId, 'versus:updated', updated);
      this.emitWalletUpdated(updated.hostId, updated.opponentId);
    }

    return updated;
  }

  /**
   * Opponent accepts a versus challenge once funded. Marks opponent READY and updates host screen in real-time.
   */
  async acceptRequest(opponentUserId: number, requestId: number, dto?: AcceptVersusDto) {
    const now = new Date();

    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }

    if (request.opponentId !== opponentUserId) {
      throw new ForbiddenException('You are not authorized to accept this challenge');
    }

    if (request.status === 'STARTED' || request.status === 'COMPLETED') {
      return request;
    }

    if (request.expiresAt <= now) {
      await this.refundEscrow(requestId, 'EXPIRED');
      throw new BadRequestException('This versus request has expired');
    }

    if (request.opponentFunded && request.opponentReady && request.status === 'ACCEPTED') {
      return request;
    }

    if (this.isAppFundedMatch(request)) {
      const activeJackpot = await this.getActiveJackpot(now);
      if (activeJackpot?.isActive === false) {
        await this.refundEscrow(requestId, 'EXPIRED');
        throw new ForbiddenException('The Versus Jackpot is no longer active');
      }
    }

    if (!request.opponentFunded) {
      if (dto?.fundingAccount) {
        await this.fundOpponentShare(opponentUserId, requestId, { fundingAccount: dto.fundingAccount });
      } else {
        throw new BadRequestException('You must fund your jackpot share before accepting this challenge');
      }
    }

    // Extend Live 1v1 / Jackpot 1v1 expiry by a full 60s upon accept so the host has time to click Start
    const refreshedExpiresAt =
      this.isLiveMechanicsMode(request.mode)
        ? new Date(Date.now() + 60 * 1000)
        : request.expiresAt;

    if (typeof (this.prisma.versusRequest as any).updateMany === 'function') {
      const claimed = await this.prisma.versusRequest.updateMany({
        where: {
          id: requestId,
          status: { in: ['PENDING', 'ACCEPTED'] },
        },
        data: {
          opponentReady: true,
          status: 'ACCEPTED',
          expiresAt: refreshedExpiresAt,
        },
      });
      if (claimed.count === 0) {
        throw new BadRequestException('This versus request is no longer active');
      }
    }

    const updated = await this.prisma.versusRequest.update({
      where: { id: requestId },
      data: {
        opponentReady: true,
        status: 'ACCEPTED',
        expiresAt: refreshedExpiresAt,
      },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    try {
      await this.notificationService.versusRequestAccepted(
        updated.hostId,
        updated.opponent.username,
        updated.id,
        updated.mode,
      );
    } catch (_) {}

    this.emitVersusEvent(updated.hostId, updated.opponentId, 'versus:updated', updated);
    return updated;
  }

  /**
   * Host starts match once opponent is ready and funded.
   */
  async startRequest(hostUserId: number, requestId: number, authHeader?: string) {
    const now = new Date();

    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
      include: {
        host: { select: { id: true, username: true } },
        opponent: { select: { id: true, username: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }

    if (request.hostId !== hostUserId) {
      throw new ForbiddenException('Only the host can start this match');
    }

    if (request.status === 'STARTED') {
      return request;
    }

    if (request.status !== 'PENDING' && request.status !== 'ACCEPTED') {
      throw new BadRequestException(`Cannot start match in status '${request.status}'`);
    }

    if (request.expiresAt <= now) {
      await this.refundEscrow(requestId, 'EXPIRED');
      throw new BadRequestException('This versus match has expired');
    }

    if (!request.opponentFunded || !request.opponentReady) {
      throw new BadRequestException('Cannot start: opponent has not funded or is not ready');
    }

    if (this.isAppFundedMatch(request)) {
      const activeJackpot = await this.getActiveJackpot(now);
      if (activeJackpot?.isActive === false) {
        await this.refundEscrow(requestId, 'EXPIRED');
        throw new ForbiddenException('The Versus Jackpot is no longer active');
      }
    }

    const questionPack = await this.quizService.getVersusQuestionPack(
      {
        languagePreference: request.language,
        subjectPreference: request.subject,
        testLevel: request.level,
        questionCount: request.questionsCount && request.questionsCount > 0 ? request.questionsCount : 5,
        timePreference: request.durationMinutes && request.durationMinutes > 0 ? request.durationMinutes : 5,
      },
      authHeader,
    );
    const matchRef = `MATCH_${Date.now()}_${randomBytes(4).toString('hex').toUpperCase()}`;

    if (typeof (this.prisma.versusRequest as any).updateMany === 'function') {
      const claimed = await this.prisma.versusRequest.updateMany({
        where: {
          id: requestId,
          status: { in: ['PENDING', 'ACCEPTED'] },
        },
        data: {
          status: 'STARTED',
          startedAt: now,
          matchReference: matchRef,
          questions: JSON.parse(JSON.stringify(questionPack.quizzes)) as Prisma.InputJsonValue,
        },
      });
      if (claimed.count === 0) {
        const existing = await this.prisma.versusRequest.findUnique({
          where: { id: requestId },
          include: {
            host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
            opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          },
        });
        if (existing?.status === 'STARTED') {
          return existing;
        }
        throw new BadRequestException('Cannot start match: status changed concurrently');
      }
    }

    const updated = await this.prisma.versusRequest.update({
      where: { id: requestId },
      data: {
        status: 'STARTED',
        startedAt: now,
        matchReference: matchRef,
        questions: JSON.parse(JSON.stringify(questionPack.quizzes)) as Prisma.InputJsonValue,
      },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    try {
      const modeLabel = this.formatModeLabel(updated);
      await this.notificationService.createVersusNotification(
        request.opponentId,
        'Versus Match Started!',
        `@${updated.host?.username || 'Your opponent'} started your ${modeLabel} match! Tap to play now.`,
        'versus_match_started',
        `versus_started_${updated.id}_${request.opponentId}`,
      );
    } catch (err: any) {
      this.logger.warn(`Failed to send versus_match_started notification: ${err?.message || err}`);
    }

    this.emitVersusEvent(request.hostId, request.opponentId, 'versus:started', updated);
    this.emitVersusEvent(request.hostId, request.opponentId, 'versus:updated', updated);
    return updated;
  }

  async getMatchQuestions(userId: number, requestId: number) {
    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }
    if (request.hostId !== userId && request.opponentId !== userId) {
      throw new ForbiddenException('You are not a participant in this versus match');
    }
    if (request.status !== 'STARTED') {
      throw new BadRequestException('Questions are available once the match has started');
    }

    const questions = Array.isArray(request.questions)
      ? request.questions.map((question) => {
          if (!question || typeof question !== 'object' || Array.isArray(question)) {
            return question;
          }
          const { answer: _answer, correctAnswer: _correctAnswer, ...publicQuestion } =
            question as Record<string, unknown>;
          return publicQuestion;
        })
      : [];

    if (questions.length === 0) {
      throw new NotFoundException('Questions have not been assigned to this Versus match');
    }

    return {
      id: request.id,
      startedAt: request.startedAt,
      durationMinutes: request.durationMinutes,
      language: request.language,
      subject: request.subject,
      level: request.level,
      questionsCount: questions.length,
      questions,
    };
  }

  /**
   * Submit participant quiz results. Server locks score and checks for match finalization.
   */
  async submitResult(userId: number, requestId: number, dto: SubmitVersusResultDto) {
    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
      include: {
        host: { select: { id: true, username: true } },
        opponent: { select: { id: true, username: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(`Versus match ${requestId} not found`);
    }

    if (request.hostId !== userId && request.opponentId !== userId) {
      throw new ForbiddenException('You are not a participant in this versus match');
    }

    if (request.status !== 'STARTED' && request.status !== 'COMPLETED') {
      throw new BadRequestException(`Cannot submit results for ${request.status.toLowerCase()} match`);
    }

    if (!request.opponentFunded) {
      throw new BadRequestException('Cannot submit results: opponent has not funded this match');
    }

    const isHost = request.hostId === userId;
    const now = new Date();

    // Idempotent guard: if caller already submitted, return current state
    if (isHost && request.hostCompletedAt) {
      return this.getMatchResult(userId, requestId);
    }
    if (!isHost && request.opponentCompletedAt) {
      return this.getMatchResult(userId, requestId);
    }

    // Server-side integrity checks & clamping on submitted metrics
    const storedQuestions = Array.isArray(request.questions) ? (request.questions as any[]) : [];
    const totalQuestions =
      storedQuestions.length > 0 ? storedQuestions.length : Math.max(1, request.questionsCount || 5);
    const maxDurationSeconds = Math.max(60, (request.durationMinutes || 5) * 60);
    const serverElapsedSeconds = request.startedAt
      ? Math.max(1, Math.min(maxDurationSeconds, Math.round((now.getTime() - new Date(request.startedAt).getTime()) / 1000)))
      : null;

    let validatedScore = Math.max(0, Math.min(totalQuestions, Math.round(Number(dto.score) || 0)));
    let validatedAccuracy = Math.max(0, Math.min(100, Number(dto.accuracy) || 0));
    const validatedStreak = Math.max(0, Math.min(totalQuestions, Math.round(Number(dto.streak) || 0)));
    let validatedTimeSeconds = Math.max(0, Math.min(maxDurationSeconds, Number(dto.timeSeconds) || 0));

    // Prevent forged sub-second time submissions when server clock shows much longer elapsed time
    if (serverElapsedSeconds !== null && validatedTimeSeconds < serverElapsedSeconds - 15) {
      validatedTimeSeconds = serverElapsedSeconds;
    }

    // If stored questions contain answer keys and answers were supplied, grade authoritatively on the server
    if (storedQuestions.length > 0 && Array.isArray(dto.answers) && dto.answers.length > 0) {
      const answerKeyMap = new Map<string, string>();
      for (const q of storedQuestions) {
        const qId = String(q?.id ?? q?._id ?? q?.quizId ?? '').trim();
        const key = String(q?.correctAnswer ?? q?.answer ?? '').trim().toLowerCase();
        if (qId && key) answerKeyMap.set(qId, key);
      }
      if (answerKeyMap.size > 0) {
        let serverCorrect = 0;
        const seenQuestionIds = new Set<string>();
        for (const ans of dto.answers) {
          const qId = String(ans?.questionId ?? ans?.quizId ?? ans?.id ?? '').trim();
          if (!qId || seenQuestionIds.has(qId)) continue;
          seenQuestionIds.add(qId);
          const expected = answerKeyMap.get(qId);
          const selected = String(ans?.selectedAnswer ?? ans?.answer ?? '').trim().toLowerCase();
          if (expected && selected && selected === expected) {
            serverCorrect++;
          }
        }
        validatedScore = serverCorrect;
        validatedAccuracy = Math.round((serverCorrect / totalQuestions) * 10000) / 100;
      }
    }

    // Lock caller's score (never allow clients to overwrite server-assigned questions)
    const updated = await this.prisma.versusRequest.update({
      where: { id: requestId },
      data: isHost
        ? {
            hostScore: validatedScore,
            hostTimeSeconds: validatedTimeSeconds,
            hostAccuracy: validatedAccuracy,
            hostStreak: validatedStreak,
            hostCompletedAt: now,
            ...(dto.answers ? { hostAnswers: dto.answers } : {}),
          }
        : {
            opponentScore: validatedScore,
            opponentTimeSeconds: validatedTimeSeconds,
            opponentAccuracy: validatedAccuracy,
            opponentStreak: validatedStreak,
            opponentCompletedAt: now,
            ...(dto.answers ? { opponentAnswers: dto.answers } : {}),
          },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    // Check if opponent is also completed
    const bothFinished = Boolean(
      (isHost ? updated.opponentCompletedAt : updated.hostCompletedAt) &&
      (isHost ? updated.hostCompletedAt : updated.opponentCompletedAt),
    );

    if (bothFinished) {
      return this.finalizeMatchAndPayout(requestId);
    }

    // First finisher: emit result_locked without leaking scores/answers to the still-playing opponent
    this.emitVersusEvent(request.hostId, request.opponentId, 'versus:result_locked', {
      requestId: updated.id,
      completedUserId: userId,
    });
    const sanitizedUpdate = {
      ...updated,
      hostScore: null,
      hostTimeSeconds: null,
      hostAccuracy: null,
      hostStreak: null,
      hostAnswers: null,
      opponentScore: null,
      opponentTimeSeconds: null,
      opponentAccuracy: null,
      opponentStreak: null,
      opponentAnswers: null,
    };
    this.emitVersusEvent(request.hostId, request.opponentId, 'versus:updated', sanitizedUpdate);

    return this.getMatchResult(userId, requestId);
  }

  /**
   * Deterministic match settlement: winner payout to Savings only OR draw refund to original accounts.
   * Supports explicit single-player forfeit settlement without fabricating fake stats for the no-show.
   */
  async finalizeMatchAndPayout(
    requestId: number,
    options?: { forfeitWinner?: 'HOST' | 'OPPONENT' },
  ) {
    const payoutTxRef = `VERSUS_PAYOUT_${Date.now()}_${randomBytes(4).toString('hex').toUpperCase()}`;

    const finalized = await this.prisma.$transaction(async (tx) => {
      const match = await tx.versusRequest.findUnique({
        where: { id: requestId },
        include: {
          host: { select: { id: true, username: true } },
          opponent: { select: { id: true, username: true } },
        },
      });

      if (!match) {
        throw new NotFoundException(`Versus match ${requestId} not found`);
      }

      // Idempotency: if already paid, refunded, or closed with no payout, do not double settle
      if (
        match.payoutStatus === 'PAID' ||
        match.payoutStatus === 'REFUNDED' ||
        match.payoutStatus === 'NONE'
      ) {
        return match;
      }

      const forfeitWinner = options?.forfeitWinner;
      if (!forfeitWinner && (match.hostScore === null || match.opponentScore === null)) {
        throw new BadRequestException('Cannot finalize match: both players have not finished');
      }

      let outcome: VersusMatchOutcome;
      if (forfeitWinner === 'HOST') {
        outcome = 'HOST_WON';
      } else if (forfeitWinner === 'OPPONENT') {
        outcome = 'OPPONENT_WON';
      } else {
        const hostMetrics: ParticipantMetrics = {
          score: match.hostScore ?? 0,
          timeSeconds: match.hostTimeSeconds ?? 0,
          accuracy: match.hostAccuracy ?? 0,
          streak: match.hostStreak ?? 0,
        };

        const oppMetrics: ParticipantMetrics = {
          score: match.opponentScore ?? 0,
          timeSeconds: match.opponentTimeSeconds ?? 0,
          accuracy: match.opponentAccuracy ?? 0,
          streak: match.opponentStreak ?? 0,
        };

        outcome = determineVersusWinner(hostMetrics, oppMetrics).outcome;
      }
      const now = new Date();
      const isAppFunded = this.isAppFundedMatch(match);
      const payoutModeLabel = this.formatModeLabel(match);
      const payoutTransactionType = isAppFunded ? 'VERSUS_JACKPOT_PAYOUT' : 'VERSUS_ESCROW_PAYOUT';
      const payoutPaymentMethod = isAppFunded ? 'versus_jackpot' : 'versus_escrow';
      const drawPayoutStatus = isAppFunded ? 'NONE' : 'REFUNDED';

      // Atomic conditional claim prevents concurrent double-payout when both players finish together
      if (typeof (tx.versusRequest as any).updateMany === 'function') {
        const claimed = await tx.versusRequest.updateMany({
          where: {
            id: requestId,
            payoutStatus: 'UNPAID',
          },
          data: {
            payoutStatus: outcome === 'DRAW' ? drawPayoutStatus : 'PAID',
            payoutTxRef: outcome === 'DRAW' && isAppFunded ? null : payoutTxRef,
          },
        });
        if (claimed.count === 0) {
          return match;
        }
      }

      if (outcome === 'HOST_WON') {
        const winnerId = match.hostId;
        const prize = match.jackpot;

        // Credit full jackpot to winner's Savings Account (create wallet if missing)
        if (typeof (tx.wallet as any).upsert === 'function') {
          await tx.wallet.upsert({
            where: { userId: winnerId },
            create: { userId: winnerId, savingsBalance: prize, balance: prize },
            update: {
              savingsBalance: { increment: prize },
              balance: { increment: prize },
            },
          });
        } else {
          await tx.wallet.update({
            where: { userId: winnerId },
            data: {
              savingsBalance: { increment: prize },
              balance: { increment: prize },
            },
          });
        }

        // Record immutable ledger payout
        await tx.walletTransaction.create({
          data: {
            userId: winnerId,
            amount: prize,
            type: 'credit',
            currency: 'NGN',
            status: 'SUCCESS',
            payment_method: payoutPaymentMethod,
            account_type: 'savings',
            transactionType: payoutTransactionType,
            trx_ref: payoutTxRef,
            reference: payoutTxRef,
            description: `Versus ${payoutModeLabel} win`,
          },
        });

        return tx.versusRequest.update({
          where: { id: requestId },
          data: {
            status: 'COMPLETED',
            outcome: 'HOST_WON',
            winnerId,
            jackpotWon: prize,
            payoutStatus: 'PAID',
            payoutTxRef,
            hostOutcome: 'WON',
            opponentOutcome: 'LOST',
            settledAt: now,
          },
          include: {
            host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
            opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          },
        });
      } else if (outcome === 'OPPONENT_WON') {
        const winnerId = match.opponentId;
        const prize = match.jackpot;

        // Credit full jackpot to winner's Savings Account (create wallet if missing)
        if (typeof (tx.wallet as any).upsert === 'function') {
          await tx.wallet.upsert({
            where: { userId: winnerId },
            create: { userId: winnerId, savingsBalance: prize, balance: prize },
            update: {
              savingsBalance: { increment: prize },
              balance: { increment: prize },
            },
          });
        } else {
          await tx.wallet.update({
            where: { userId: winnerId },
            data: {
              savingsBalance: { increment: prize },
              balance: { increment: prize },
            },
          });
        }

        // Record immutable ledger payout
        await tx.walletTransaction.create({
          data: {
            userId: winnerId,
            amount: prize,
            type: 'credit',
            currency: 'NGN',
            status: 'SUCCESS',
            payment_method: payoutPaymentMethod,
            account_type: 'savings',
            transactionType: payoutTransactionType,
            trx_ref: payoutTxRef,
            reference: payoutTxRef,
            description: `Versus ${payoutModeLabel} win`,
          },
        });

        return tx.versusRequest.update({
          where: { id: requestId },
          data: {
            status: 'COMPLETED',
            outcome: 'OPPONENT_WON',
            winnerId,
            jackpotWon: prize,
            payoutStatus: 'PAID',
            payoutTxRef,
            hostOutcome: 'LOST',
            opponentOutcome: 'WON',
            settledAt: now,
          },
          include: {
            host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
            opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          },
        });
      } else {
        // DRAW: Zero jackpot won. If players contributed shares, refund them; if platform-funded (jackpot), reward remains with app account.
        const hostRefundRef = `VERSUS_DRAW_HOST_${Date.now()}_${randomBytes(3).toString('hex').toUpperCase()}`;
        const oppRefundRef = `VERSUS_DRAW_OPP_${Date.now()}_${randomBytes(3).toString('hex').toUpperCase()}`;

        if (match.hostShare > 0) {
          const isHostSavings = match.hostFundingAccount === 'savings';
          const hostRefundAccount = isHostSavings ? 'savings' : 'checking';
          if (isHostSavings) {
            await tx.wallet.update({
              where: { userId: match.hostId },
              data: {
                savingsBalance: { increment: match.hostShare },
                balance: { increment: match.hostShare },
              },
            });
          } else {
            await tx.wallet.update({
              where: { userId: match.hostId },
              data: {
                checkingBalance: { increment: match.hostShare },
                balance: { increment: match.hostShare },
              },
            });
          }

          await tx.walletTransaction.create({
            data: {
              userId: match.hostId,
              amount: match.hostShare,
              type: 'credit',
              currency: 'NGN',
              status: 'SUCCESS',
              payment_method: 'versus_escrow',
              account_type: hostRefundAccount,
              transactionType: 'VERSUS_DRAW_REFUND',
              trx_ref: hostRefundRef,
              reference: hostRefundRef,
              description: `Versus match draw stake refund for challenge with @${match.opponent.username}`,
            },
          });
        }

        if (match.opponentShare > 0) {
          const oppAccount = match.opponentFundingAccount || 'checking';
          const isOppSavings = oppAccount === 'savings';
          const oppRefundAccount = isOppSavings ? 'savings' : 'checking';
          if (isOppSavings) {
            await tx.wallet.update({
              where: { userId: match.opponentId },
              data: {
                savingsBalance: { increment: match.opponentShare },
                balance: { increment: match.opponentShare },
              },
            });
          } else {
            await tx.wallet.update({
              where: { userId: match.opponentId },
              data: {
                checkingBalance: { increment: match.opponentShare },
                balance: { increment: match.opponentShare },
              },
            });
          }

          await tx.walletTransaction.create({
            data: {
              userId: match.opponentId,
              amount: match.opponentShare,
              type: 'credit',
              currency: 'NGN',
              status: 'SUCCESS',
              payment_method: 'versus_escrow',
              account_type: oppRefundAccount,
              transactionType: 'VERSUS_DRAW_REFUND',
              trx_ref: oppRefundRef,
              reference: oppRefundRef,
              description: `Versus match draw stake refund for challenge with @${match.host.username}`,
            },
          });
        }

        return tx.versusRequest.update({
          where: { id: requestId },
          data: {
            status: 'COMPLETED',
            outcome: 'DRAW',
            winnerId: null,
            jackpotWon: 0,
            payoutStatus: drawPayoutStatus,
            payoutTxRef: isAppFunded ? null : `${hostRefundRef},${oppRefundRef}`,
            hostOutcome: 'DRAW',
            opponentOutcome: 'DRAW',
            settledAt: now,
          },
          include: {
            host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
            opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          },
        });
      }
    });

    this.emitVersusEvent(finalized.hostId, finalized.opponentId, 'versus:completed', finalized);
    this.emitVersusEvent(finalized.hostId, finalized.opponentId, 'versus:updated', finalized);
    this.emitWalletUpdated(finalized.hostId, finalized.opponentId);

    try {
      await this.notificationService.versusMatchResult(finalized);
    } catch (_) {}

    return finalized;
  }

  /**
   * Get match result with unfinished opponent masking.
   */
  async getMatchResult(userId: number, requestId: number) {
    const match = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    if (!match) {
      throw new NotFoundException(`Versus match ${requestId} not found`);
    }

    if (match.hostId !== userId && match.opponentId !== userId) {
      throw new ForbiddenException('Not a participant');
    }

    const isHost = match.hostId === userId;
    const callerFinished = Boolean(isHost ? match.hostCompletedAt : match.opponentCompletedAt);
    const opponentFinished = Boolean(isHost ? match.opponentCompletedAt : match.hostCompletedAt);

    // Mask opponent metrics & answers until BOTH players have finished (prevents live cheating)
    if ((!callerFinished || !opponentFinished) && match.status !== 'COMPLETED') {
      return {
        ...match,
        ...(isHost
          ? {
              opponentScore: null,
              opponentTimeSeconds: null,
              opponentAccuracy: null,
              opponentStreak: null,
              opponentAnswers: null,
            }
          : {
              hostScore: null,
              hostTimeSeconds: null,
              hostAccuracy: null,
              hostStreak: null,
              hostAnswers: null,
            }),
      };
    }

    return match;
  }

  /**
   * Get 30-day completed matches summary (Wins, Draws, Losses).
   * Excludes non-completed, pending, cancelled, declined, or expired requests.
   */
  async get30DaysSummary(userId: number) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const completedMatches = await this.prisma.versusRequest.findMany({
      where: {
        status: 'COMPLETED',
        OR: [{ hostId: userId }, { opponentId: userId }],
        settledAt: { gte: thirtyDaysAgo },
      },
      select: {
        winnerId: true,
        outcome: true,
      },
    });

    let wins = 0;
    let draws = 0;
    let losses = 0;

    for (const m of completedMatches) {
      if (m.outcome === 'DRAW') {
        draws++;
      } else if (m.winnerId === userId) {
        wins++;
      } else {
        losses++;
      }
    }

    return { wins, draws, losses };
  }

  /**
   * Head-to-Head summary between authenticated user and a specific opponent.
   */
  async getHeadToHeadSummary(userId: number, opponentId: number) {
    const opponent = await this.prisma.user.findUnique({
      where: { id: opponentId },
      select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true },
    });

    if (!opponent) {
      throw new NotFoundException(`Opponent with ID ${opponentId} not found`);
    }

    const matches = await this.prisma.versusRequest.findMany({
      where: {
        status: 'COMPLETED',
        OR: [
          { hostId: userId, opponentId },
          { hostId: opponentId, opponentId: userId },
        ],
      },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
      orderBy: [{ settledAt: 'desc' }, { createdAt: 'desc' }],
    });

    let wins = 0;
    let draws = 0;
    let losses = 0;
    let cashWon = 0;
    let personalBest: number | null = null;
    let latestUserScore: number | null = null;

    matches.forEach((m, idx) => {
      const isHost = m.hostId === userId;
      const userScore = isHost ? m.hostScore : m.opponentScore;

      if (idx === 0) {
        latestUserScore = userScore;
      }

      if (userScore !== null && userScore !== undefined) {
        if (personalBest === null || userScore > personalBest) {
          personalBest = userScore;
        }
      }

      if (m.outcome === 'DRAW') {
        draws++;
      } else if (m.winnerId === userId) {
        wins++;
        if (m.payoutStatus === 'PAID') {
          cashWon += Number(m.jackpotWon || m.jackpot || 0);
        }
      } else {
        losses++;
      }
    });

    const isNewBest = Boolean(personalBest !== null && latestUserScore !== null && latestUserScore >= personalBest);

    return {
      opponent,
      wins,
      draws,
      losses,
      cashWon,
      personalBest,
      isNewBest,
      totalMatches: matches.length,
      matches: matches.map((m) => {
        const isHost = m.hostId === userId;
        let state: 'won' | 'lost' | 'draw' = 'lost';
        if (m.outcome === 'DRAW') state = 'draw';
        else if (m.winnerId === userId) state = 'won';

        return {
          ...m,
          userResultState: state,
        };
      }),
    };
  }

  /**
   * Get paginated completed versus history for user / admin ledger newest first.
   * Derives rematch status strictly from authoritative persistence.
   */
  async getPaginatedVersusHistory(userId: number, page = 1, limit = 20) {
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(50, Math.max(1, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;

    const where: Prisma.VersusRequestWhereInput = {
      status: 'COMPLETED',
      OR: [{ hostId: userId }, { opponentId: userId }],
    };

    const [total, matches] = await Promise.all([
      this.prisma.versusRequest.count({ where }),
      this.prisma.versusRequest.findMany({
        where,
        include: {
          host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        },
        orderBy: [{ settledAt: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limitNum,
      }),
    ]);

    const enriched = await Promise.all(
      matches.map(async (m) => {
        const isHost = m.hostId === userId;
        const opponent = isHost ? m.opponent : m.host;
        let state: 'won' | 'lost' | 'draw' = 'lost';
        if (m.outcome === 'DRAW') state = 'draw';
        else if (m.winnerId === userId) state = 'won';

        // Check if there was an earlier completed match between these two users
        const priorMatchCount = await this.prisma.versusRequest.count({
          where: {
            status: 'COMPLETED',
            id: { not: m.id },
            createdAt: { lt: m.createdAt },
            OR: [
              { hostId: m.hostId, opponentId: m.opponentId },
              { hostId: m.opponentId, opponentId: m.hostId },
            ],
          },
        });

        const isRematch = priorMatchCount > 0;
        const modeLabel = m.mode === 'SCHEDULE_H2H' ? 'Schedule H2H' : 'Live 1v1';
        const title = `@${opponent.username} 1v1${isRematch ? ' Rematch' : ''}`;

        return {
          ...m,
          userResultState: state,
          isRematch,
          modeLabel,
          title,
          opponent,
        };
      })
    );

    return {
      items: enriched,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
    };
  }

  /**
   * Get completed versus history for user / admin ledger (legacy/backward compatibility).
   */
  async getVersusHistory(userId: number) {
    const paginated = await this.getPaginatedVersusHistory(userId, 1, 50);
    return paginated.items;
  }

  async cancelRequest(userId: number, requestId: number) {
    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }

    if (request.hostId !== userId && request.opponentId !== userId) {
      throw new ForbiddenException('You are not authorized to cancel this challenge');
    }

    if (request.status === 'STARTED' || request.status === 'COMPLETED') {
      throw new BadRequestException('Cannot cancel a match that has already started or completed');
    }

    if (request.status === 'CANCELLED' || request.status === 'DECLINED' || request.status === 'EXPIRED') {
      return request;
    }

    const { request: updated } = await this.refundEscrow(requestId, 'CANCELLED');
    return updated;
  }

  async declineRequest(opponentUserId: number, requestId: number) {
    const now = new Date();
    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
      include: { opponent: true },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }

    if (request.opponentId !== opponentUserId) {
      throw new ForbiddenException('You are not authorized to decline this challenge');
    }

    if (request.status === 'STARTED' || request.status === 'COMPLETED') {
      throw new BadRequestException('Cannot decline a match that has already started or completed');
    }

    if (request.status === 'CANCELLED' || request.status === 'DECLINED' || request.status === 'EXPIRED') {
      return request;
    }

    if (request.status !== 'PENDING' && request.status !== 'ACCEPTED') {
      throw new BadRequestException(`Cannot decline request in status '${request.status}'`);
    }

    if (request.expiresAt <= now) {
      await this.refundEscrow(requestId, 'EXPIRED');
      throw new BadRequestException('This versus request has expired');
    }

    const { request: updated } = await this.refundEscrow(requestId, 'DECLINED');

    try {
      await this.notificationService.versusRequestDeclined(request.hostId, request.opponent.username);
    } catch (_) {}

    return updated;
  }

  async toggleReady(userId: number, requestId: number, dto: ToggleReadyDto) {
    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }

    if (request.hostId !== userId && request.opponentId !== userId) {
      throw new ForbiddenException('Not authorized');
    }

    if (request.status !== 'PENDING' && request.status !== 'ACCEPTED') {
      throw new BadRequestException(`Cannot change ready state for ${request.status.toLowerCase()} match`);
    }

    if (request.expiresAt <= new Date()) {
      await this.refundEscrow(requestId, 'EXPIRED');
      throw new BadRequestException('This versus request has expired');
    }

    if (userId === request.opponentId && !request.opponentFunded && dto.ready) {
      throw new BadRequestException('You must fund your contribution before marking ready');
    }

    const updated = await this.prisma.versusRequest.update({
      where: { id: requestId },
      data: {
        opponentReady: userId === request.opponentId ? dto.ready : request.opponentReady,
        hostReady: userId === request.hostId ? dto.ready : request.hostReady,
      },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    this.emitVersusEvent(request.hostId, request.opponentId, 'versus:updated', updated);
    return updated;
  }

  async getSingleRequest(userId: number, requestId: number) {
    const now = new Date();
    const request = await this.prisma.versusRequest.findUnique({
      where: { id: requestId },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(`Versus request ${requestId} not found`);
    }

    if (request.hostId !== userId && request.opponentId !== userId) {
      throw new ForbiddenException('You are not a participant in this versus match');
    }

    if ((request.status === 'PENDING' || request.status === 'ACCEPTED') && request.expiresAt <= now) {
      const { request: expired } = await this.refundEscrow(requestId, 'EXPIRED');
      return expired;
    }

    return request;
  }

  async getActiveRequests(userId: number) {
    const now = new Date();

    const pending = await this.prisma.versusRequest.findMany({
      where: {
        status: { in: ['PENDING', 'ACCEPTED'] },
        OR: [{ hostId: userId }, { opponentId: userId }],
      },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
    });

    for (const req of pending) {
      if ((req.status === 'PENDING' || req.status === 'ACCEPTED') && req.expiresAt <= now) {
        await this.refundEscrow(req.id, 'EXPIRED');
      }
    }

    return this.prisma.versusRequest.findMany({
      where: {
        OR: [{ hostId: userId }, { opponentId: userId }],
      },
      include: {
        host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  /**
   * Atomically settles an abandoned STARTED match where neither player submitted answers.
   * Transitions to EXPIRED (never COMPLETED/DRAW) so abandoned matches do not pollute
   * Participated metrics or fake 0:0 scores, while refunding player-funded stakes.
   */
  async settleAbandonedDoubleNoShow(requestId: number): Promise<boolean> {
    const now = new Date();
    const hostRefundRef = `VERSUS_NOSHOW_HOST_${Date.now()}_${randomBytes(3).toString('hex').toUpperCase()}`;
    const oppRefundRef = `VERSUS_NOSHOW_OPP_${Date.now()}_${randomBytes(3).toString('hex').toUpperCase()}`;

    const result = await this.prisma.$transaction(async (tx) => {
      const match = await tx.versusRequest.findUnique({
        where: { id: requestId },
        include: {
          host: { select: { id: true, username: true } },
          opponent: { select: { id: true, username: true } },
        },
      });

      if (!match || match.status !== 'STARTED') {
        return { settled: false, match };
      }

      const isAppFunded = this.isAppFundedMatch(match);
      const nextEscrowStatus = isAppFunded ? 'RELEASED' : 'REFUNDED';
      const nextPayoutStatus = isAppFunded ? 'NONE' : 'REFUNDED';

      if (typeof (tx.versusRequest as any).updateMany === 'function') {
        const claimed = await tx.versusRequest.updateMany({
          where: { id: requestId, status: 'STARTED', payoutStatus: 'UNPAID' },
          data: {
            status: 'EXPIRED',
            escrowStatus: nextEscrowStatus,
            payoutStatus: nextPayoutStatus,
            outcome: null,
            winnerId: null,
            jackpotWon: 0,
            settledAt: now,
          },
        });
        if (claimed.count === 0) {
          return { settled: false, match };
        }
      }

      if (!isAppFunded && match.hostShare > 0) {
        const isHostSavings = match.hostFundingAccount === 'savings';
        await tx.wallet.update({
          where: { userId: match.hostId },
          data: isHostSavings
            ? { savingsBalance: { increment: match.hostShare }, balance: { increment: match.hostShare } }
            : { checkingBalance: { increment: match.hostShare }, balance: { increment: match.hostShare } },
        });
        await tx.walletTransaction.create({
          data: {
            userId: match.hostId,
            amount: match.hostShare,
            type: 'credit',
            currency: 'NGN',
            status: 'SUCCESS',
            payment_method: 'versus_escrow',
            account_type: isHostSavings ? 'savings' : 'checking',
            transactionType: 'VERSUS_ESCROW_REFUND',
            trx_ref: hostRefundRef,
            reference: hostRefundRef,
            description: `Versus match abandoned (no-show) stake refund for challenge with @${match.opponent.username}`,
          },
        });
      }

      if (!isAppFunded && match.opponentFunded && match.opponentShare > 0) {
        const isOppSavings = (match.opponentFundingAccount || 'checking') === 'savings';
        await tx.wallet.update({
          where: { userId: match.opponentId },
          data: isOppSavings
            ? { savingsBalance: { increment: match.opponentShare }, balance: { increment: match.opponentShare } }
            : { checkingBalance: { increment: match.opponentShare }, balance: { increment: match.opponentShare } },
        });
        await tx.walletTransaction.create({
          data: {
            userId: match.opponentId,
            amount: match.opponentShare,
            type: 'credit',
            currency: 'NGN',
            status: 'SUCCESS',
            payment_method: 'versus_escrow',
            account_type: isOppSavings ? 'savings' : 'checking',
            transactionType: 'VERSUS_ESCROW_REFUND',
            trx_ref: oppRefundRef,
            reference: oppRefundRef,
            description: `Versus match abandoned (no-show) stake refund for challenge with @${match.host.username}`,
          },
        });
      }

      const updated = await tx.versusRequest.update({
        where: { id: requestId },
        data: {
          status: 'EXPIRED',
          escrowStatus: nextEscrowStatus,
          payoutStatus: nextPayoutStatus,
          payoutTxRef: isAppFunded ? null : `${hostRefundRef},${oppRefundRef}`,
          outcome: null,
          winnerId: null,
          jackpotWon: 0,
          settledAt: now,
        },
        include: {
          host: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
          opponent: { select: { id: true, username: true, profilePicture: true, firstName: true, lastName: true } },
        },
      });

      return { settled: true, match: updated };
    });

    if (result.settled && result.match) {
      this.emitVersusEvent(result.match.hostId, result.match.opponentId, 'versus:updated', result.match);
      this.emitWalletUpdated(result.match.hostId, result.match.opponentId);
    }

    return result.settled;
  }

  async sweepExpiredRequests() {
    const now = new Date();
    const expiredList = await this.prisma.versusRequest.findMany({
      where: {
        status: { in: ['PENDING', 'ACCEPTED'] },
        expiresAt: { lte: now },
      },
      orderBy: { expiresAt: 'asc' },
      include: {
        host: { select: { id: true, username: true } },
        opponent: { select: { id: true, username: true } },
      },
      take: 100,
    });

    let count = 0;
    for (const req of expiredList) {
      try {
        const { refunded } = await this.refundEscrow(req.id, 'EXPIRED');
        if (refunded) {
          count++;
        }
      } catch (err: any) {
        this.logger.error(`Error refunding expired versus request ${req.id}: ${err.message}`);
      }
    }

    // Sweep abandoned STARTED matches (past durationMinutes + 5min grace period) so escrow never stays locked forever
    const abandonedCutoff = new Date(now.getTime() - 6 * 60 * 1000);
    const startedCandidates = await this.prisma.versusRequest.findMany({
      where: {
        status: 'STARTED',
        startedAt: { lte: abandonedCutoff },
      },
      orderBy: { startedAt: 'asc' },
      take: 50,
    });

    for (const match of startedCandidates) {
      try {
        const durationMs = Math.max(1, match.durationMinutes || 5) * 60 * 1000;
        const graceMs = 5 * 60 * 1000;
        if (!match.startedAt || match.startedAt.getTime() + durationMs + graceMs > now.getTime()) {
          continue;
        }

        const hostDone = Boolean(match.hostCompletedAt);
        const oppDone = Boolean(match.opponentCompletedAt);
        const isAppFunded = this.isAppFundedMatch(match);

        if (hostDone && !oppDone) {
          const hostAnswers = Array.isArray((match as any).hostAnswers) ? (match as any).hostAnswers : [];
          const hostEngaged =
            hostAnswers.length > 0 ||
            Number(match.hostScore || 0) > 0 ||
            Number(match.hostTimeSeconds || 0) > 0;
          if (isAppFunded && !hostEngaged) {
            const settled = await this.settleAbandonedDoubleNoShow(match.id);
            if (settled) count++;
          } else {
            await this.finalizeMatchAndPayout(match.id, { forfeitWinner: 'HOST' });
            count++;
          }
        } else if (!hostDone && oppDone) {
          const oppAnswers = Array.isArray((match as any).opponentAnswers) ? (match as any).opponentAnswers : [];
          const oppEngaged =
            oppAnswers.length > 0 ||
            Number(match.opponentScore || 0) > 0 ||
            Number(match.opponentTimeSeconds || 0) > 0;
          if (isAppFunded && !oppEngaged) {
            const settled = await this.settleAbandonedDoubleNoShow(match.id);
            if (settled) count++;
          } else {
            await this.finalizeMatchAndPayout(match.id, { forfeitWinner: 'OPPONENT' });
            count++;
          }
        } else if (!hostDone && !oppDone) {
          // Neither player submitted — settle as EXPIRED (not COMPLETED/DRAW) and refund player stakes
          const settled = await this.settleAbandonedDoubleNoShow(match.id);
          if (settled) count++;
        }
      } catch (err: any) {
        this.logger.error(`Error settling abandoned versus match ${match.id}: ${err.message}`);
      }
    }

    if (count > 0) {
      this.logger.log(`Versus expiry sweep: settled/refunded ${count} requests.`);
    }

    return count;
  }

  /* ==========================================================================
     Admin Endpoints: Ledger, Summary, and Player Questions
     ========================================================================== */

  /**
   * Helper to format score, elapsed time, and accuracy.
   * e.g. "4/25 · 1:19 · 84%" or "—" if not completed.
   */
  private formatStatsMetric(
    score: number | null | undefined,
    timeSeconds: number | null | undefined,
    accuracy: number | null | undefined,
    questionsCount: number,
  ): string {
    if (score === null || score === undefined) return '—';
    const total = questionsCount || 5;
    const mins = Math.floor((timeSeconds || 0) / 60);
    const secs = Math.floor((timeSeconds || 0) % 60);
    const timeStr = `${mins}:${secs < 10 ? '0' : ''}${secs}`;
    const accStr = accuracy !== null && accuracy !== undefined ? `${Math.round(accuracy)}%` : '0%';
    return `${score}/${total} · ${timeStr} · ${accStr}`;
  }

  /**
   * Helper to format timestamps e.g. "9/12/26 10:50" or "—".
   */
  private formatLedgerDate(d: Date | string | null | undefined): string {
    if (!d) return '—';
    const date = new Date(d);
    if (isNaN(date.getTime())) return '—';
    const day = date.getDate();
    const month = date.getMonth() + 1;
    const year = String(date.getFullYear()).slice(-2);
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${day}/${month}/${year} ${hours}:${minutes}`;
  }

  private buildAdminModeWhere(filter?: string): {
    jackpotWhere: Prisma.VersusRequestWhereInput;
    scheduleWhere: Prisma.VersusRequestWhereInput;
    liveWhere: Prisma.VersusRequestWhereInput;
    selectedWhere: Prisma.VersusRequestWhereInput;
  } {
    const scheduleModes = ['SCHEDULE_H2H', 'Schedule H2H', 'schedule', 'Schedule', 'H2H'];
    const jackpotModes = ['JACKPOT_1V1', 'Jackpot 1v1', 'JACKPOT', 'jackpot'];

    const jackpotWhere: Prisma.VersusRequestWhereInput = {
      OR: [
        { isAppFunded: true },
        { mode: { in: jackpotModes } },
        { hostShare: 0, opponentShare: 0 },
      ],
    };

    const scheduleWhere: Prisma.VersusRequestWhereInput = {
      AND: [
        { NOT: jackpotWhere },
        { mode: { in: scheduleModes } },
      ],
    };

    const liveWhere: Prisma.VersusRequestWhereInput = {
      AND: [
        { NOT: jackpotWhere },
        { mode: { notIn: scheduleModes } },
      ],
    };

    const normalizedFilter = String(filter || 'all').trim().toLowerCase();
    let selectedWhere: Prisma.VersusRequestWhereInput = {};
    if (normalizedFilter === 'jackpot') {
      selectedWhere = jackpotWhere;
    } else if (normalizedFilter === 'schedule') {
      selectedWhere = scheduleWhere;
    } else if (normalizedFilter === 'live') {
      selectedWhere = liveWhere;
    }

    return { jackpotWhere, scheduleWhere, liveWhere, selectedWhere };
  }

  /**
   * Matches where at least one player genuinely participated:
   * COMPLETED and NOT a legacy 0:0 double-no-show draw.
   */
  private buildParticipatedWhere(): Prisma.VersusRequestWhereInput {
    return {
      status: 'COMPLETED',
      NOT: {
        AND: [
          { outcome: 'DRAW' },
          { hostScore: 0 },
          { opponentScore: 0 },
          { hostAccuracy: 0 },
          { opponentAccuracy: 0 },
        ],
      },
    };
  }

  /**
   * Global summary metrics for Admin Versus cards.
   * Mutually exclusive invariant: totalLive1v1 + totalScheduleH2H + totalJackpot === totalVersus.
   * Payout totals are scoped strictly per mode so player-funded Live/Schedule payouts
   * are never conflated with app-funded Jackpot payouts.
   */
  async getAdminVersusSummary() {
    const { jackpotWhere, scheduleWhere, liveWhere } = this.buildAdminModeWhere();
    const paidWinnerWhere: Prisma.VersusRequestWhereInput = {
      status: 'COMPLETED',
      payoutStatus: 'PAID',
      outcome: { in: ['HOST_WON', 'OPPONENT_WON'] },
    };

    const [
      totalVersus,
      totalScheduleH2H,
      totalJackpot,
      totalParticipated,
      livePaidAgg,
      schedulePaidAgg,
      jackpotPaidAgg,
    ] = await Promise.all([
      this.prisma.versusRequest.count(),
      this.prisma.versusRequest.count({ where: scheduleWhere }),
      this.prisma.versusRequest.count({ where: jackpotWhere }),
      this.prisma.versusRequest.count({ where: this.buildParticipatedWhere() }),
      this.prisma.versusRequest.aggregate({
        _sum: { jackpotWon: true },
        where: { AND: [liveWhere, paidWinnerWhere] },
      }),
      this.prisma.versusRequest.aggregate({
        _sum: { jackpotWon: true },
        where: { AND: [scheduleWhere, paidWinnerWhere] },
      }),
      this.prisma.versusRequest.aggregate({
        _sum: { jackpotWon: true },
        where: { AND: [jackpotWhere, paidWinnerWhere] },
      }),
    ]);

    const totalLive1v1 = Math.max(0, totalVersus - totalScheduleH2H - totalJackpot);
    const livePaidOut = Number(livePaidAgg?._sum?.jackpotWon || 0);
    const schedulePaidOut = Number(schedulePaidAgg?._sum?.jackpotWon || 0);
    const jackpotPaidOut = Number(jackpotPaidAgg?._sum?.jackpotWon || 0);
    const totalJackpotsWon = jackpotPaidOut;
    const formattedTotalJackpotsWon = `NGN ${jackpotPaidOut.toLocaleString()}`;

    return {
      totalVersus,
      totalLive1v1,
      totalScheduleH2H,
      totalJackpot,
      totalParticipated: Number(totalParticipated || 0),
      livePaidOut,
      schedulePaidOut,
      jackpotPaidOut,
      totalJackpotsWon,
      formattedTotalJackpotsWon,
    };
  }

  /**
   * Paginated Versus Ledger for Admin Quiz page.
   * Stable newest-first ordering (createdAt desc) with server-side mode, player, and participation filtering.
   */
  async getAdminVersusLedger(
    page = 1,
    limit = 10,
    filter?: string,
    playerId?: number,
    participatedOnly = false,
  ) {
    const validPage = Math.max(1, Number(page) || 1);
    const validLimit = Math.min(100, Math.max(1, Number(limit) || 10));
    const skip = (validPage - 1) * validLimit;
    const { selectedWhere } = this.buildAdminModeWhere(filter);
    const hasPlayerFilter = typeof playerId === 'number' && Number.isFinite(playerId) && playerId > 0;
    const andClauses: Prisma.VersusRequestWhereInput[] = [selectedWhere];
    if (hasPlayerFilter) {
      andClauses.push({ OR: [{ hostId: playerId }, { opponentId: playerId }] });
    }
    if (participatedOnly) {
      andClauses.push(this.buildParticipatedWhere());
    }
    const ledgerWhere: Prisma.VersusRequestWhereInput =
      andClauses.length > 1 ? { AND: andClauses } : selectedWhere;

    const [total, records, summary] = await Promise.all([
      this.prisma.versusRequest.count({ where: ledgerWhere }),
      this.prisma.versusRequest.findMany({
        where: ledgerWhere,
        skip,
        take: validLimit,
        orderBy: { createdAt: 'desc' },
        include: {
          host: { select: { id: true, username: true } },
          opponent: { select: { id: true, username: true } },
        },
      }),
      this.getAdminVersusSummary(),
    ]);

    const items = records.map((r) => {
      const isCompleted = r.status === 'COMPLETED';
      const isCancelled = ['CANCELLED', 'DECLINED', 'EXPIRED'].includes(r.status);
      const isDraw = r.outcome === 'DRAW';
      const isAppFunded = this.isAppFundedMatch(r);

      // Badges: W/L/D only for finalized outcomes
      let hostOutcome: 'W' | 'L' | 'D' | null = null;
      let guestOutcome: 'W' | 'L' | 'D' | null = null;
      if (isCompleted) {
        if (isDraw) {
          hostOutcome = 'D';
          guestOutcome = 'D';
        } else if (r.winnerId === r.hostId || r.outcome === 'HOST_WON') {
          hostOutcome = 'W';
          guestOutcome = 'L';
        } else {
          hostOutcome = 'L';
          guestOutcome = 'W';
        }
      }

      // Versus Status: exactly Completed, Pending, or Cancelled
      const versusStatus: 'Completed' | 'Pending' | 'Cancelled' = isCompleted
        ? 'Completed'
        : isCancelled
        ? 'Cancelled'
        : 'Pending';

      // Payout Display: trust persisted settlement state; never mask UNPAID as Paid
      // and never label zero-stake app-funded draws/cancellations as Refunded.
      let jackpotPaymentStatus: 'Paid' | 'Unpaid' | 'Refunded' = 'Unpaid';
      if (r.payoutStatus === 'PAID') {
        jackpotPaymentStatus = 'Paid';
      } else if (!isAppFunded && (r.payoutStatus === 'REFUNDED' || isDraw || isCancelled)) {
        jackpotPaymentStatus = 'Refunded';
      }

      // Amount Won: only completed non-draw matches have won a payout
      const jackpotAmount = (isCompleted && !isDraw)
        ? Number(r.jackpotWon || 0)
        : 0;
      const jackpotWonAmount = `NGN ${jackpotAmount.toLocaleString()}`;

      // Mode: distinct first-class labels ('Jackpot 1v1', 'Schedule H2H', 'Live 1v1')
      const formattedMode = this.formatModeLabel(r);

      // Format time spent e.g. 192s -> "3m12s"
      const formatTimeSpent = (secs: number | null | undefined) => {
        if (secs == null || isNaN(secs)) return null;
        const total = Math.round(secs);
        const mins = Math.floor(total / 60);
        const s = total % 60;
        return mins > 0 ? `${mins}m${s}s` : `${s}s`;
      };

      const scoreDisplay = r.hostScore != null && r.opponentScore != null
        ? `${r.hostScore} vs. ${r.opponentScore}`
        : '—';

      const accuracyDisplay = r.hostAccuracy != null && r.opponentAccuracy != null
        ? `${Math.round(r.hostAccuracy)}% vs. ${Math.round(r.opponentAccuracy)}%`
        : '—';

      const hostTimeStr = formatTimeSpent(r.hostTimeSeconds);
      const oppTimeStr = formatTimeSpent(r.opponentTimeSeconds);
      const timeSpentDisplay = hostTimeStr && oppTimeStr
        ? `${hostTimeStr} vs. ${oppTimeStr}`
        : '—';

      const actualQuestions = Array.isArray(r.questions) ? r.questions : [];
      const hostAnswers = Array.isArray(r.hostAnswers) ? r.hostAnswers : [];
      const oppAnswers = Array.isArray(r.opponentAnswers) ? r.opponentAnswers : [];
      const answeredCount = Math.max(hostAnswers.length, oppAnswers.length);
      const computedQuestionCount =
        actualQuestions.length > 0
          ? actualQuestions.length
          : r.questionsCount && r.questionsCount > 0
            ? r.questionsCount
            : answeredCount > 0
              ? answeredCount
              : 5;

      const startTimestamp = r.startedAt || (r.status !== 'PENDING' ? r.createdAt : null);
      const endTimestamp = r.settledAt || null;

      const isForfeit =
        isCompleted &&
        !isDraw &&
        ((r.hostCompletedAt != null && r.opponentCompletedAt == null) ||
          (r.hostCompletedAt == null && r.opponentCompletedAt != null) ||
          (r.hostScore != null && r.opponentScore == null) ||
          (r.hostScore == null && r.opponentScore != null));

      return {
        id: String(r.id),
        hostId: r.hostId,
        hostUsername: r.host?.username || `user_${r.hostId}`,
        hostOutcome,
        guestId: r.opponentId,
        guestUsername: r.opponent?.username || `user_${r.opponentId}`,
        guestOutcome,
        isForfeit,
        questionCount: computedQuestionCount,
        score: scoreDisplay,
        accuracy: accuracyDisplay,
        timeSpent: timeSpentDisplay,
        hostScore: r.hostScore,
        guestScore: r.opponentScore,
        hostAccuracy: r.hostAccuracy,
        guestAccuracy: r.opponentAccuracy,
        hostTimeSeconds: r.hostTimeSeconds,
        guestTimeSeconds: r.opponentTimeSeconds,
        hostStats: this.formatStatsMetric(r.hostScore, r.hostTimeSeconds, r.hostAccuracy, computedQuestionCount),
        guestStats: this.formatStatsMetric(r.opponentScore, r.opponentTimeSeconds, r.opponentAccuracy, computedQuestionCount),
        language: r.language || 'Yoruba',
        subject: r.subject || 'General',
        testLevel: r.level || 'Basic',
        mode: formattedMode,
        isAppFunded,
        jackpotCampaignId: (r as any).jackpotCampaignId ?? null,
        hostShare: Number(r.hostShare || 0),
        opponentShare: Number(r.opponentShare || 0),
        startDate: this.formatLedgerDate(startTimestamp),
        endDate: this.formatLedgerDate(endTimestamp),
        startedAt: startTimestamp ? new Date(startTimestamp).toISOString() : null,
        endedAt: endTimestamp ? new Date(endTimestamp).toISOString() : null,
        jackpotWonAmount,
        jackpotPaymentStatus,
        versusStatus,
      };
    });

    return {
      items,
      total,
      page: validPage,
      limit: validLimit,
      totalPages: Math.ceil(total / validLimit) || 1,
      summary,
    };
  }

  /**
   * Retrieve answered questions for a participant in a Versus match.
   * Verifies participant access and returns question text, selected answer,
   * correctness, and correct answer when wrong. Excludes per-question time.
   */
  async getAdminPlayerQuestions(versusId: number, playerId: number) {
    const request = await this.prisma.versusRequest.findUnique({
      where: { id: versusId },
      include: {
        host: { select: { id: true, username: true } },
        opponent: { select: { id: true, username: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(`Versus match ${versusId} not found`);
    }

    if (request.hostId !== playerId && request.opponentId !== playerId) {
      throw new ForbiddenException(`Player ${playerId} is not a participant in versus match ${versusId}`);
    }

    const isHost = request.hostId === playerId;
    let answers: any[] = Array.isArray((request as any).hostAnswers) && isHost
      ? (request as any).hostAnswers
      : Array.isArray((request as any).opponentAnswers) && !isHost
      ? (request as any).opponentAnswers
      : [];

    let questions: any[] = Array.isArray((request as any).questions) ? (request as any).questions : [];

    // Fallback: search OngoingQuiz for this participant if answers were not stored directly on VersusRequest
    if (answers.length === 0) {
      const ongoing = await this.prisma.ongoingQuiz.findFirst({
        where: {
          userId: playerId,
          ...(request.language ? { testQuiz: request.language.toLowerCase() } : {}),
        },
        orderBy: { createdAt: 'desc' },
      });

      if (ongoing) {
        if (Array.isArray(ongoing.answers) && (ongoing.answers as any[]).length > 0) {
          answers = ongoing.answers as any[];
        }
        if (Array.isArray(ongoing.questions) && (ongoing.questions as any[]).length > 0) {
          questions = ongoing.questions as any[];
        }
      }
    }

    const questionsMap = new Map<string, any>();
    questions.forEach((q: any) => {
      if (q && q.id) questionsMap.set(String(q.id), q);
    });

    const targetCount = answers.length > 0 ? answers.length : (questions.length > 0 && questions.length <= 5 ? questions.length : 5);
    const slicedQuestions = questions.slice(0, targetCount);
    const sourceList = answers.length > 0 ? answers : slicedQuestions;
    const formattedQuestions = sourceList.map((item: any, index: number) => {
      const isAnswerItem = answers.length > 0;
      const ansObj = isAnswerItem ? item : null;
      const qObj = isAnswerItem
        ? (item.quizId ? questionsMap.get(String(item.quizId)) : questions[index])
        : item;

      const questionText = ansObj?.questionText || qObj?.question || qObj?.text || `Question ${index + 1}`;
      const selectedAnswer = ansObj?.selectedAnswer || '—';
      const isCorrect = ansObj ? Boolean(ansObj.isCorrect) : false;
      const correctAnswer = qObj?.answer || qObj?.correctAnswer || undefined;

      return {
        questionId: ansObj?.quizId || qObj?.id || String(index + 1),
        order: index + 1,
        questionText,
        selectedAnswer,
        isCorrect,
        ...((!isCorrect && correctAnswer) ? { correctAnswer } : {}),
      };
    });

    return {
      versusId,
      playerId,
      username: isHost ? request.host.username : request.opponent.username,
      totalQuestions: formattedQuestions.length,
      questions: formattedQuestions,
    };
  }
}
