import { HttpService } from '@nestjs/axios';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, InternalServerErrorException, Logger, NotFoundException, Inject, forwardRef } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { JsonArray } from '@prisma/client/runtime/client';
import { firstValueFrom } from 'rxjs';
import { EarningStatus } from '../common/enums/task.enum';
import { QuizQuestion, UserAnswer } from '../common/utils/types';
import { getAccuracyBonus, getSpeedBonus, getStreakBonus, formatSecondsToMMSS } from '../common/utils/utils';
import { PointsConversionUtil } from '../common/utils/points-conversion.util';
import { prisma } from '../prisma/prisma';
import { UserService } from '../user/user.service';
import { WalletService } from '../wallet/wallet.service';
import { NotificationService } from '../notification/notification.service';
import { TaskService } from '../tasks/tasks.service';
import { ExchangeRateService } from '../common/services/exchange-rate.service';

import {
  CreateLiveQuizDto,
  CreateQuizCategoryDto,
  CreateQuizDto,
  GetQuizWithPreferencesDto,
  RecordAnswerDto,
  startRandomQuiz,
  SubmitQuizDto,
  UpdateLiveAnswerDto,
} from './quiz.dto';
import { QuestionAddedEvent } from './quiz.events';

export type LeaderboardTimeRange = 'today' | 'weekly' | 'monthly' | 'all';
export type LeaderboardView = 'leaderboard' | 'my-invitees' | 'my-score';

export function normalizeLeaderboardTimeRange(
  value?: string,
): LeaderboardTimeRange {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();

  if (normalized === 'today') return 'today';
  if (normalized === 'weekly' || normalized === 'week') return 'weekly';
  if (normalized === 'monthly' || normalized === 'month') return 'monthly';
  return 'all';
}

export function normalizeLeaderboardView(value?: string): LeaderboardView {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');

  if (
    normalized === 'my-invitees' ||
    normalized === 'invitees' ||
    normalized === 'my-invites'
  ) {
    return 'my-invitees';
  }

  if (
    normalized === 'my-score' ||
    normalized === 'my-scores' ||
    normalized === 'my-stats' ||
    normalized === 'myscore' ||
    normalized === 'my'
  ) {
    return 'my-score';
  }

  return 'leaderboard';
}

export function getLeaderboardDateFilter(
  timeRange: LeaderboardTimeRange,
  now: Date = new Date(),
): { gte?: Date } {
  if (timeRange === 'today') {
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    return { gte: startOfDay };
  }

  if (timeRange === 'weekly') {
    const startOfWeek = new Date(now);
    startOfWeek.setHours(0, 0, 0, 0);
    startOfWeek.setDate(startOfWeek.getDate() - 7);
    return { gte: startOfWeek };
  }

  if (timeRange === 'monthly') {
    const startOfMonth = new Date(now);
    startOfMonth.setHours(0, 0, 0, 0);
    startOfMonth.setDate(startOfMonth.getDate() - 30);
    return { gte: startOfMonth };
  }

  return {};
}

export function calculateLeaderboardAccuracy(
  rows: Array<{ selectedAnswer?: string | null; correctAnswer?: string | null }>,
): number | null {
  const comparableRows = rows.filter(
    (row) =>
      typeof row?.selectedAnswer === 'string' &&
      row.selectedAnswer.trim().length > 0 &&
      typeof row?.correctAnswer === 'string' &&
      row.correctAnswer.trim().length > 0,
  );

  if (!comparableRows.length) return null;

  const correctCount = comparableRows.filter(
    (row) => row.selectedAnswer === row.correctAnswer,
  ).length;

  return Math.round((correctCount / comparableRows.length) * 100);
}

export function addLeaderboardUsersWithoutActivity(
  leaderboard: Array<Record<string, any>>,
  users: Array<{ id: number; username: string | null }>,
): Array<Record<string, any>> {
  const activeUserIds = new Set(leaderboard.map((entry) => String(entry.userId)));
  const inactiveEntries = users
    .filter((user) => !activeUserIds.has(String(user.id)))
    .map((user) => ({
      userId: String(user.id),
      username: user.username,
      submittedAt: null,
      totalScore: null,
      totalEarning: 0,
      totalQuestions: null,
      accuracy: null,
      correctAnswers: null,
      attemptedAnswers: null,
      quizTimeSeconds: null,
      quizTime: null,
      testLevel: null,
      createdAt: null,
      rows: [],
      score: null,
      time: null,
      reward: 0,
      position: null,
    }));

  return [...leaderboard, ...inactiveEntries];
}

export function sortLeaderboardByPosition<T extends { position?: number | null }>(
  entries: T[],
): T[] {
  return [...entries].sort((left, right) => {
    const leftPosition = left.position ?? Number.POSITIVE_INFINITY;
    const rightPosition = right.position ?? Number.POSITIVE_INFINITY;
    return leftPosition - rightPosition;
  });
}

export function rankLeaderboardUsers(
  users: Array<{
    userId: string;
    averageScore: number;
    averageQuizTimeSeconds: number | null;
  }>,
): Array<{ userId: string; position: number }> {
  const sortedUsers = [...users].sort((left, right) => {
    const scoreDifference = right.averageScore - left.averageScore;
    if (scoreDifference !== 0) return scoreDifference;

    const leftTime = left.averageQuizTimeSeconds ?? Number.POSITIVE_INFINITY;
    const rightTime = right.averageQuizTimeSeconds ?? Number.POSITIVE_INFINITY;
    const timeDifference = leftTime - rightTime;
    if (timeDifference !== 0) return timeDifference;

    return left.userId.localeCompare(right.userId);
  });

  let position = 0;
  return sortedUsers.map((user, index) => {
    const previous = sortedUsers[index - 1];
    if (
      !previous ||
      previous.averageScore !== user.averageScore ||
      previous.averageQuizTimeSeconds !== user.averageQuizTimeSeconds
    ) {
      position = index + 1;
    }
    return { userId: user.userId, position };
  });
}

function getLeaderboardQuizTimeSeconds(entry: {
  quizTimeSeconds?: number | null;
  quizTime?: string | null;
}): number | null {
  if (typeof entry.quizTimeSeconds === 'number' && Number.isFinite(entry.quizTimeSeconds)) {
    return entry.quizTimeSeconds;
  }

  const value = entry.quizTime?.trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);

  const parts = value.split(':').map(Number);
  if (parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

export function addLeaderboardInviteeFlags(
  leaderboard: Array<Record<string, any>>,
  inviteeIds: Iterable<number | string>,
): Array<Record<string, any>> {
  const inviteeIdSet = new Set(Array.from(inviteeIds, String));
  return leaderboard.map((entry) => ({
    ...entry,
    isInvitee: inviteeIdSet.has(String(entry.userId)),
  }));
}

export function formatDurationWindow(
  start?: Date | string | null,
  end?: Date | string | null,
): string {
  if (!start || !end) return '15m';
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return '15m';

  const diffSec = Math.max(1, Math.round(Math.abs(endMs - startMs) / 1000));
  const hours = Math.floor(diffSec / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

export function buildLeaderboardEntryFromCompletedQuiz(
  quiz: Record<string, any>,
  leaderboardRows: Array<{
    selectedAnswer?: string | null;
    correctAnswer?: string | null;
    earning?: number | null;
  }> = [],
) {
  const totalPoints = calculateCompletedQuizTotalPoints(quiz);
  return {
    userId: String(quiz.userId),
    submittedAt: quiz.completedAt ?? quiz.createdAt,
    totalScore: quiz.correctAnswers,
    totalEarning: totalPoints ?? 0,
    totalPoints,
    reward: totalPoints ?? 0,
    earning: totalPoints ?? 0,
    amountInNaira: quiz.totalEarninginNaira ?? null,
    totalQuestions: quiz.totalQuestions,
    accuracy: calculateCompletedQuizAccuracy(quiz, leaderboardRows),
    correctAnswers: quiz.correctAnswers,
    attemptedAnswers: quiz.attemptedAnswers,
    quizTimeSeconds: quiz.quizTimeSeconds ?? null,
    quizTime: quiz.quizTime,
    testLevel: quiz.testLevel,
    createdAt: quiz.createdAt,
    rows: [],
  };
}

function calculateCompletedQuizTotalPoints(quiz: Record<string, any>): number | null {
  if (!quiz) return null;
  const base = typeof quiz.baseScore === 'number' ? quiz.baseScore : (Number(quiz.baseScore) || 0);
  const streak = typeof quiz.streakMultiplier === 'number' ? quiz.streakMultiplier : (Number(quiz.streakMultiplier) || 0);
  const accuracy = typeof quiz.accuracyBonus === 'number' ? quiz.accuracyBonus : (Number(quiz.accuracyBonus) || 0);
  const speed = typeof quiz.speedBonus === 'number' ? quiz.speedBonus : (Number(quiz.speedBonus) || 0);
  const ads = typeof quiz.adBonuses === 'number' ? quiz.adBonuses : (Number(quiz.adBonuses) || 0);

  const total = base + streak + accuracy + speed + ads;
  if (total > 0) return total;
  if (quiz.baseScore != null || quiz.streakMultiplier != null) return total;
  return null;
}

export function calculatePointsAmountInNaira(
  points: number | null,
  pointsToNairaRate: number,
): number | null {
  if (
    points === null ||
    !Number.isFinite(points) ||
    !Number.isFinite(pointsToNairaRate) ||
    pointsToNairaRate <= 0
  ) {
    return null;
  }

  return points / pointsToNairaRate;
}

export function calculateCompletedQuizAccuracy(
  quiz: Record<string, any>,
  leaderboardRows: Array<{
    selectedAnswer?: string | null;
    correctAnswer?: string | null;
    earning?: number | null;
  }> = [],
): number | null {
  const answers = Array.isArray(quiz.answers) ? quiz.answers : [];
  const gradedAnswers = answers.filter(
    (answer): answer is Record<string, unknown> =>
      typeof answer === 'object' && answer !== null && !Array.isArray(answer),
  );
  const hasStoredGrading = gradedAnswers.some(
    (answer) =>
      typeof answer.isCorrect === 'boolean' ||
      (typeof answer.selectedAnswer === 'string' &&
        typeof answer.correctAnswer === 'string'),
  );

  if (hasStoredGrading && quiz.totalQuestions > 0) {
    const correctAnswers = gradedAnswers.filter((answer) => {
      if (typeof answer.isCorrect === 'boolean') return answer.isCorrect;
      return (
        typeof answer.selectedAnswer === 'string' &&
        typeof answer.correctAnswer === 'string' &&
        answer.selectedAnswer === answer.correctAnswer
      );
    }).length;

    return Math.round((correctAnswers / quiz.totalQuestions) * 100);
  }

  if (leaderboardRows.length > 0 && quiz.totalQuestions > 0) {
    const correctAnswers = leaderboardRows.filter(
      (row) =>
        (typeof row.earning === 'number' && row.earning > 0) ||
        (typeof row.selectedAnswer === 'string' &&
          typeof row.correctAnswer === 'string' &&
          row.selectedAnswer === row.correctAnswer),
    ).length;

    return Math.round((correctAnswers / quiz.totalQuestions) * 100);
  }

  if (typeof quiz.correctAnswers === 'number' && quiz.totalQuestions > 0) {
    return Math.round((quiz.correctAnswers / quiz.totalQuestions) * 100);
  }

  return typeof quiz.accuracyPercent === 'number' ? quiz.accuracyPercent : null;
}

export function buildLiveQuizLeaderboardRows(
  leaderboardEntries: any[],
  ongoingQuizzes: any[],
) {
  const participantMap = new Map<string, Set<string>>();

  ongoingQuizzes.forEach((attempt) => {
    (attempt.quizIds ?? []).forEach((quizId: string) => {
      if (!quizId) return;
      if (!participantMap.has(quizId)) {
        participantMap.set(quizId, new Set());
      }
      participantMap.get(quizId)?.add(attempt.userId);
    });
  });

  const entriesByQuizId = new Map<string, typeof leaderboardEntries>();
  leaderboardEntries.forEach((entry) => {
    const existing = entriesByQuizId.get(entry.quizId) ?? [];
    existing.push(entry);
    entriesByQuizId.set(entry.quizId, existing);
  });

  const quizIds = new Set<string>([
    ...Array.from(entriesByQuizId.keys()),
    ...Array.from(participantMap.keys()),
  ]);

  let totalRewardDistributed = 0;

  const leaderboard = Array.from(quizIds).map((quizId) => {
    const quizEntries = entriesByQuizId.get(quizId) ?? [];
    const sortedEntries = [...quizEntries].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    const latestEntry = sortedEntries[0] ?? null;

    const winners = [
      ...new Set(
        quizEntries
          .filter((entry) => entry.isWinner)
          .map((entry) => entry.userId),
      ),
    ];

    totalRewardDistributed += quizEntries.reduce(
      (sum, entry) => sum + Number(entry.unitPrize || 0),
      0,
    );

    const recordedParticipants = quizEntries.reduce(
      (max, entry) => Math.max(max, Number(entry.participants || 0)),
      0,
    );

    return {
      quizDate: latestEntry?.quizDate ?? null,
      quizId,
      question: latestEntry?.question ?? '',
      answer: latestEntry?.answer ?? null,
      participants:
        participantMap.get(quizId)?.size || recordedParticipants || 0,
      quizWinners: winners,
      reward: latestEntry?.rewardType ?? null,
      status: latestEntry?.rewardStatus ?? 'NONE',
    };
  });

  const totalParticipants = leaderboard.reduce(
    (sum, quiz) => sum + (quiz.participants || 0),
    0,
  );

  return {
    totalQuizzes: leaderboard.length,
    totalParticipants,
    totalRewardDistributed,
    leaderboard,
  };
}

@Injectable()
export class QuizService {
  private readonly logger = new Logger(QuizService.name);
  private baseUrl = `${process.env.GO_ENDPOINT}/v1/quiz`;
  private liveQuizGoBaseUrl = `${process.env.GO_ENDPOINT}/v2/quiz`;
  // private trackerBaseUrl = `${process.env.GO_ENDPOINT}/v1`;

  constructor(
    private readonly httpService: HttpService,
    private readonly walletService: WalletService,
    private readonly eventEmitter: EventEmitter2,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly pointsConversionUtil: PointsConversionUtil,
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService,
    @Inject(forwardRef(() => TaskService))
    private readonly taskService: TaskService,
    private readonly notificationService: NotificationService,
  ) {
    this.httpService.axiosRef.interceptors.request.use((config) => {
      const goEndpoint = process.env.GO_ENDPOINT?.trim();
      const internalKey = this.configService.get<string>('INTERNAL_SERVICE_KEY')?.trim();
      if (
        goEndpoint &&
        internalKey &&
        typeof config.url === 'string' &&
        config.url.startsWith(goEndpoint)
      ) {
        if (typeof config.headers?.set === 'function') {
          config.headers.set('x-internal-service-key', internalKey);
        } else {
          (config.headers as Record<string, string>)['x-internal-service-key'] = internalKey;
        }
      }
      return config;
    });
  }

  async getPointsConversionRate(category?: 'quiz' | 'ads') {
    if (category) {
      return this.pointsConversionUtil.getConversionRateDetails(category);
    }
    return this.pointsConversionUtil.getAllConversionRatesDetails();
  }

  /** Service auth headers for server-to-server calls to the Go quiz API. */
  private getGoServiceAuthHeaders(): Record<string, string> {
    const internalKey = this.configService
      .get<string>('INTERNAL_SERVICE_KEY')
      ?.trim();
    if (internalKey) {
      return { 'x-internal-service-key': internalKey };
    }
    return {};
  }

  private getLagosNow(): Date {
    return new Date(
      new Date().toLocaleString('en-US', {
        timeZone: 'Africa/Lagos',
      }),
    );
  }

  private toDate(value: unknown): Date | null {
    if (!value) return null;
    const parsed = new Date(String(value));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private rethrowGoProxyError(error: any, fallback: string): never {
    const status = error?.response?.status;
    const message =
      error?.response?.data?.error?.message ||
      error?.response?.data?.message ||
      error?.response?.data?.error ||
      error?.message ||
      fallback;

    if (status === HttpStatus.FORBIDDEN) {
      throw new ForbiddenException(message);
    }
    if (status === HttpStatus.NOT_FOUND) {
      throw new NotFoundException(message);
    }
    if (status === HttpStatus.BAD_REQUEST) {
      throw new BadRequestException(message);
    }

    throw new HttpException(message, status || HttpStatus.INTERNAL_SERVER_ERROR);
  }

  private normalizeText(value: unknown): string {
    return String(value ?? '').trim().toLowerCase();
  }

  private extractSelectedAnswer(
    answers: any[],
    quizId: string,
  ): { selectedAnswer: string; submittedAt: Date } | null {
    if (!Array.isArray(answers)) return null;
    const row = answers.find((item) => String(item?.quizId) === String(quizId));
    if (!row?.selectedAnswer) return null;

    const submittedAt =
      this.toDate(row.submittedAt) ||
      this.toDate(row.answeredAt) ||
      this.getLagosNow();

    return {
      selectedAnswer: String(row.selectedAnswer),
      submittedAt,
    };
  }

  public parseQuizTimeToSeconds(value?: string | number | null): number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.max(0, Math.floor(value));
    }

    const raw = String(value ?? '').trim();
    if (!raw) {
      return 0;
    }

    if (/^\d+$/.test(raw)) {
      return Number(raw);
    }

    const parts = raw.split(':').map((part) => Number(part.trim()));
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      return Math.max(0, parts[0] * 60 + parts[1]);
    }

    return 0;
  }

  private parseLiveQuizPayload(response: any) {
    const payload = response?.data?.data ?? response?.data ?? response ?? {};
    const quiz = Array.isArray(payload) ? payload[0] ?? {} : payload;

    const quizId = String(quiz?.id ?? quiz?.quizId ?? '').trim();
    const answer = String(quiz?.answer ?? '').trim();
    const quizScheduleDate = this.toDate(quiz?.quizScheduleDate);
    const quizFinishDate = this.toDate(quiz?.quizFinishDate);
    const recipients = Number(quiz?.recipients ?? 0) || 0;
    const totalPrize = Number(quiz?.totalPrize ?? 0) || 0;
    const unitPrize =
      Number(quiz?.unitPrize ?? 0) ||
      (recipients > 0 ? totalPrize / recipients : 0);

    return {
      quizId,
      answer,
      quizScheduleDate,
      quizFinishDate,
      recipients,
      totalPrize,
      unitPrize,
    };
  }

  private async getLiveQuizMeta(quizId: string) {
    const response = await this.getLiveQuiz(quizId);
    const meta = this.parseLiveQuizPayload(response);
    if (!meta.quizId) {
      throw new NotFoundException('Live quiz not found');
    }
    return meta;
  }

  private async authenticateFinishedSubmissionsForQuiz(
    quizId: string,
  ): Promise<void> {
    const meta = await this.getLiveQuizMeta(quizId);
    const now = this.getLagosNow();
    if (!meta.quizFinishDate || now < meta.quizFinishDate) {
      return;
    }

    const sessions = await prisma.ongoingLiveQuiz.findMany({
      where: {
        quizIds: { has: quizId },
      },
    });

    const participants: Array<{
      userId: string;
      ongoingLiveQuizId: number;
      submittedAt: Date;
      isCorrect: boolean;
    }> = [];

    for (const session of sessions) {
      const answers = (session.answers as any[]) || [];
      const selection = this.extractSelectedAnswer(answers, quizId);
      if (!selection) continue;

      const isCorrect =
        this.normalizeText(selection.selectedAnswer) ===
        this.normalizeText(meta.answer);

      participants.push({
        userId: session.userId,
        ongoingLiveQuizId: session.id,
        submittedAt: selection.submittedAt,
        isCorrect,
      });
    }

    const dedupedParticipants = Array.from(
      participants.reduce((acc, current) => {
        const existing = acc.get(current.userId);
        if (!existing || current.submittedAt < existing.submittedAt) {
          acc.set(current.userId, current);
        }
        return acc;
      }, new Map<string, (typeof participants)[number]>() ).values(),
    );

    const correctParticipants = dedupedParticipants
      .filter((item) => item.isCorrect)
      .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime());

    const maxWinners =
      meta.recipients > 0 ? meta.recipients : correctParticipants.length;
    const winnerKeys = new Set(
      correctParticipants
        .slice(0, Math.max(maxWinners, 0))
        .map((item) => `${item.userId}:${item.ongoingLiveQuizId}`),
    );

    await Promise.all(
      dedupedParticipants.map((participant) => {
        const key = `${participant.userId}:${participant.ongoingLiveQuizId}`;
        const isWinner = winnerKeys.has(key);

        return prisma.liveQuizAttempt.upsert({
          where: {
            userId_quizId: {
              userId: participant.userId,
              quizId,
            },
          },
          update: {
            ongoingLiveQuizId: participant.ongoingLiveQuizId,
            totalPrize: meta.totalPrize || null,
            recipients: meta.recipients || null,
            unitPrize: meta.unitPrize || null,
            earning: isWinner ? Math.round(meta.unitPrize || 0) : 0,
            isWinner,
            isCompleted: true,
            startedAt: participant.submittedAt,
            completedAt: now,
          },
          create: {
            userId: participant.userId,
            quizId,
            ongoingLiveQuizId: participant.ongoingLiveQuizId,
            totalPrize: meta.totalPrize || null,
            recipients: meta.recipients || null,
            unitPrize: meta.unitPrize || null,
            earning: isWinner ? Math.round(meta.unitPrize || 0) : 0,
            isWinner,
            isCompleted: true,
            startedAt: participant.submittedAt,
            completedAt: now,
          },
        });
      }),
    );
  }



  async createQuiz(quizData: CreateQuizDto) {
    const response = await firstValueFrom(
      this.httpService.post(`${this.baseUrl}/create`, quizData),
    );

    let resp = response.data

        this.eventEmitter.emit(
      'question.added',
      new QuestionAddedEvent(
        quizData.subject,
        quizData.testQuiz,
        quizData.testLevel
      ),
    );
    return resp;
  }

  async createLiveQuiz(liveQuizData: CreateLiveQuizDto) {
    try {
      const response = await firstValueFrom(
        this.httpService.post(`${this.liveQuizGoBaseUrl}/live`, liveQuizData),
      );
      this.eventEmitter.emit('liveQuiz.changed', { action: 'created' });

      // 📝 Notify client users that a fresh live quiz just dropped
      try {
        const usersResult = await this.userService.findAllUsers();
        const clientUserIds = (usersResult.data ?? [])
          .filter((u: any) => u.roleName === 'client')
          .map((u: any) => u.id);
        if (clientUserIds.length > 0) {
          const createdAt = new Date();
          await this.notificationService.newQuizAvailable(
            clientUserIds,
            'A fresh quiz just dropped.',
            createdAt,
          );
        }
      } catch (notifyErr) {
        this.logger.warn(`Failed to dispatch new live quiz notification: ${notifyErr?.message ?? notifyErr}`);
      }

      return response.data;
    } catch (error) {
      this.rethrowGoProxyError(error, 'Failed to create live quiz');
    }
  }


async submitQuiz(
  userId: string,
  rewardType: string,
  quizTimeSeconds: number,
  _ad_bonuses: number,
  responses: SubmitQuizDto['responses'],
) {
  if (!Array.isArray(responses) || responses.length === 0) {
    throw new BadRequestException('At least one quiz response is required');
  }

  if (!Number.isFinite(quizTimeSeconds) || quizTimeSeconds < 0) {
    throw new BadRequestException('quizTimeSeconds must be a valid non-negative number');
  }

  const objectIdPattern = /^[a-f\d]{24}$/i;
  for (const response of responses) {
    if (!objectIdPattern.test(response.quizId)) {
      throw new BadRequestException(`Invalid quizId: ${response.quizId}`);
    }
  }

  // 1. Validate user
  const check_user_id = await prisma.user.findUnique({
    where: { id: Number(userId) },
  });

  if (!check_user_id) {
    throw new BadRequestException('Invalid user ID');
  }

  const checkQuiz = await prisma.ongoingQuiz.findFirst({
    where: {
      userId: Number(userId),
      isCompleted: false,
    },
  });

  if (!checkQuiz) {
    throw new NotFoundException('No active quiz session found.');
  }

  const now = new Date(
    new Date().toLocaleString('en-US', {
      timeZone: 'Africa/Lagos',
    }),
  );

  if (checkQuiz.expiresAt && checkQuiz.expiresAt <= now) {
    throw new HttpException(
      { expired: true, message: 'Quiz session has expired.' },
      HttpStatus.GONE,
    );
  }

  const normalizedQuizTime = String(quizTimeSeconds);

  let response;
  try {
    response = await firstValueFrom(
      this.httpService.post(`${this.baseUrl}/submit`, {
        userId,
        responses,
        rewardType,
        quizTime: normalizedQuizTime,
      }),
    );
  } catch (error: any) {
    const message =
      error?.response?.data?.error?.message ||
      error?.response?.data?.message ||
      error?.message ||
      'Failed to submit quiz to quiz service';
    const status = error?.response?.status;

    if (status === 400) {
      throw new BadRequestException(message);
    }
    if (status === 404) {
      throw new NotFoundException(message);
    }

    this.logger.error(`Go submit failed for user ${userId}: ${message}`);
    throw new InternalServerErrorException(message);
  }

  const submission = response.data?.data?.submission;
  if (!submission) {
    this.logger.error(
      `Go submit returned unexpected payload for user ${userId}: ${JSON.stringify(response.data)}`,
    );
    throw new InternalServerErrorException('Invalid submission response from quiz service');
  }

  const {
    score,
    subject,
    totalEarning,
    responses: submissionResponses,
    submittedAt,
  } = submission;

  // 3. Get test level from first quiz
  let testLevel = '';
  if (Array.isArray(submissionResponses) && submissionResponses.length > 0) {
    const quizMeta = await this.getQuiz(submissionResponses[0].quizId);
    const quizMetaData = quizMeta?.data?.data ?? quizMeta?.data ?? quizMeta ?? {};
    testLevel = quizMetaData?.testLevel ?? '';
  }

  // 4. Calculate bonuses
  const correctAnswers = (submissionResponses || []).filter(
    (r: any) => r.selectedAnswer === r.correctAnswer,
  ).length;

  // fetch totalQuestions from this.
  const get_ongoing_quiz = await this.getOngoingQuiz(Number(userId));
  const ongoingQuestions = (get_ongoing_quiz?.questions as JsonArray) || [];
  const totalQuestions = ongoingQuestions.length || submissionResponses?.length || 0;
  const attemptedAnswers = submissionResponses?.length || 0;
  const baseScore = Number(totalEarning ?? 0);
  const speed_bonus = getSpeedBonus(quizTimeSeconds);
  const accuracy_bonus = getAccuracyBonus(correctAnswers, totalQuestions);
  const streakData = await this.userService.updateDailyStreak(Number(userId));
  const { streakBonus, dailyStreak } = getStreakBonus({
    dailyStreak: streakData.streak,
  });

  // 5. Calculate total points.
  //    Mid-quiz ad rewards are credited directly to the wallet by the ads service
  //    at the admin ads rate, so client-supplied ad bonuses are never added here.
  const accuracyGain = Math.round(baseScore * (accuracy_bonus / 100));
  const speedGain = Math.round(baseScore * (speed_bonus / 100));
  const adBonusPoints = 0;

  const totalPoints = baseScore + accuracyGain + speedGain + streakBonus;
  const pointsToNairaRate = await this.pointsConversionUtil.getConversionRate();
  const amountInNaira = totalPoints / pointsToNairaRate;

  const usdcRate = await this.exchangeRateService.getNairaToUSDCRate();
  const usdtRate = await this.exchangeRateService.getNairaToUSDTRate();
  const amountInUSDC = usdcRate > 0 ? amountInNaira / usdcRate : 0;
  const amountInUSDT = usdtRate > 0 ? amountInNaira / usdtRate : 0;

  // 6. Save leaderboard rows (only earning > 0)
  const formattedQuizTime = formatSecondsToMMSS(quizTimeSeconds);
  const accuracyPercent = totalQuestions > 0 ? Math.round((correctAnswers / totalQuestions) * 100) : 0;

  const leaderboardRows = (submissionResponses || [])
    .map((item: any, index: number) => ({
      userId: String(userId),
      quizId: item.quizId,
      subject: item.subject ?? subject,
      testLevel,
      score: Number(score),
      accuracyBonus: `${accuracy_bonus}%`,
      selectedAnswer: item.selectedAnswer ?? null,
      correctAnswer: item.correctAnswer ?? null,
      earning: Number(item.earning ?? 0) + (index === 0 ? streakBonus : 0),
      quizTimeSeconds,
      quizTime: formattedQuizTime,
      submittedAt: submittedAt ? new Date(submittedAt) : new Date(),
    }));

  if (leaderboardRows.length) {
    // Delete existing rows for this quiz session before inserting fresh ones.
    // Without this guard, each retry/resubmit appends new rows and the user
    // sees duplicate entries in their history.
    const quizIds = leaderboardRows.map((r) => r.quizId).filter(Boolean);
    if (quizIds.length > 0) {
      await prisma.quizLeaderboard.deleteMany({
        where: {
          userId: String(userId),
          quizId: { in: quizIds },
        },
      });
    }
    await prisma.quizLeaderboard.createMany({ data: leaderboardRows });
  }

  // 7. Mark quiz as completed
  // let updateResult = await prisma.ongoingQuiz.update({
  //   where: { id: get_ongoing_quiz?.id },
  //   data: {
  //     isCompleted: true,
  //     completedAt: now,
  //     totalEarning: amountInNaira,
  //     quizTime: String(quizTime),
  //     baseScore,
  //     accuracyBonus: accuracyGain,
  //     speedBonus: speedGain,
  //     streakMultiplier: streakBonus,
  //     adBonuses: adBonusPoints,
  //     earnedAmount: amountInNaira,
  //   },
  // });

  let updateResult = await prisma.ongoingQuiz.update({
  where: { id: checkQuiz.id },
  data: {
    isCompleted: true,
    completedAt: now,
    totalEarning: amountInNaira,
    totalEarninginNaira: amountInNaira,
    totalEarninginUSDC: amountInUSDC,
    totalEarninginUSDT: amountInUSDT,
    quizTime: formattedQuizTime,
    baseScore,
    accuracyPercent,
    correctAnswers,
    attemptedAnswers,
    accuracyBonus: accuracyGain,
    speedBonus: speedGain,
    streakMultiplier: streakBonus,
    adBonuses: adBonusPoints,
    earnedAmount: amountInNaira,
    startedAt: checkQuiz?.startedAt ?? now,
    expiresAt: now,
  },
});

  let get_currencies = await prisma.ongoingQuiz.findUnique({
    where: { id: checkQuiz.id },
    select: {
      totalEarninginUSDC: true,
      totalEarninginUSDT: true,
    }
  });

  // if (checkQuiz?.isRandom) {
  //   await prisma.quizAttempt.update({
  //     where: { quizId: checkQuiz?.id },
  //     data: {
  //       isCompleted: true,
  //       completedAt: now,
  //     }
  //   });
  // }

  await prisma.quizAttempt.updateMany({
    where: { quizId: checkQuiz?.id },
    data: {
      isCompleted: true,
      completedAt: now,
    },
  });

  // 8. Create wallet reward - pass points, convert to NGN internally
  //    (this sends the 🎉 test-quiz reward notification via wallet.service.ts)
  await this.walletService.createQuizReward(
    Number(userId),
    totalPoints,
    subject,
    EarningStatus.PAID_OUT,
    `quiz_reward:${userId}:${checkQuiz.id}`,
  );

  // Check and process first quiz completion referral bonus
  try {
    await this.taskService.rewardFirstTest(Number(userId));
  } catch (referralErr) {
    this.logger.warn(`Failed to process first test referral bonus for user ${userId}:`, referralErr);
  }

  const scoreText = `${correctAnswers}/${totalQuestions}`;

  // 9. Return enriched response
  return {
    ...response.data,
    score: scoreText,
    totalQuestions: totalQuestions,
    correctAnswers,
    attemptedAnswers,
    streak: {
      current: dailyStreak,
      flameIcon: '🔥',
      bonusPoints: streakBonus,
      message:
        dailyStreak === 3 || dailyStreak === 7 || dailyStreak === 14 || dailyStreak === 30
          ? `🔥 ${dailyStreak}-day streak! Bonus applied.`
          : 'Streak saved! You completed a test just in time',
    },
    earnings: {
      totalPoints,
      amountInNaira,
      amountinUsdc: get_currencies.totalEarninginUSDC,
      amountInUsdt: get_currencies.totalEarninginUSDT,
      breakdown: {
        base: baseScore,
        accuracyGain,
        speedGain,
        streakGain: streakBonus,
        ad_bonuses: adBonusPoints,
        accuracy_bonus,
        speed_bonus,
        streak_bonus: streakBonus,
        accuracyPercent,
      },
    },
  };
}

async getQuizResult(userId: number) {
  const quiz = await prisma.ongoingQuiz.findFirst({
    where: {
      userId: Number(userId),
      isCompleted: true,
    },
    orderBy: {
      completedAt: 'desc',
    },
    select: {
      isCompleted: true,
      completedAt: true,
      totalEarning: true,
      baseScore: true,
      accuracyBonus: true,
      speedBonus: true,
      streakMultiplier: true,
      adBonuses: true,
      earnedAmount: true,
    },
  });

  return quiz;
}

async quitQuiz(
  userId: number,
  rewardType: string,
  quizTime: string,
  _ad_bonuses?: number,
) {
  const ongoingQuiz = await prisma.ongoingQuiz.findFirst({
    where: {
      userId,
      isCompleted: false,
    },
  });

  if (!ongoingQuiz) {
    throw new HttpException(
      'No active quiz session found.',
      HttpStatus.NOT_FOUND,
    );
  }

  const rawAnswers = (ongoingQuiz.answers as any[]) || [];
  const responses = rawAnswers
    .filter((answer) => answer?.quizId && answer?.selectedAnswer != null)
    .map((answer) => ({
      quizId: answer.quizId,
      selectedAnswer: answer.selectedAnswer,
    }));

  const now = new Date();
  let submitResult: any = null;

  if (responses.length > 0) {
    const effectiveQuizTimeSeconds = this.parseQuizTimeToSeconds(quizTime);
    submitResult = await this.submitQuiz(
      String(userId),
      rewardType,
      effectiveQuizTimeSeconds,
      0,
      responses,
    );
  } else {
    await prisma.ongoingQuiz.update({
      where: { id: ongoingQuiz.id },
      data: {
        isCompleted: true,
        completedAt: now,
        timeRemaining: 0,
      },
    });
  }

  await prisma.quizAttempt.updateMany({
    where: { quizId: ongoingQuiz.id },
    data: {
      isCompleted: true,
      completedAt: now,
    },
  });

  return {
    success: true,
    message: 'Quiz has been quit successfully.',
    quiz: submitResult?.quiz ?? ongoingQuiz,
    submitted: responses.length > 0,
    submission: submitResult,
  };
}

async getRandomLiveQuiz(
  totalQuestions: number,
  streamId: number,
  userId: number,
) {
  try {
    // Resume existing session only — quiz content is fetched from Go by clients
    const existingQuiz = await prisma.ongoingLiveQuiz.findFirst({
      where: {
        userId: String(userId),
        completed: false,
      },
    });

    if (existingQuiz) {
      const questions = (existingQuiz.questions as any[]) || [];
      const now = this.getLagosNow();
      const allFinished =
        questions.length > 0 &&
        questions.every((question) => {
          const finishAt = this.toDate(
            question?.quizFinishDate ?? question?.quizScheduleDate,
          );
          return finishAt ? now >= finishAt : false;
        });

      if (allFinished) {
        await this.submitLiveQuiz(String(userId));
        const completedQuiz = await prisma.ongoingLiveQuiz.findUnique({
          where: { id: existingQuiz.id },
        });
        if (completedQuiz) {
          return completedQuiz;
        }
      }

      return existingQuiz;
    }

    throw new NotFoundException(
      'No ongoing live quiz session. Fetch questions from Go and POST /quiz/start-live-session.',
    );
  } catch (error) {
    if (error instanceof NotFoundException) {
      throw error;
    }
    console.log(error, 'log error');
    throw new NotFoundException(
      error?.response?.message || error?.message || 'Failed to get live quiz',
    );
  }
}

/**
 * Start a live quiz session using questions already fetched from Go.
 * Nest no longer calls Go for quiz content.
 */
async startLiveQuizSession(
  userId: number,
  streamId: number,
  quizzes: any[],
) {
  if (!Array.isArray(quizzes) || !quizzes.length) {
    throw new NotFoundException('No live quizzes provided');
  }

  const incomingQuizIds = quizzes
    .map((quiz) => String(quiz.id ?? quiz.quizId ?? '').trim())
    .filter(Boolean);

  const existingQuiz = await prisma.ongoingLiveQuiz.findFirst({
    where: {
      userId: String(userId),
      completed: false,
    },
  });

  if (existingQuiz) {
    const existingQuizIds = new Set<string>(existingQuiz.quizIds ?? []);
    const hasNewQuiz = incomingQuizIds.some((id) => !existingQuizIds.has(id));

    if (!hasNewQuiz) {
      // All incoming quizzes are already tracked in this session — resume it.
      return existingQuiz;
    }

    // A new quiz has arrived for this stream. Mark the old session completed
    // so the user can participate in the new quiz with a fresh session.
    await prisma.ongoingLiveQuiz.update({
      where: { id: existingQuiz.id },
      data: { completed: true },
    });
  }

  const filteredQuizzes = [];

  for (const quiz of quizzes) {
    const quizId = String(quiz.id ?? quiz.quizId ?? '');
    if (!quizId) continue;

    const recipients = Number(quiz.recipients ?? 0);
    const [attemptCount, userAttempt] = await Promise.all([
      prisma.liveQuizAttempt.count({
        where: { quizId },
      }),
      prisma.liveQuizAttempt.findUnique({
        where: {
          userId_quizId: {
            userId: String(userId),
            quizId,
          },
        },
      }),
    ]);

    if (!userAttempt && (!recipients || attemptCount < recipients)) {
      filteredQuizzes.push({ ...quiz, id: quizId });
    }
  }

  if (!filteredQuizzes.length) {
    throw new NotFoundException('No available live quizzes remaining');
  }

  const questions = filteredQuizzes.map((quiz: any) => ({
    quizId: quiz.id,
    title: quiz.title ?? quiz.name ?? quiz.quizName ?? quiz.category ?? 'Live Quiz',
    question: quiz.question,
    options: quiz.options,
    imageLink: quiz.imageLink,
    totalPrize: quiz.totalPrize,
    jackpotAmount: quiz.jackpotAmount ?? quiz.totalPrize,
    recipients: quiz.recipients,
    unitPrize: quiz.unitPrize,
    quizScheduleDate: quiz.quizScheduleDate,
    quizFinishDate: quiz.quizFinishDate,
    selectedAnswer: null,
    isCorrect: null,
  }));

  const quizIds = filteredQuizzes.map((quiz: any) => quiz.id);

  return prisma.ongoingLiveQuiz.create({
    data: {
      userId: String(userId),
      quizIds,
      questions,
      answers: [],
      completed: false,
      streamId,
    },
  });
}


async fetchOngoingLiveQuiz(userId: number) {
  const ongoingQuiz = await prisma.ongoingLiveQuiz.findFirst({
    where: {
      userId: String(userId),
      completed: false,
    },
  });

  if (!ongoingQuiz) return ongoingQuiz;

  // Airtable signed URLs expire after ~2 hours.
  // Re-fetch a fresh imageLink from the Go service for each question that has an Airtable URL.
  const questions: any[] = (ongoingQuiz.questions as any[]) || [];
  const refreshedQuestions = await Promise.all(
    questions.map(async (q) => {
      const isAirtableUrl =
        typeof q.imageLink === 'string' &&
        q.imageLink.includes('airtableusercontent.com');

      if (!isAirtableUrl || !q.quizId) return q;

      try {
        const response = await firstValueFrom(
          this.httpService.get(`${this.liveQuizGoBaseUrl}/live/${q.quizId}`),
        );
        const freshImageLink =
          response?.data?.imageLink ??
          response?.data?.data?.imageLink ??
          q.imageLink;
        return { ...q, imageLink: freshImageLink };
      } catch {
        // If refresh fails, return the original (may be expired but gracefully degrade)
        return q;
      }
    }),
  );

  return { ...ongoingQuiz, questions: refreshedQuestions };
}


async getCompletedLiveQuizWithStreamId(streamId: number) {
    const ongoingQuiz = await prisma.ongoingLiveQuiz.findMany({
      where: {streamId, completed: true}
      
    });

  return ongoingQuiz;

}

async fetchAllLiveQuiz() {
  const ongoingQuiz = await prisma.ongoingLiveQuiz.findMany({});

  return ongoingQuiz;
}

// async getLiveQuizLeaderboard() {
//   try {
//     const [leaderboard, ongoingQuizzes] = await Promise.all([
//       prisma.liveQuizLeaderboard.findMany({
//         orderBy: {
//           quizDate: 'desc',
//         },
//       }),
//       prisma.ongoingLiveQuiz.findMany(),
//     ]);

//     const participantMap = new Map<string, Set<string>>();

//     ongoingQuizzes.forEach((quiz) => {
//       quiz.quizIds.forEach((quizId) => {
//         if (!participantMap.has(quizId)) {
//           participantMap.set(quizId, new Set());
//         }

//         participantMap.get(quizId)?.add(quiz.userId);
//       });
//     });

//     const quizMap = new Map<
//       string,
//       {
//         quizDate: Date;
//         quizId: string;
//         question: string;
//         answer: string;
//         participants: number;
//         quizWinners: Set<string>;
//         reward: string | null;
//         status: string;
//       }
//     >();

//     let totalRewardDistributed = 0;

//     leaderboard.forEach((entry) => {
//       if (!quizMap.has(entry.quizId)) {
//         quizMap.set(entry.quizId, {
//           quizDate: entry.quizDate,
//           quizId: entry.quizId,
//           question: entry.question,
//           answer: entry.answer,
//           participants:
//             participantMap.get(entry.quizId)?.size || 0,
//           quizWinners: new Set<string>(),
//           reward: entry.rewardType,
//           status: entry.rewardStatus,
//         });
//       }

//       if (entry.isWinner) {
//         quizMap.get(entry.quizId)?.quizWinners.add(
//           entry.userId,
//         );

//         totalRewardDistributed += Number(
//           entry.unitPrize || 0,
//         );
//       }
//     });

//     const leaderboardData = Array.from(
//       quizMap.values(),
//     ).map((quiz) => ({
//       ...quiz,
//       quizWinners: Array.from(quiz.quizWinners),
//     }));

//     const totalParticipants = Array.from(
//       participantMap.values(),
//     ).reduce((sum, participants) => {
//       return sum + participants.size;
//     }, 0);

//     return {
//       totalQuizzes: quizMap.size,
//       totalParticipants,
//       totalRewardDistributed,
//       leaderboard: leaderboardData,
//     };
//   } catch (error) {
//     throw new HttpException(
//       error?.message || 'Failed to fetch live quiz leaderboard',
//       HttpStatus.INTERNAL_SERVER_ERROR,
//     );
//   }
// }

// async getLiveQuizLeaderboard() {
//   try {
//     const [activeQuizzes, leaderboardEntries, ongoingQuizzes] =
//       await Promise.all([
//         this.getAllLiveQuiz(), // only quizzes whose schedule date has not passed
//         prisma.liveQuizLeaderboard.findMany({
//           orderBy: {
//             createdAt: 'desc',
//           },
//         }),
//         prisma.ongoingLiveQuiz.findMany(),
//       ]);

//     const participantMap = new Map<string, Set<string>>();

//     ongoingQuizzes.forEach((attempt) => {
//       attempt.quizIds.forEach((quizId) => {
//         if (!participantMap.has(quizId)) {
//           participantMap.set(quizId, new Set());
//         }

//         participantMap.get(quizId)?.add(attempt.userId);
//       });
//     });

//     let totalRewardDistributed = 0;

//     const leaderboard = activeQuizzes.map((quiz) => {
//       const quizEntries = leaderboardEntries.filter(
//         (entry) => entry.quizId === quiz.quizId,
//       );

//       const winners = [
//         ...new Set(
//           quizEntries
//             .filter((entry) => entry.isWinner)
//             .map((entry) => entry.userId),
//         ),
//       ];

//       const latestEntry = quizEntries.sort(
//         (a, b) =>
//           new Date(b.createdAt).getTime() -
//           new Date(a.createdAt).getTime(),
//       )[0];

//       totalRewardDistributed += quizEntries.reduce(
//         (sum, entry) =>
//           sum + Number(entry.unitPrize || 0),
//         0,
//       );

//       return {
//         quizDate: quiz.quizScheduleDate,
//         quizId: quiz.quizId,
//         question: quiz.question,
//         answer: quiz.answer,
//         participants:
//           participantMap.get(quiz.quizId)?.size || 0,
//         quizWinners: winners,
//         reward: latestEntry?.rewardType ?? null,
//         status:
//           latestEntry?.rewardStatus === 'PAID'
//             ? 'PAID'
//             : 'NONE',
//       };
//     });

//     const totalParticipants = leaderboard.reduce(
//       (sum, quiz) => sum + quiz.participants,
//       0,
//     );

//     return {
//       totalQuizzes: leaderboard.length,
//       totalParticipants,
//       totalRewardDistributed,
//       leaderboard,
//     };
//   } catch (error) {
//     throw new HttpException(
//       error?.message ||
//         'Failed to fetch live quiz leaderboard',
//       HttpStatus.INTERNAL_SERVER_ERROR,
//     );
//   }
// }

async getLiveQuizLeaderboard() {
  try {
    const [leaderboardEntries, ongoingQuizzes] = await Promise.all([
      prisma.liveQuizLeaderboard.findMany({
        orderBy: {
          createdAt: 'desc',
        },
      }),
      prisma.ongoingLiveQuiz.findMany(),
    ]);

    return buildLiveQuizLeaderboardRows(leaderboardEntries, ongoingQuizzes);
  } catch (error) {
    throw new HttpException(
      error?.message ||
        'Failed to fetch live quiz leaderboard',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }
}


async submitLiveQuiz(userId: string) {
  const ongoingQuiz = await prisma.ongoingLiveQuiz.findFirst({
    where: {
      userId,
      completed: false,
    },
  });

  if (!ongoingQuiz) {
    throw new NotFoundException('No active live quiz found');
  }

  const questions: any[] = (ongoingQuiz.questions as any[]) || [];
  const answers: any[] = (ongoingQuiz.answers as any[]) || [];
  const now = this.getLagosNow();

  const finishChecks = await Promise.all(
    questions.map(async (question) => {
      const quizId = String(question?.quizId ?? '');
      if (!quizId) return { quizId, finished: false };
      const meta = await this.getLiveQuizMeta(quizId);
      return {
        quizId,
        finished: Boolean(meta.quizFinishDate && now >= meta.quizFinishDate),
      };
    }),
  );

  if (finishChecks.some((row) => !row.finished)) {
    throw new BadRequestException(
      'Live quiz authentication is only available after finish time',
    );
  }

  // Authenticate globally per quiz using stored submission timestamps.
  for (const question of questions) {
    const quizId = String(question?.quizId ?? '');
    if (!quizId) continue;
    await this.authenticateFinishedSubmissionsForQuiz(quizId);
  }

  const attempts = await prisma.liveQuizAttempt.findMany({
    where: {
      userId,
      quizId: { in: questions.map((q) => String(q?.quizId ?? '')).filter(Boolean) },
      isCompleted: true,
    },
  });

  let totalCorrect = 0;
  let totalEarning = 0;
  const attemptsByQuizId = new Map(attempts.map((item) => [item.quizId, item]));
  // Track quizFinishDate per quizId so wallet/comment timestamps match quiz end time
  const quizFinishDateByQuizId = new Map<string, Date>();

  const gradedQuestions = await Promise.all(
    questions.map(async (question) => {
      const quizId = String(question?.quizId ?? '');
      if (!quizId) return { ...question, isCorrect: false };
      const attempt = attemptsByQuizId.get(quizId);
      const selection = this.extractSelectedAnswer(answers, quizId);
      const meta = await this.getLiveQuizMeta(quizId);
      const isCorrect =
        Boolean(selection) &&
        this.normalizeText(selection?.selectedAnswer) === this.normalizeText(meta.answer);

      if (isCorrect) totalCorrect += 1;
      totalEarning += Number(attempt?.earning ?? 0);

      if (meta.quizFinishDate && !quizFinishDateByQuizId.has(quizId)) {
        quizFinishDateByQuizId.set(quizId, meta.quizFinishDate);
      }

      return {
        ...question,
        isCorrect,
        selectedAnswer: selection?.selectedAnswer ?? null,
        correctAnswer: meta.answer,
      };
    }),
  );

  const updatedQuiz = await prisma.ongoingLiveQuiz.update({
    where: { id: ongoingQuiz.id },
    data: {
      completed: true,
      questions: gradedQuestions,
      totalEarning: Math.round(totalEarning),
    },
  });

  const isWinner = attempts.some((attempt) => attempt.isWinner);
  const rewardStatus = totalEarning > 0 ? 'paid' : 'none';

  // ── Credit the actual cash prize for each winning question ───────────────
  // attempt.earning = unitPrize in Naira (set by authenticateFinishedSubmissionsForQuiz).
  // We pass it directly to creditWallet — NOT through pointsToNaira — because
  // it is already a Naira amount, not a points balance.
  // quizFinishDate is passed so the wallet transaction timestamp = quiz end time.
  await Promise.allSettled(
    attempts
      .filter((attempt) => attempt.isWinner && Number(attempt.earning) > 0)
      .map((attempt) =>
        this.walletService.createLiveQuizWinnerReward(
          Number(userId),
          attempt.quizId,
          Number(attempt.earning),
          quizFinishDateByQuizId.get(attempt.quizId),
        ),
      ),
  );
  // ─────────────────────────────────────────────────────────────────────────

  await prisma.liveQuizLeaderboard.deleteMany({
    where: {
      userId,
      quizId: { in: gradedQuestions.map((q) => String(q?.quizId ?? '')).filter(Boolean) },
    },
  });

  await prisma.liveQuizLeaderboard.createMany({
    data: gradedQuestions
      .map((question) => {
        const quizId = String(question?.quizId ?? '');
        if (!quizId) return null;
        const attempt = attemptsByQuizId.get(quizId);
        return {
          userId,
          quizId,
          question: String(question?.question ?? ''),
          answer: String(question?.correctAnswer ?? ''),
          isWinner: Boolean(attempt?.isWinner),
          participants: Number(question?.recipients ?? 0) || 0,
          unitPrize: Number(question?.unitPrize ?? 0) || 0,
          rewardStatus: attempt?.isWinner ? rewardStatus : 'none',
          rewardType: 'CASH',
          quizDate: this.toDate(question?.quizScheduleDate) || now,
        };
      })
      .filter((row): row is NonNullable<typeof row> => Boolean(row)),
  });

  // ── Consolation reward (500 PTS flat) ────────────────────────────────────
  // When jackpot odds are heavily diluted (participants / winner-spots ≥ 20,
  // e.g. 20,000 free users competing for 10 spots ≈ 0.05% win chance),
  // credit every completer a flat 500 PTS (₦0.50 at 1,000 PTS = ₦1)
  // on top of jackpot winnings for actual winners.
  const CONSOLATION_POINTS = 500;


  // Determine total participants and total winner slots across all quiz questions
  // in this session to calculate odds. We use the recipients field (winner slots)
  // and the actual participant count stored on the ongoing quiz (i.e. ongoingLiveQuiz sessions).
  try {
    const quizIdsInSession = gradedQuestions
      .map((q) => String(q?.quizId ?? ''))
      .filter(Boolean);

    // Count total live sessions that contain at least one of these quiz IDs
    // as a proxy for how many users participated in this live quiz batch.
    const totalParticipantSessions = await prisma.ongoingLiveQuiz.count({
      where: {
        quizIds: { hasSome: quizIdsInSession },
      },
    });

    // Sum the winner slots (recipients) across all questions in this session.
    const totalWinnerSlots = gradedQuestions.reduce(
      (sum, q) => sum + (Number(q?.recipients ?? 0) || 0),
      0,
    );

    // Odds are diluted when there are many more participants than winner slots.
    // Guard against division-by-zero when winner slots = 0 (treat as diluted).




    // Only players who participated in the live quiz but did NOT win get the 500 PTS consolation
    if (!isWinner && gradedQuestions.length > 0) {
      const firstQuestion = gradedQuestions[0] as any;
      const quizName =
        String(
          firstQuestion?.title ??
            firstQuestion?.quizName ??
            firstQuestion?.name ??
            firstQuestion?.category ??
            'Live Quiz',
        ).trim() || 'Live Quiz';
      // Grant consolation to this user (idempotent — safe if already credited).
      await this.walletService.createLiveQuizConsolationReward(
        Number(userId),
        updatedQuiz?.id ?? 'session',
        CONSOLATION_POINTS,
        quizName,
      );
    }
  } catch (consolationError) {
    // Consolation must never fail the submission — log and continue.
    this.logger.warn(
      `Failed to grant live quiz consolation reward for user ${userId}: ${consolationError?.message ?? consolationError}`,
    );
  }
  // ─────────────────────────────────────────────────────────────────────────

  return {
    totalQuestions: gradedQuestions.length,
    totalCorrect,
    totalWrong: gradedQuestions.length - totalCorrect,
    score: totalCorrect,
    totalEarning: Math.round(totalEarning),
    isWinner,
    quiz: updatedQuiz,
  };
}


async updateLiveQuizAnswer(dto: UpdateLiveAnswerDto, authenticatedUserId?: number) {
  const resolvedUserId = String(authenticatedUserId ?? dto.userId ?? '');
  if (!resolvedUserId) {
    throw new BadRequestException('User identity is required');
  }

  const ongoingQuiz =
    await prisma.ongoingLiveQuiz.findFirst({
      where: {
        userId: resolvedUserId,
        completed: false,
        quizIds: {
          has: dto.quizId,
        },
      },
    });

  if (!ongoingQuiz) {
    throw new NotFoundException(
      'Active live quiz not found',
    );
  }

  const questions: any[] =
    (ongoingQuiz.questions as any[]) || [];

  const answers: any[] =
    (ongoingQuiz.answers as any[]) || [];

  const questionIndex = questions.findIndex(
    (q) => q.quizId === dto.quizId,
  );

  if (questionIndex === -1) {
    throw new NotFoundException(
      'Quiz question not found',
    );
  }

  const now = this.getLagosNow();
  const meta = await this.getLiveQuizMeta(dto.quizId);

  if (meta.quizScheduleDate && now < meta.quizScheduleDate) {
    throw new BadRequestException('Submission window is not open yet');
  }

  if (meta.quizFinishDate && now >= meta.quizFinishDate) {
    // Authenticate all pending submissions for this quiz once finish time is reached.
    await this.authenticateFinishedSubmissionsForQuiz(dto.quizId);
    throw new ForbiddenException(
      'Submission window has closed for this live quiz',
    );
  }

  // update question snapshot
  questions[questionIndex] = {
    ...questions[questionIndex],
    selectedAnswer: dto.selectedAnswer,
  };

  // update answers array
  const answerIndex = answers.findIndex(
    (a) => a.quizId === dto.quizId,
  );

  const answerPayload = {
    quizId: dto.quizId,
    selectedAnswer: dto.selectedAnswer,
    submittedAt: now.toISOString(),
  };

  if (answerIndex !== -1) {
    const existingAnswer = String(answers[answerIndex]?.selectedAnswer ?? '').trim();
    const incomingAnswer = String(dto.selectedAnswer ?? '').trim();

    if (this.normalizeText(existingAnswer) !== this.normalizeText(incomingAnswer)) {
      throw new ConflictException(
        'Answer already submitted and cannot be changed',
      );
    }

    return {
      ...ongoingQuiz,
      questions,
      answers,
    };
  } else {
    answers.push(answerPayload);
  }

  const updated = await prisma.ongoingLiveQuiz.update({
    where: {
      id: ongoingQuiz.id,
    },
    data: {
      questions,
      answers,
    },
  });

  await prisma.liveQuizAttempt.upsert({
    where: {
      userId_quizId: {
        userId: resolvedUserId,
        quizId: dto.quizId,
      },
    },
    update: {
      ongoingLiveQuizId: ongoingQuiz.id,
      totalPrize: Number(meta.totalPrize || 0) || null,
      recipients: Number(meta.recipients || 0) || null,
      unitPrize: Number(meta.unitPrize || 0) || null,
    },
    create: {
      userId: resolvedUserId,
      quizId: dto.quizId,
      ongoingLiveQuizId: ongoingQuiz.id,
      totalPrize: Number(meta.totalPrize || 0) || null,
      recipients: Number(meta.recipients || 0) || null,
      unitPrize: Number(meta.unitPrize || 0) || null,
      isWinner: false,
      isCompleted: false,
      earning: 0,
      startedAt: now,
    },
  });

  return updated;
}

async submitLiveAnswerByQuizId(
  userId: number,
  quizId: string,
  selectedAnswer: string,
) {
  return this.updateLiveQuizAnswer(
    {
      userId: String(userId),
      quizId,
      selectedAnswer,
    },
    userId,
  );
}

async hasSubmittedLiveQuizForStream(
    streamId: number,
    userId: number,
  ): Promise<boolean> {
    const completedQuiz = await prisma.ongoingLiveQuiz.findFirst({
      where: {
        streamId,
        userId: String(userId),
        completed: true,
      },
      select: { id: true },
    });

    return Boolean(completedQuiz);
  }


  async getLiveQuiz(id: string) {
    const response = await firstValueFrom(
      this.httpService.get(`${this.liveQuizGoBaseUrl}/live/${id}`, {
        headers: this.getGoServiceAuthHeaders(),
      }),
    );
    return response.data;
  }

  async getAllLiveQuiz() {
    const response = await firstValueFrom(
      this.httpService.get(`${this.liveQuizGoBaseUrl}/live`, {
        headers: this.getGoServiceAuthHeaders(),
      }),
    );
    return response.data;
  }

  async getLiveQuizCommentThreads() {
    let rawAll: any = null;
    try {
      rawAll = await this.getAllLiveQuiz();
    } catch (error) {
      this.logger.warn(
        `Failed to fetch live quizzes for comment threads: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { success: true, data: [] };
    }

    const quizList: any[] = Array.isArray(rawAll)
      ? rawAll
      : Array.isArray(rawAll?.data)
        ? rawAll.data
        : Array.isArray(rawAll?.quizzes)
          ? rawAll.quizzes
          : [];

    const nowMs = Date.now();
    const isQuizActiveNow = (quiz: any) => {
      const startMs = quiz?.quizScheduleDate
        ? new Date(quiz.quizScheduleDate).getTime()
        : NaN;
      const finishMs = quiz?.quizFinishDate
        ? new Date(quiz.quizFinishDate).getTime()
        : NaN;
      if (Number.isFinite(startMs) && Number.isFinite(finishMs)) {
        return nowMs >= startMs && nowMs < finishMs;
      }
      if (Number.isFinite(finishMs)) {
        return nowMs < finishMs && String(quiz?.status ?? '').toLowerCase() === 'live';
      }
      return String(quiz?.status ?? '').toLowerCase() === 'live';
    };

    const hasActiveQuiz = quizList.some(isQuizActiveNow);

    const targetQuizzes = (hasActiveQuiz
      ? quizList.filter((quiz) => {
          const shouldPost = Boolean(quiz?.postQuizToComment ?? quiz?.postToComments);
          return shouldPost && isQuizActiveNow(quiz);
        })
      : quizList.filter((quiz) => {
          const shouldPost = Boolean(quiz?.postQuizToComment ?? quiz?.postToComments);
          if (!shouldPost) return false;
          const finishRaw = quiz?.quizFinishDate;
          if (!finishRaw) return false;
          const finishMs = new Date(finishRaw).getTime();
          return Number.isFinite(finishMs) && nowMs >= finishMs;
        })
    ).sort((a, b) => {
      const aMs = new Date(a?.quizFinishDate ?? 0).getTime();
      const bMs = new Date(b?.quizFinishDate ?? 0).getTime();
      return bMs - aMs;
    });

    if (!targetQuizzes.length) {
      return { success: true, data: [] };
    }

    const targetQuizIds = targetQuizzes
      .map((q) => String(q?.id ?? q?._id ?? '').trim())
      .filter(Boolean);

    if (!targetQuizIds.length) {
      return { success: true, data: [] };
    }

    const ongoingRows = await prisma.ongoingLiveQuiz.findMany({
      where: {
        quizIds: { hasSome: targetQuizIds },
      },
      select: {
        userId: true,
        questions: true,
        answers: true,
        updatedAt: true,
        createdAt: true,
      },
    });

    const participantUserIds = new Set<number>();
    const adminUserIds = new Set<number>();

    for (const q of targetQuizzes) {
      const adminId = Number(q?.createdByUserId);
      if (Number.isFinite(adminId) && adminId > 0) {
        adminUserIds.add(adminId);
      }
    }

    for (const row of ongoingRows) {
      const uid = Number(row.userId);
      if (Number.isFinite(uid) && uid > 0) {
        participantUserIds.add(uid);
      }
    }

    const allUserIds = Array.from(new Set([...participantUserIds, ...adminUserIds]));
    const users = allUserIds.length
      ? await prisma.user.findMany({
          where: { id: { in: allUserIds } },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
            profilePicture: true,
          },
        })
      : [];

    const userMap = new Map(users.map((u) => [u.id, u]));

    let fallbackAdmin: {
      id?: number;
      name: string;
      username?: string;
      profileImage?: string;
    } | null = null;

    const needsFallbackAdmin = targetQuizzes.some(
      (q) =>
        !Number(q?.createdByUserId) &&
        !q?.createdByName &&
        !q?.createdByUsername,
    );
    if (needsFallbackAdmin) {
      const adminSelect = {
        id: true,
        firstName: true,
        lastName: true,
        username: true,
        profilePicture: true,
      };
      const superAdminUser =
        (await prisma.user.findFirst({
          where: { username: { equals: 'odofin', mode: 'insensitive' } },
          select: adminSelect,
        })) ??
        (await prisma.user.findFirst({
          where: { roleName: { in: ['superadmin', 'subadmin'] } },
          orderBy: { id: 'asc' },
          select: adminSelect,
        }));
      if (superAdminUser) {
        const fullName =
          [superAdminUser.firstName, superAdminUser.lastName]
            .filter(Boolean)
            .join(' ')
            .trim() ||
          superAdminUser.username ||
          'Admin';
        fallbackAdmin = {
          id: superAdminUser.id,
          name: fullName,
          username: superAdminUser.username || undefined,
          profileImage: superAdminUser.profilePicture || undefined,
        };
      }
    }

    const formatOptionAnswer = (
      rawAnswer: string,
      options: unknown[],
      isTypedAnswer: boolean,
    ) => {
      const trimmed = rawAnswer.trim();
      if (!trimmed) return '';
      if (isTypedAnswer || !Array.isArray(options) || !options.length) {
        return trimmed;
      }
      const idx = options.findIndex(
        (opt) => String(opt ?? '').trim().toLowerCase() === trimmed.toLowerCase(),
      );
      return idx >= 0 ? `${String.fromCharCode(65 + idx)}. ${trimmed}` : trimmed;
    };

    const threads: any[] = [];

    for (const quiz of targetQuizzes) {
      const quizId = String(quiz?.id ?? quiz?._id ?? '').trim();
      if (!quizId) continue;

      const options = Array.isArray(quiz?.options) ? quiz.options : [];
      const isTypedAnswer = Boolean(quiz?.isTypedAnswer);
      const isLive = hasActiveQuiz;
      const showAnswer = !isLive && Boolean(quiz?.showAnswer);
      const rawCorrect = String(
        isTypedAnswer
          ? quiz?.typedAnswer || quiz?.answer || ''
          : quiz?.answer || '',
      ).trim();

      const perUserResponse = new Map<
        number,
        {
          userId: number;
          firstName?: string;
          lastName?: string;
          username: string;
          displayName: string;
          profileImage?: string;
          selectedAnswer: string;
          formattedAnswer: string;
          submittedAt: string;
          isCorrect?: boolean;
        }
      >();

      for (const row of ongoingRows) {
        const uid = Number(row.userId);
        if (!Number.isFinite(uid) || uid <= 0) continue;

        const answers = Array.isArray(row.answers)
          ? (row.answers as Array<Record<string, any>>)
          : [];
        const matchedAnswer = answers.find(
          (a) => String(a?.quizId ?? '').trim() === quizId,
        );
        const selectedAnswer = String(matchedAnswer?.selectedAnswer ?? '').trim();
        if (!selectedAnswer) continue;

        const user = userMap.get(uid);
        const displayName =
          [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
          user?.username ||
          `User #${uid}`;
        const submittedAtDate = matchedAnswer?.submittedAt
          ? new Date(matchedAnswer.submittedAt)
          : row.updatedAt ?? row.createdAt ?? new Date();
        const submittedAtMs = Number.isNaN(submittedAtDate.getTime())
          ? Date.now()
          : submittedAtDate.getTime();

        const existing = perUserResponse.get(uid);
        if (existing && new Date(existing.submittedAt).getTime() >= submittedAtMs) {
          continue;
        }

        perUserResponse.set(uid, {
          userId: uid,
          firstName: user?.firstName || undefined,
          lastName: user?.lastName || undefined,
          username: user?.username || displayName,
          displayName,
          profileImage: user?.profilePicture || undefined,
          selectedAnswer,
          formattedAnswer: formatOptionAnswer(selectedAnswer, options, isTypedAnswer),
          submittedAt: new Date(submittedAtMs).toISOString(),
          ...(showAnswer && rawCorrect
            ? {
                isCorrect:
                  selectedAnswer.toLowerCase() === rawCorrect.toLowerCase(),
              }
            : {}),
        });
      }

      const responses = Array.from(perUserResponse.values()).sort(
        (a, b) =>
          new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime(),
      );

      const createdById = Number(quiz?.createdByUserId);
      const adminUser =
        Number.isFinite(createdById) && createdById > 0
          ? userMap.get(createdById)
          : undefined;
      const adminDisplayName =
        [adminUser?.firstName, adminUser?.lastName]
          .filter(Boolean)
          .join(' ')
          .trim() ||
        quiz?.createdByName ||
        adminUser?.username ||
        quiz?.createdByUsername ||
        fallbackAdmin?.name ||
        'Admin';
      const adminAvatar =
        adminUser?.profilePicture ||
        quiz?.createdByAvatar ||
        fallbackAdmin?.profileImage ||
        undefined;

      threads.push({
        quizId,
        question: String(quiz?.question ?? '').trim(),
        options,
        isTypedAnswer,
        isLive,
        showAnswer,
        ...(showAnswer && rawCorrect
          ? {
              correctAnswer: formatOptionAnswer(
                rawCorrect,
                options,
                isTypedAnswer,
              ),
            }
          : {}),
        quizScheduleDate: quiz?.quizScheduleDate,
        quizFinishDate: quiz?.quizFinishDate,
        createdAt: quiz?.createdAt || quiz?.quizScheduleDate,
        admin: {
          id: adminUser?.id ?? (Number.isFinite(createdById) ? createdById : fallbackAdmin?.id),
          name: adminDisplayName,
          username:
            adminUser?.username ||
            quiz?.createdByUsername ||
            fallbackAdmin?.username ||
            undefined,
          profileImage: adminAvatar,
        },
        responses,
      });
    }

    return { success: true, data: threads };
  }

  async getAllQuizSubmissions() {
    const response = await firstValueFrom(
      this.httpService.get(`${this.baseUrl}/get-quiz-submissions`),
    );
    return response.data;
  }

  async getQuizSubmissionByUserId(id: string) {
    const response = await firstValueFrom(
      this.httpService.get(`${this.baseUrl}/get-user-submissions/${id}`),
    );
    return response.data;
  }

  async getQuizAnswer(id: string, authHeader?: string) {
    try {
      const headers: Record<string, string> = {
        ...this.getGoServiceAuthHeaders(),
        ...(authHeader ? { Authorization: authHeader } : {}),
      };
      const response = await firstValueFrom(
        this.httpService.get(`${this.baseUrl}/quiz-answer/${id}`, {
          headers,
        }),
      );
      return response.data;
    } catch (error: any) {
      const status = error?.response?.status;
      const message =
        error?.response?.data?.error?.message ||
        error?.response?.data?.message ||
        error?.message ||
        'Failed to get quiz answer';

      if (status === 404) {
        throw new NotFoundException(message);
      }
      if (status === 400) {
        throw new BadRequestException(message);
      }
      throw new InternalServerErrorException(message);
    }
  }

    async getLiveQuizAnswer(id: string) {
    try {
      const response = await firstValueFrom(
        this.httpService.get(`${this.liveQuizGoBaseUrl}/live-answer/${id}`, {
          headers: this.getGoServiceAuthHeaders(),
        }),
      );
      return response.data;
    } catch (error: any) {
      const status = error?.response?.status;
      const message =
        error?.response?.data?.error?.message ||
        error?.response?.data?.message ||
        error?.message ||
        'Failed to get live quiz answer';

      if (status === 404) {
        throw new NotFoundException(message);
      }
      if (status === 400) {
        throw new BadRequestException(message);
      }
      throw new InternalServerErrorException(message);
    }
  }

  /**
   * Reads the user's submitted live quiz answer directly from Postgres.
   * The Go service's /v2/quiz/live-answer/:quizId endpoint only returns empty
   * strings because it has no record of the answer — answers are only stored
   * in the ongoingLiveQuiz.answers JSON column in Nest's Postgres database.
   */
  async getLiveQuizAnswerFromDb(
    userId: string,
    quizId: string,
  ): Promise<{ id: string; answer: string; selectedAnswer: string }> {
    const session = await prisma.ongoingLiveQuiz.findFirst({
      where: {
        userId,
        quizIds: { has: quizId },
      },
      orderBy: { createdAt: 'desc' },
    });

    const answers: any[] = (session?.answers as any[]) ?? [];
    const match = answers.find(
      (a) => String(a?.quizId ?? '') === String(quizId),
    );

    const selectedAnswer = typeof match?.selectedAnswer === 'string'
      ? match.selectedAnswer.trim()
      : '';

    return {
      id: quizId,
      answer: selectedAnswer,
      selectedAnswer,
    };
  }

  async getCompletedLiveQuiz(userId: number) {
    const completedQuiz = await prisma.ongoingLiveQuiz.findFirst({
      where: {
        userId: String(userId),
        completed: true,
      },
      select: {
        answers: true,
        createdAt: true,
      }
    }); 

    return completedQuiz;
  }

    async getCompletedQuiz(userId: number) {
    const completedQuiz = await prisma.ongoingQuiz.findFirst({
      where: {
        userId,
        isCompleted: true,
      },
      select: {
        answers: true,
        createdAt: true,
      }
    }); 

    if (!completedQuiz) return completedQuiz;
    return {
      ...completedQuiz,
      quizTime: formatSecondsToMMSS((completedQuiz as any).quizTime),
    };
  }

      async getAllCompletedQuiz() {
        console.log('hit completedquiz')
    const completedQuiz = await prisma.ongoingQuiz.findMany({
      where: {
        isCompleted: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
      include: {
        user: {
          select: {
            username: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    }); 

    const pointsToNairaRate =
      await this.pointsConversionUtil.getConversionRate();

    return completedQuiz.map((q) => {
      const fullName = [q.user?.firstName, q.user?.lastName]
        .filter(Boolean)
        .join(" ")
        .trim();

      const answers = Array.isArray(q.answers) ? q.answers : [];
      const totalQuestions =
        q.totalQuestions ??
        (Array.isArray(q.questions) ? q.questions.length : 0);
      const correctAnswers = answers.filter((answer: any) => {
        if (typeof answer?.isCorrect === "boolean") {
          return answer.isCorrect;
        }
        if (
          answer?.selectedAnswer != null &&
          answer?.correctAnswer != null
        ) {
          return String(answer.selectedAnswer) === String(answer.correctAnswer);
        }
        return false;
      }).length;

      const componentPoints =
        (q.baseScore || 0) +
        (q.accuracyBonus || 0) +
        (q.speedBonus || 0) +
        (q.streakMultiplier || 0) +
        (q.adBonuses || 0);
      const totalPoints =
        componentPoints > 0
          ? componentPoints
          : typeof q.totalEarning === "number" && q.totalEarning > 0
            ? q.totalEarning
            : 0;

      const calculatedAmountInNaira = pointsToNairaRate > 0 ? totalPoints / pointsToNairaRate : 0;

      const exactAmountInNaira =
        typeof q.totalEarninginNaira === "number" && q.totalEarninginNaira > 0
          ? q.totalEarninginNaira
          : calculatedAmountInNaira;

      return {
        ...q,
        totalPoints,
        totalEarninginNaira: exactAmountInNaira,
        amountCredited: exactAmountInNaira,
        rewardType: (q as any).rewardType || "Cash",
        username: q.user?.username ?? String(q.userId),
        fullName: fullName || undefined,
        quizTime: formatSecondsToMMSS((q as any).quizTime),
        score: `${correctAnswers}/${totalQuestions}`,
        totalQuestions,
        correctAnswers,
      };
    });
  }

  /**
   * Create a quick-start quiz session from a pack already fetched from Go.
   * Nest no longer needs to call Go when the client supplies the pack.
   */
  async startQuickQuizSession(
  userId: number,
  pack: Record<string, any>,
  isRandom = true,
  replaceExisting = false,
) {
  try {
    const existingOngoingQuiz = await prisma.ongoingQuiz.findFirst({
      where: {
        userId,
        isCompleted: false,
      },
    });

    if (existingOngoingQuiz && !replaceExisting) {
      throw new HttpException(
        'You already have an ongoing quiz. Please complete or quit it before starting a new one.',
        HttpStatus.CONFLICT,
      );
    }

    if (existingOngoingQuiz && replaceExisting) {
      await prisma.quizAttempt.deleteMany({
        where: { quizId: existingOngoingQuiz.id },
      });
      await prisma.ongoingQuiz.deleteMany({
        where: {
          userId,
          isCompleted: false,
        },
      });
    }

    const subscription =
      await this.userService.checkSubscriptionStatusbyUserId(userId);
    const plan =
      subscription.subscriptionPlan?.toString().trim().toUpperCase() || '';

    if (plan === 'FREE') {
      const now = new Date(
        new Date().toLocaleString('en-US', {
          timeZone: 'Africa/Lagos',
        }),
      );
      const startOfDay = new Date(now);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(startOfDay);
      endOfDay.setDate(endOfDay.getDate() + 1);

      const completedTodayResult = await prisma.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT COUNT(*) as count 
        FROM "ongoing_quizzes" 
        WHERE "userId" = ${Number(userId)} 
          AND "isCompleted" = true 
          AND "completedAt" >= ${startOfDay} 
          AND "completedAt" < ${endOfDay}
          AND ("startedAt" IS NOT NULL OR "attemptedAnswers" > 0 OR ("answers" IS NOT NULL AND "answers"::text != '[]' AND "answers"::text != 'null'))
      `;
      const completedToday = Number(completedTodayResult[0]?.count ?? 0);

      // 🎯 "2 Test(s) Left Today" — warn when the FREE daily test pool runs low.
      const testsRemaining = 5 - completedToday;
      if (testsRemaining >= 1 && testsRemaining <= 2) {
        try {
          await this.notificationService.testsRemainingLow(Number(userId), testsRemaining);
        } catch {
          // notifications must never break quiz start
        }
      }

      if (completedToday >= 5) {
        // Return the NEW quiz questions but mark as limit reached
        // so user can see what they would get but cannot submit
        const quizzes = Array.isArray(pack?.quizzes) ? pack.quizzes : [];
        const languagePreference = pack.languagePreference || null;
        const subjectPreference = pack.subjectPreference || null;
        const testLevel = pack.testLevel || quizzes[0]?.testLevel || null;

        const totalQuestions: number = quizzes.length || 25;
        const totalEarning: number =
          Number(pack.totalEarning) ||
          quizzes.reduce(
            (sum: number, q: any) => sum + Number(q.earning ?? 0),
            0,
          );

        const pointsToNairaRate = await this.pointsConversionUtil.getConversionRate();
        const amountInNaira = totalEarning / pointsToNairaRate;

        // Fetch exchange rates from real API
        const amountInUSDC = amountInNaira / await this.exchangeRateService.getNairaToUSDCRate();
        const amountInUSDT = amountInNaira / await this.exchangeRateService.getNairaToUSDTRate();
        const totalTime: number = pack.totalTime ?? totalQuestions * 2;

        return {
          data: {
            quizzes,
            totalEarning,
            totalQuestions,
            totalTime,
            amountInNaira,
            amountInUSDC,
            amountInUSDT,
            languagePreference,
            subjectPreference,
            testLevel,
            message: 'Daily quiz limit reached. Upgrade your plan to get more tests.',
            limitReached: true,
            quizId: null, // No quiz ID since we didn't create an ongoing quiz
          },
        };
      }
    }

    const quizzes = Array.isArray(pack?.quizzes) ? pack.quizzes : [];
    if (!quizzes.length) {
      throw new NotFoundException('No quizzes provided');
    }

    const languagePreference = pack.languagePreference || null;
    const subjectPreference = pack.subjectPreference || null;
    const testLevel = pack.testLevel || quizzes[0]?.testLevel || null;

    const totalQuestions: number = quizzes.length;
    const totalEarning: number =
      Number(pack.totalEarning) ||
      quizzes.reduce(
        (sum: number, q: any) => sum + Number(q.earning ?? 0),
        0,
      );

    const pointsToNairaRate = await this.pointsConversionUtil.getConversionRate();
    const amountInNaira = totalEarning / pointsToNairaRate;

    // Fetch exchange rates from real API
    const amountInUSDC = amountInNaira / await this.exchangeRateService.getNairaToUSDCRate();
    const amountInUSDT = amountInNaira / await this.exchangeRateService.getNairaToUSDTRate();
    const totalTime: number = pack.totalTime ?? totalQuestions * 2;

    const now = new Date(
      new Date().toLocaleString('en-US', {
        timeZone: 'Africa/Lagos',
      }),
    );

    const expiresAt = new Date(now.getTime() + totalTime * 60 * 1000);

    const quizAttempt = await prisma.ongoingQuiz.create({
      data: {
        userId: Number(userId),
        testQuiz: quizzes[0]?.testQuiz ?? '',
        subject: quizzes[0]?.subject ?? '',
        testLevel: quizzes[0]?.testLevel ?? '',
        totalEarning,
        totalEarninginNaira: amountInNaira,
        totalEarninginUSDC: amountInUSDC,
        totalEarninginUSDT: amountInUSDT,
        totalQuestions,
        totalTime,
        isRandom,
        timeRemaining: totalTime,
        questions: JSON.parse(JSON.stringify(quizzes)),
        answers: JSON.parse('[]'),
      },
    });

    await prisma.quizAttempt.create({
      data: {
        quizId: quizAttempt.id,
        userId: Number(userId),
        isStarted: false,
        isCompleted: false,
      },
    });

    return {
      data: {
        ...pack,
        quizzes,
        totalQuestions,
        totalTime,
        totalEarning,
        quizId: quizAttempt.id,
        amountInNaira,
        amountInUSDC,
        amountInUSDT,
        isRandom,
        languagePreference,
        subjectPreference,
        testLevel,
      },
    };
  } catch (error) {
    if (error instanceof HttpException) throw error;

    console.log(error, 'startQuickQuizSession error');

    const message =
      error?.response?.data?.error ||
      error?.response?.data?.message ||
      error?.message ||
      'Failed to start quick quiz session';

    throw new HttpException(message, error?.response?.status || 500);
  }
}

async getQuizWithPreferences(dto: GetQuizWithPreferencesDto, userId: number) {
  try {
    let actualLanguagePreference = dto.languagePreference;
    let actualSubjectPreference = dto.subjectPreference;
    let actualTestLevel = dto.testLevel;
    let actualQuestionPreference = dto.questionPreference;
    let actualTimePreference = dto.timePreference;

    if (
      !actualLanguagePreference ||
      !actualSubjectPreference ||
      !actualTestLevel ||
      !actualQuestionPreference ||
      !actualTimePreference
    ) {
      try {
        const onboardingDetails =
          await this.userService.fetchOnboardingdetails(userId);
        const obData = onboardingDetails?.data || onboardingDetails || {};

        actualLanguagePreference =
          actualLanguagePreference || obData.languagePreference;
        actualSubjectPreference =
          actualSubjectPreference || obData.subjectPreference;
        actualTestLevel = actualTestLevel || obData.testLevel;
        actualQuestionPreference =
          actualQuestionPreference || obData.questionPreference;
        actualTimePreference =
          actualTimePreference || obData.timePreference;
      } catch (error) {
        console.warn('Failed to fetch onboarding details:', error?.message);
      }
    }

    // Legacy Nest GET still fetches pack from Go, then creates session locally.
    // Prefer client → Go /quick-start + POST /quiz/start-quick-session.
    const response = await firstValueFrom(
      this.httpService.get(`${this.baseUrl}/quick-start`, {
        headers: this.getGoServiceAuthHeaders(),
        params: {
          languagePreference: actualLanguagePreference,
          subjectPreference: actualSubjectPreference,
          testLevel: actualTestLevel,
          questionPreference: actualQuestionPreference,
          timePreference: actualTimePreference,
          isRandom: dto.isRandom === true ? 'true' : 'false',
        },
      }),
    );
    const pack = response.data?.data || response.data || {};
    return this.startQuickQuizSession(userId, pack, !!dto.isRandom);
  } catch (error) {
    if (error instanceof HttpException) throw error;

    console.log(error, 'meta error');

    const message =
      error?.response?.data?.error ||
      error?.response?.data?.message ||
      error?.message ||
      'Failed to get quiz with preferences';

    throw new HttpException(message, error?.response?.status || 500);
  }
}

async getVersusQuestionPack(
  preferences: {
    languagePreference: string;
    subjectPreference: string;
    testLevel: string;
    questionCount: number;
    timePreference: number;
  },
  authHeader?: string,
) {
  const headers: Record<string, string> = {
    ...this.getGoServiceAuthHeaders(),
    ...(authHeader ? { Authorization: authHeader } : {}),
  };

  let response: any;
  try {
    response = await firstValueFrom(
      this.httpService.get(`${this.baseUrl}/quick-start`, {
        headers,
        params: {
          languagePreference: preferences.languagePreference,
          subjectPreference: preferences.subjectPreference,
          testLevel: preferences.testLevel,
          questionPreference: preferences.questionCount,
          timePreference: preferences.timePreference,
          isRandom: 'true',
        },
      }),
    );
  } catch (error: any) {
    const status = error?.response?.status;
    const detail =
      error?.response?.data?.error?.message ||
      error?.response?.data?.message ||
      error?.message ||
      'Failed to load Versus questions';
    this.logger.error(`getVersusQuestionPack failed (status=${status ?? 'unknown'}): ${detail}`);
    if (status === 404) {
      throw new NotFoundException(detail);
    }
    throw new BadRequestException(detail);
  }

  const pack = (response.data?.data || response.data || {}) as Record<
    string,
    unknown
  >;
  const rawQuizzes = Array.isArray(pack.quizzes) ? pack.quizzes : [];
  if (rawQuizzes.length === 0) {
    throw new NotFoundException('No questions found for this Versus match');
  }

  const quizzes = rawQuizzes
    .slice(0, preferences.questionCount)
    .map((rawQuestion: unknown) => {
      if (
        typeof rawQuestion !== 'object' ||
        rawQuestion === null ||
        Array.isArray(rawQuestion)
      ) {
        throw new BadRequestException(
          'The quiz API returned an invalid question for this Versus match',
        );
      }
      // Keep answer & correctAnswer in the server-stored question pack so submitResult
      // can grade authoritatively on the server and admin review can display correct answers.
      // getMatchQuestions strips answer & correctAnswer before sending questions to players.
      return { ...(rawQuestion as Record<string, unknown>) };
    });

  return {
    ...pack,
    quizzes,
    totalQuestions: quizzes.length,
  };
}

async getOngoingQuiz (userId: number) {
    const ongoingQuiz = await prisma.ongoingQuiz.findFirst({
    where: {
      userId,
      isCompleted: false,
    },
  });

  if (!ongoingQuiz) return ongoingQuiz;
  return this.refreshQuizImageLinks(ongoingQuiz);

}

async fetchOngoingQuiz(userId: number) {
  const ongoingQuiz = await prisma.ongoingQuiz.findFirst({
    where: {
      userId,
      isCompleted: false,
    },
    include: {
      quizAttempt: true,
    },
  });

  if (!ongoingQuiz) {
    return null;
  }

  // RANDOM QUIZ FLOW
  if (ongoingQuiz.isRandom) {
    // QuizAttempt was somehow deleted or never created
    if (!ongoingQuiz.quizAttempt) {
      return {
        ...ongoingQuiz,
        missingQuizAttempt: true,
        quizId: ongoingQuiz.id,
      };
    }


        const now = new Date(
    new Date().toLocaleString("en-US", {
      timeZone: "Africa/Lagos",
    })
  );

    if (
      ongoingQuiz.quizAttempt.isStarted &&
      ongoingQuiz.quizAttempt.expiresAt &&
      ongoingQuiz.quizAttempt.expiresAt <= now
    ) {
      return {
        expired: true,
        message: 'Your quiz has expired. Please start a new quiz.',
      };
    }

    return this.refreshQuizImageLinks(ongoingQuiz);
  }
          const now = new Date(
    new Date().toLocaleString("en-US", {
      timeZone: "Africa/Lagos",
    })
  );

  // NORMAL QUIZ FLOW - only expires if actually started
  if (
    ongoingQuiz.startedAt &&
    ongoingQuiz.expiresAt &&
    ongoingQuiz.expiresAt <= now
  ) {
    return {
      expired: true,
      message: 'Your quiz has expired. Please start a new quiz.',
    };
  }

  return this.refreshQuizImageLinks(ongoingQuiz);
}

// Refreshes expired Airtable signed image URLs by re-fetching fresh ones from the Go service.
private async refreshQuizImageLinks(ongoingQuiz: any): Promise<any> {
  const questions: any[] = (ongoingQuiz.questions as any[]) || [];
  const refreshedQuestions = await Promise.all(
    questions.map(async (q) => {
      const isAirtableUrl =
        typeof q.imageLink === 'string' &&
        q.imageLink.includes('airtableusercontent.com');

      if (!isAirtableUrl || !q.quizId) return q;

      try {
        const response = await firstValueFrom(
          this.httpService.get(`${this.baseUrl}/get/${q.quizId}`),
        );
        const freshImageLink =
          response?.data?.imageLink ??
          response?.data?.data?.imageLink ??
          q.imageLink;
        return { ...q, imageLink: freshImageLink };
      } catch {
        return q;
      }
    }),
  );
  return { ...ongoingQuiz, questions: refreshedQuestions };
}


async startRandomQuiz(dto: startRandomQuiz) {

  if(!dto.quizId || !dto.userId) {
    throw new BadRequestException('quizId and userId are required to start a random quiz');
  }
  
  const quiz = await prisma.ongoingQuiz.findUnique({
    where: { id: dto.quizId },
  });

  if (!quiz) {
    throw new NotFoundException('Quiz not found');
  }

        const now = new Date(
    new Date().toLocaleString("en-US", {
      timeZone: "Africa/Lagos",
    })
  );

  const expiresAt = new Date(
    now.getTime() + quiz.totalTime * 60 * 1000,
  );

  await prisma.quizAttempt.updateMany({
    where: {
      quizId: dto.quizId,
      userId: dto.userId,
      isStarted: false,
    },
    data: {
      isStarted: true,
      startedAt: now,
      expiresAt,
    },
  });

  await prisma.ongoingQuiz.update({
    where: { id: dto.quizId },
    data: {
      startedAt: now,
      expiresAt,
    },
  });
}

// quiz.service.ts
async recordAnswer(userId: number, dto: RecordAnswerDto) {
  try {
            const now = new Date(
    new Date().toLocaleString("en-US", {
      timeZone: "Africa/Lagos",
    })
  );
    const ongoingQuiz = await prisma.ongoingQuiz.findFirst({
      where: {
        userId,
        isCompleted: false,
      },
      include: {
        quizAttempt: true,
      },
    });

    if (!ongoingQuiz) {
      throw new HttpException(
        'No active quiz session found.',
        HttpStatus.NOT_FOUND,
      );
    }

    if (ongoingQuiz.quizAttempt) {
      const quizAttempt = ongoingQuiz.quizAttempt;

      if (!quizAttempt.isStarted) {
        throw new HttpException(
          'Please start quiz before submitting answers.',
          HttpStatus.BAD_REQUEST,
        );
      }

      if (quizAttempt.expiresAt && quizAttempt.expiresAt <= now) {
        throw new HttpException(
          'Your quiz session has expired.',
          HttpStatus.GONE,
        );
      }
    } else if (!ongoingQuiz.startedAt) {
      throw new HttpException(
        'Please start quiz before submitting answers.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const questions = ongoingQuiz.questions as unknown as QuizQuestion[];
    const questionExists = questions.find((q) => q.id === dto.quizId);

    if (!questionExists) {
      throw new HttpException(
        'Question does not belong to your active quiz.',
        HttpStatus.BAD_REQUEST,
      );
    }

    // Parse existing answers
    const existingAnswers = ongoingQuiz.answers as unknown as UserAnswer[];

    // Upsert — update if already answered, insert if new
    const answerIndex = existingAnswers.findIndex(
      (a) => a.quizId === dto.quizId,
    );

  //           const now = new Date(
  //   new Date().toLocaleString("en-US", {
  //     timeZone: "Africa/Lagos",
  //   })
  // );

    if (answerIndex !== -1) {
      // Update existing answer
      existingAnswers[answerIndex] = {
        ...existingAnswers[answerIndex],
        selectedAnswer: dto.selectedAnswer,
        answeredAt: now,
      };
    } else {
      // Add new answer
      existingAnswers.push({
        quizId: dto.quizId,
        selectedAnswer: dto.selectedAnswer,
        answeredAt: now,
      });
    }

    // Update currentIndex to track progress
    const currentIndex = existingAnswers.length;

    const updated = await prisma.ongoingQuiz.update({
      where: { id: ongoingQuiz.id },
      data: {
        answers:  existingAnswers as unknown as Prisma.JsonArray,
        currentIndex,
      },
    });

    return {
      data: {
        quizId: dto.quizId,
        selectedAnswer: dto.selectedAnswer,
        totalAnswered: existingAnswers.length,
        totalQuestions: ongoingQuiz.totalQuestions,
        // Return in submit_format shape for easy final submission
        responses: existingAnswers.map(({ quizId, selectedAnswer }) => ({
          quizId,
          selectedAnswer,
        })),
      },
      message: 'Answer recorded successfully',
      success: true,
    };
  } catch (error) {
    if (error instanceof HttpException) throw error;

    throw new HttpException(
      error?.message || 'Failed to record answer',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }
}

async getUserSubjectStatistics(userId: number | string) {
  const rawUserId = String(userId);
  const numUserId = Number(userId);

  const leaderboardRows = await prisma.quizLeaderboard.findMany({
    where: {
      userId: rawUserId,
    },
    select: {
      id: true,
      quizId: true,
      subject: true,
      selectedAnswer: true,
      correctAnswer: true,
      submittedAt: true,
    },
    orderBy: {
      submittedAt: 'asc',
    },
  });

  const completedQuizzes = await prisma.ongoingQuiz.findMany({
    where: {
      userId: numUserId,
      isCompleted: true,
    },
    select: {
      id: true,
      subject: true,
      answers: true,
      completedAt: true,
    },
  });

  const answerRecords: Array<{
    quizId?: string;
    subject?: string;
    selectedAnswer?: string;
    correctAnswer?: string;
    submittedAt?: Date;
  }> = [];

  for (const row of leaderboardRows) {
    if (row.subject && row.subject.trim()) {
      answerRecords.push({
        quizId: row.quizId,
        subject: row.subject,
        selectedAnswer: row.selectedAnswer,
        correctAnswer: row.correctAnswer,
        submittedAt: row.submittedAt,
      });
    }
  }

  for (const quiz of completedQuizzes) {
    const answers = Array.isArray(quiz.answers) ? quiz.answers : [];
    for (const ans of answers as any[]) {
      if (ans && typeof ans === 'object') {
        const ansSubject = ans.subject || quiz.subject;
        if (ansSubject && ansSubject.trim()) {
          answerRecords.push({
            quizId: ans.quizId || ans.questionId,
            subject: ansSubject,
            selectedAnswer: ans.selectedAnswer,
            correctAnswer: ans.correctAnswer,
            submittedAt: quiz.completedAt || undefined,
          });
        }
      }
    }
  }

  const seen = new Set<string>();
  const subjectMap = new Map<
    string,
    { answered: number; correct: number; originalName: string; subjectId?: string }
  >();

  for (const record of answerRecords) {
    const rawSubject = (record.subject || '').trim();
    if (!rawSubject) continue;

    const answerId = record.quizId ? String(record.quizId) : '';
    const dateKey = record.submittedAt ? new Date(record.submittedAt).getTime() : '';
    const dedupeKey = `${answerId}_${dateKey}_${rawSubject.toLowerCase()}_${record.selectedAnswer ?? ''}`;

    if (answerId && dateKey && seen.has(dedupeKey)) {
      continue;
    }
    if (answerId && dateKey) {
      seen.add(dedupeKey);
    }

    const key = rawSubject.toLowerCase();
    const formattedName = rawSubject.charAt(0).toUpperCase() + rawSubject.slice(1);

    const entry = subjectMap.get(key) ?? {
      answered: 0,
      correct: 0,
      originalName: formattedName,
      subjectId: key,
    };

    entry.answered += 1;
    const sel = (record.selectedAnswer || '').trim();
    const cor = (record.correctAnswer || '').trim();
    if (sel && cor && sel === cor) {
      entry.correct += 1;
    }

    subjectMap.set(key, entry);
  }

  const subjects: Array<{
    subjectId?: string;
    subjectName: string;
    accuracy: number;
    questionsAnswered: number;
    correctAnswers: number;
    band: 'Strong' | 'Developing' | 'Needs work';
  }> = [];

  for (const [_, data] of subjectMap) {
    if (data.answered <= 0) continue;

    const accuracy = Math.round((data.correct / data.answered) * 100);
    const band = accuracy >= 75 ? 'Strong' : accuracy >= 50 ? 'Developing' : 'Needs work';

    subjects.push({
      subjectId: data.subjectId,
      subjectName: data.originalName,
      accuracy,
      questionsAnswered: data.answered,
      correctAnswers: data.correct,
      band,
    });
  }

  subjects.sort((a, b) => {
    if (b.accuracy !== a.accuracy) return b.accuracy - a.accuracy;
    return b.questionsAnswered - a.questionsAnswered;
  });

  return { subjects };
}

async getQuizleaderboard(
  filter: 'all' | 'today' | 'weekly' | 'monthly' = 'all',
  options: { view?: string; timeRange?: string; userId?: string } = {},
) {
  try {
    const timeRange = normalizeLeaderboardTimeRange(options.timeRange ?? filter);
    const view = normalizeLeaderboardView(options.view);
    const pointsToNairaRate = await this.pointsConversionUtil.getConversionRate();

    const now = new Date(
      new Date().toLocaleString('en-US', {
        timeZone: 'Africa/Lagos',
      }),
    );

    const dateFilter = getLeaderboardDateFilter(timeRange, now);

    // Fetch leaderboard rows (excluding live quizzes so scoreboard only displays test quiz sessions)
    const quizBoard = await prisma.quizLeaderboard.findMany({
      where: {
        ...(timeRange === 'all' ? {} : { submittedAt: dateFilter }),
        subject: { notIn: ['live-quiz', 'live'] },
        testLevel: { notIn: ['live', 'Live'] },
      },
      orderBy: {
        submittedAt: 'asc',
      },
    });

    const completedQuizzes = await prisma.ongoingQuiz.findMany({
      where: {
        isCompleted: true,
        ...(timeRange === 'all' ? {} : { completedAt: dateFilter }),
      },
      select: {
        id: true,
        userId: true,
        totalQuestions: true,
        totalEarninginNaira: true,
        baseScore: true,
        accuracyBonus: true,
        speedBonus: true,
        streakMultiplier: true,
        adBonuses: true,
        accuracyPercent: true,
        correctAnswers: true,
        attemptedAnswers: true,
        answers: true,
        testLevel: true,
        quizTimeSeconds: true,
        quizTime: true,
        createdAt: true,
        completedAt: true,
      },
    });

    // Group user submissions
    const grouped = new Map<
      string,
      {
        userId: string;
        submittedAt: Date;
        totalScore: number | null;
        totalEarning: number;
        totalPoints: number | null;
        reward?: number | null;
        earning?: number | null;
        amountInNaira: number | null;
        totalQuestions: number | null;
        accuracy: number | null;
        correctAnswers: number | null;
        attemptedAnswers: number | null;
        quizTimeSeconds: number | null;
        quizTime: string | null;
        testLevel: string | null;
        createdAt: Date | null;
        rows: typeof quizBoard;
      }
    >();

    const matchedCompletedQuizIds = new Set<string>();

    for (const row of quizBoard) {
      // Groups same quiz session together
      const key = `${row.userId}_${new Date(row.submittedAt).toISOString()}`;

      if (!grouped.has(key)) {
        const matchingQuiz = completedQuizzes
          .filter((quiz) => String(quiz.userId) === String(row.userId) && quiz.completedAt)
          .sort(
            (left, right) =>
              Math.abs(left.completedAt!.getTime() - row.submittedAt.getTime()) -
              Math.abs(right.completedAt!.getTime() - row.submittedAt.getTime()),
          )[0];

        if (matchingQuiz) {
          matchedCompletedQuizIds.add(String(matchingQuiz.id));
        }

        const matchingQuizRows = matchingQuiz
          ? quizBoard.filter(
              (candidate) =>
                String(candidate.userId) === String(matchingQuiz.userId) &&
                Math.abs(
                  candidate.submittedAt.getTime() -
                    matchingQuiz.completedAt!.getTime(),
                ) <= 60_000,
            )
          : [];

        grouped.set(key, {
          userId: row.userId,
          submittedAt: row.submittedAt,
          totalScore: row.score ?? null,
          totalEarning: 0,
          totalPoints: matchingQuiz
            ? calculateCompletedQuizTotalPoints(matchingQuiz)
            : null,
          amountInNaira: matchingQuiz?.totalEarninginNaira ?? null,
          totalQuestions: matchingQuiz?.totalQuestions ?? null,
          accuracy: matchingQuiz
            ? calculateCompletedQuizAccuracy(matchingQuiz, matchingQuizRows)
            : null,
          correctAnswers: matchingQuiz?.correctAnswers ?? null,
          attemptedAnswers: matchingQuiz?.attemptedAnswers ?? null,
          quizTimeSeconds: row.quizTimeSeconds ?? matchingQuiz?.quizTimeSeconds ?? null,
          quizTime: row.quizTime ?? matchingQuiz?.quizTime ?? null,
          testLevel: matchingQuiz?.testLevel ?? null,
          createdAt: matchingQuiz?.createdAt ?? null,
          rows: [],
        });
      }

      const current = grouped.get(key)!;

      current.totalEarning += Number(row.earning || 0);
      if (current.totalScore === null) current.totalScore = row.score ?? null;
      if (current.quizTimeSeconds === null) current.quizTimeSeconds = row.quizTimeSeconds ?? null;
      if (current.quizTime === null) current.quizTime = row.quizTime ?? null;

      current.rows.push(row);
    }

    grouped.forEach((entry) => {
      if (entry.totalPoints != null && entry.totalPoints > 0) {
        entry.totalEarning = entry.totalPoints;
      } else if (entry.totalPoints === null) {
        entry.totalPoints = entry.totalEarning;
      }
      entry.reward = entry.totalPoints ?? entry.totalEarning;
      entry.earning = entry.totalPoints ?? entry.totalEarning;
      entry.amountInNaira =
        calculatePointsAmountInNaira(entry.totalPoints, pointsToNairaRate) ??
        entry.amountInNaira;
    });

    for (const quiz of completedQuizzes) {
      if (matchedCompletedQuizIds.has(String(quiz.id))) continue;

      const quizRows = quizBoard.filter(
        (row) =>
          String(row.userId) === String(quiz.userId) &&
          quiz.completedAt != null &&
          Math.abs(row.submittedAt.getTime() - quiz.completedAt.getTime()) <=
            60_000,
      );

      const entry = buildLeaderboardEntryFromCompletedQuiz(quiz, quizRows);
      entry.amountInNaira =
        calculatePointsAmountInNaira(entry.totalPoints, pointsToNairaRate) ??
        entry.amountInNaira;
      grouped.set(`${quiz.userId}_${quiz.id}`, entry);
    }

    // Query completed Live Quizzes and Live Quiz attempts for the leaderboard ledger
    const [liveAttempts, liveLeaderboard, ongoingLiveList] = await Promise.all([
      prisma.liveQuizAttempt.findMany({
        where: {
          isCompleted: true,
          ...(timeRange === 'all' ? {} : { createdAt: dateFilter }),
        },
      }),
      prisma.liveQuizLeaderboard.findMany({
        where: {
          ...(timeRange === 'all' ? {} : { createdAt: dateFilter }),
        },
      }),
      prisma.ongoingLiveQuiz.findMany({
        where: {
          completed: true,
          ...(timeRange === 'all' ? {} : { updatedAt: dateFilter }),
        },
      }),
    ]);

    const liveLeaderboardByQuizUser = new Map<string, (typeof liveLeaderboard)[0]>();
    for (const row of liveLeaderboard) {
      liveLeaderboardByQuizUser.set(`${row.userId}_${row.quizId}`, row);
    }

    const liveQuestionsMeta = new Map<string, any>();
    for (const ongoing of ongoingLiveList) {
      const questions = (ongoing.questions as any[]) || [];
      for (const q of questions) {
        if (q && q.quizId && !liveQuestionsMeta.has(q.quizId)) {
          liveQuestionsMeta.set(q.quizId, q);
        }
      }
    }

    const processedLiveKeys = new Set<string>();

    for (const attempt of liveAttempts) {
      const pairKey = `${attempt.userId}_${attempt.quizId}`;
      processedLiveKeys.add(pairKey);

      const liveLead = liveLeaderboardByQuizUser.get(pairKey);
      const questionMeta = liveQuestionsMeta.get(attempt.quizId);

      const isWinner = Boolean(attempt.isWinner || liveLead?.isWinner);
      const isRight = Boolean(isWinner || questionMeta?.isCorrect === true);
      const score = isRight ? 1 : 0;
      const accuracy = isRight ? 100 : 0;
      const consolationPoints = 500;
      const consolationNaira = consolationPoints / pointsToNairaRate;

      let pointsEquivalent = consolationPoints;
      if (isWinner) {
        const prizeNaira = Number(attempt.earning || liveLead?.unitPrize || 0);
        pointsEquivalent = prizeNaira > 0 ? prizeNaira * pointsToNairaRate : pointsToNairaRate;
      }

      const startTime = attempt.startedAt || questionMeta?.quizScheduleDate || attempt.createdAt;
      const endTime = attempt.completedAt || liveLead?.quizDate || questionMeta?.quizFinishDate || attempt.createdAt;
      const formattedDuration = formatDurationWindow(startTime, endTime);
      const diffSec = Math.max(1, Math.round(Math.abs(new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000));
      const submittedAt = liveLead?.quizDate || attempt.completedAt || attempt.createdAt;

      const liveEntry: Record<string, any> = {
        userId: String(attempt.userId),
        submittedAt,
        totalScore: score,
        score,
        totalEarning: pointsEquivalent,
        totalPoints: pointsEquivalent,
        reward: pointsEquivalent,
        amountInNaira: isWinner ? (attempt.earning || liveLead?.unitPrize || 0) : consolationNaira,
        totalQuestions: 1,
        accuracy,
        correctAnswers: score,
        attemptedAnswers: 1,
        quizTimeSeconds: diffSec,
        quizTime: formattedDuration,
        testLevel: 'Live Quiz',
        createdAt: startTime,
        rows: [
          {
            quizId: attempt.quizId,
            testLevel: 'Live Quiz',
            quizTime: formattedDuration,
            earning: pointsEquivalent,
            submittedAt,
            selectedAnswer: null,
            correctAnswer: liveLead?.answer || questionMeta?.correctAnswer || null,
          },
        ],
      };

      grouped.set(`live_${pairKey}_${new Date(submittedAt).toISOString()}`, liveEntry as any);
    }

    for (const lead of liveLeaderboard) {
      const pairKey = `${lead.userId}_${lead.quizId}`;
      if (processedLiveKeys.has(pairKey)) continue;

      const questionMeta = liveQuestionsMeta.get(lead.quizId);
      const isWinner = Boolean(lead.isWinner);
      const isRight = Boolean(isWinner || questionMeta?.isCorrect === true);
      const score = isRight ? 1 : 0;
      const accuracy = isRight ? 100 : 0;
      const consolationPoints = 500;
      const consolationNaira = consolationPoints / pointsToNairaRate;

      let pointsEquivalent = consolationPoints;
      if (isWinner) {
        const prizeNaira = Number(lead.unitPrize || 0);
        pointsEquivalent = prizeNaira > 0 ? prizeNaira * pointsToNairaRate : pointsToNairaRate;
      }

      const startTime = questionMeta?.quizScheduleDate || lead.createdAt;
      const endTime = lead.quizDate || questionMeta?.quizFinishDate || lead.createdAt;
      const formattedDuration = formatDurationWindow(startTime, endTime);
      const diffSec = Math.max(1, Math.round(Math.abs(new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000));
      const submittedAt = lead.quizDate || lead.createdAt;

      const liveEntry: Record<string, any> = {
        userId: String(lead.userId),
        submittedAt,
        totalScore: score,
        score,
        totalEarning: pointsEquivalent,
        totalPoints: pointsEquivalent,
        reward: pointsEquivalent,
        amountInNaira: isWinner ? (lead.unitPrize || 0) : consolationNaira,
        totalQuestions: 1,
        accuracy,
        correctAnswers: score,
        attemptedAnswers: 1,
        quizTimeSeconds: diffSec,
        quizTime: formattedDuration,
        testLevel: 'Live Quiz',
        createdAt: startTime,
        rows: [
          {
            quizId: lead.quizId,
            testLevel: 'Live Quiz',
            quizTime: formattedDuration,
            earning: pointsEquivalent,
            submittedAt,
            selectedAnswer: null,
            correctAnswer: lead.answer,
          },
        ],
      };

      grouped.set(`live_${pairKey}_${new Date(submittedAt).toISOString()}`, liveEntry as any);
    }

    // Convert to array
    const leaderboard: Array<Record<string, any>> = Array.from(
      grouped.values(),
    );

    // Resolve usernames in a single query
    const numericUserIds = Array.from(
      new Set(leaderboard.map((entry) => Number(entry.userId))),
    ).filter((id) => Number.isFinite(id));

    const users = numericUserIds.length
      ? await prisma.user.findMany({
          where: { id: { in: numericUserIds } },
          select: { id: true, username: true },
        })
      : [];

    const usernameById = new Map(
      users.map((user) => [String(user.id), user.username]),
    );

    for (const entry of leaderboard) {
      const firstRow = entry.rows[0] ?? {};

      entry.username = usernameById.get(String(entry.userId)) ?? null;
      entry.score = entry.totalScore;
      if (entry.accuracy === null || entry.accuracy === undefined) {
        entry.accuracy = calculateLeaderboardAccuracy(entry.rows);
      }
      entry.time = firstRow.quizTime ?? entry.quizTime ?? null;
      entry.testLevel = firstRow.testLevel ?? entry.testLevel ?? null;
      const definitivePoints = entry.totalPoints ?? entry.totalEarning ?? entry.reward;
      entry.reward = definitivePoints;
      entry.totalEarning = definitivePoints;
      entry.earning = definitivePoints;
    }

    leaderboard.forEach((entry) => {
      if (entry.accuracy === null || entry.accuracy === undefined) {
        const comparableRows = entry.rows.filter(
          (answer) =>
            typeof answer.selectedAnswer === 'string' &&
            answer.selectedAnswer.trim().length > 0 &&
            typeof answer.correctAnswer === 'string' &&
            answer.correctAnswer.trim().length > 0,
        );
        const correctAnswers = comparableRows.filter(
          (answer) => answer.selectedAnswer === answer.correctAnswer,
        ).length;
        if (entry.correctAnswers === null || entry.correctAnswers === undefined) {
          entry.correctAnswers = comparableRows.length ? correctAnswers : null;
        }
        entry.attemptedAnswers = entry.rows.length;
        entry.accuracy =
          comparableRows.length > 0
            ? Math.round((correctAnswers / comparableRows.length) * 100)
            : entry.totalQuestions && typeof entry.correctAnswers === 'number'
              ? Math.round((entry.correctAnswers / entry.totalQuestions) * 100)
              : null;
      }
    });

    // Sort leaderboard
    leaderboard.sort((a, b) => {
      // Highest score first
      if (b.totalScore !== a.totalScore) {
        return b.totalScore - a.totalScore;
      }

      // Faster time taken breaks score ties
      const aTime = getLeaderboardQuizTimeSeconds(a) ?? Number.POSITIVE_INFINITY;
      const bTime = getLeaderboardQuizTimeSeconds(b) ?? Number.POSITIVE_INFINITY;
      if (aTime !== bTime) {
        return aTime - bTime;
      }

      // Earlier submission wins remaining ties
      return (
        new Date(a.submittedAt).getTime() - new Date(b.submittedAt).getTime()
      );
    });

    const scoresByUser = new Map<string, number[]>();
    const quizTimesByUser = new Map<string, number[]>();
    leaderboard.forEach((entry) => {
      const key = String(entry.userId);
      const scores = scoresByUser.get(key) ?? [];
      if (entry.totalScore !== null) scores.push(entry.totalScore);
      scoresByUser.set(key, scores);

      const quizTimeSeconds = getLeaderboardQuizTimeSeconds(entry);
      if (quizTimeSeconds !== null) {
        const quizTimes = quizTimesByUser.get(key) ?? [];
        quizTimes.push(quizTimeSeconds);
        quizTimesByUser.set(key, quizTimes);
      }
    });

    const averageScoreByUser = new Map<string, number>();
    scoresByUser.forEach((scores, userId) => {
      averageScoreByUser.set(
        userId,
        scores.length
          ? scores.reduce((total, score) => total + score, 0) / scores.length
          : -Infinity,
      );
    });

    const averageQuizTimeByUser = new Map<string, number | null>();
    quizTimesByUser.forEach((quizTimes, userId) => {
      averageQuizTimeByUser.set(
        userId,
        quizTimes.reduce((total, quizTime) => total + quizTime, 0) / quizTimes.length,
      );
    });

    const rankedUsers = rankLeaderboardUsers(
      [...averageScoreByUser.entries()].map(([userId, averageScore]) => ({
        userId,
        averageScore,
        averageQuizTimeSeconds: averageQuizTimeByUser.get(userId) ?? null,
      })),
    );
    const positionByUser = new Map(
      rankedUsers.map(({ userId, position }) => [userId, position]),
    );

    leaderboard.sort((left, right) => {
      const positionDifference =
        positionByUser.get(String(left.userId))! -
        positionByUser.get(String(right.userId))!;
      if (positionDifference !== 0) return positionDifference;
      const leftTime = getLeaderboardQuizTimeSeconds(left) ?? Number.POSITIVE_INFINITY;
      const rightTime = getLeaderboardQuizTimeSeconds(right) ?? Number.POSITIVE_INFINITY;
      if (leftTime !== rightTime) return leftTime - rightTime;
      return new Date(right.submittedAt).getTime() - new Date(left.submittedAt).getTime();
    });

    leaderboard.forEach((entry) => {
      entry.position = positionByUser.get(String(entry.userId));
    });

    let scopedUsers: Array<{
      id: number;
      username: string | null;
      createdAt?: Date;
    }>;

    if (view === 'leaderboard') {
      scopedUsers = await prisma.user.findMany({
        select: { id: true, username: true },
        orderBy: { username: 'asc' },
      });
    } else {
      const numericUserId = Number(options.userId);
      if (!options.userId || !Number.isFinite(numericUserId)) return [];

      if (view === 'my-score') {
        scopedUsers = await prisma.user.findMany({
          where: { id: numericUserId },
          select: { id: true, username: true },
        });
      } else {
        const [referrals, challengeInvites] = await Promise.all([
          prisma.referral.findMany({
            where: { referrerId: numericUserId },
            select: { refereeId: true },
          }),
          prisma.challengeInvite.findMany({
            where: { senderId: numericUserId },
            select: { receiverId: true },
          }),
        ]);

        const inviteeIds = [
          ...new Set([
            ...referrals.map((referral) => referral.refereeId),
            ...challengeInvites.map((invite) => invite.receiverId),
          ]),
        ];

        scopedUsers = inviteeIds.length
          ? await prisma.user.findMany({
              where: { id: { in: inviteeIds } },
              select: { id: true, username: true },
              orderBy: { username: 'asc' },
            })
          : [];
      }
    }

    const scopedUserIds = new Set(scopedUsers.map((user) => String(user.id)));
    const scopedLeaderboard = leaderboard.filter((entry) =>
      scopedUserIds.has(String(entry.userId)),
    );

    const completeLeaderboard = sortLeaderboardByPosition(
      addLeaderboardUsersWithoutActivity(scopedLeaderboard, scopedUsers),
    );

    if (view !== 'leaderboard') return completeLeaderboard;

    const viewerId = Number(options.userId);
    if (!options.userId || !Number.isFinite(viewerId)) {
      return addLeaderboardInviteeFlags(completeLeaderboard, []);
    }

    const [referrals, challengeInvites] = await Promise.all([
      prisma.referral.findMany({
        where: { referrerId: viewerId },
        select: { refereeId: true },
      }),
      prisma.challengeInvite.findMany({
        where: { senderId: viewerId },
        select: { receiverId: true },
      }),
    ]);

    const inviteeIds = [
      ...referrals.map((referral) => referral.refereeId),
      ...challengeInvites.map((invite) => invite.receiverId),
    ];

    return addLeaderboardInviteeFlags(completeLeaderboard, inviteeIds);
  } catch (error) {
    throw new HttpException(
      error?.message || 'Failed to fetch leaderboard',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }
}

// async getLiveQuizLeaderboard() {
//   try {
//     const quiz_board = await prisma.liveQuizLeaderboard.findMany({
//     });

//     return quiz_board;

//   } catch(error) {
//     throw new HttpException(
//       error?.message || 'Failed to fetch live quiz leaderboard',
//       HttpStatus.INTERNAL_SERVER_ERROR,
//     )
//   }
// }

// Fetch current state of ongoing quiz with answers
async getOngoingQuizAnswers(userId: number) {
  try {
            const now = new Date(
    new Date().toLocaleString("en-US", {
      timeZone: "Africa/Lagos",
    })
  );
    const ongoingQuiz = await prisma.ongoingQuiz.findFirst({
      where: {
        userId,
        isCompleted: false,
        expiresAt: { gt: now },
      },
    });

    if (!ongoingQuiz) {
      throw new HttpException(
        'No active quiz session found.',
        HttpStatus.NOT_FOUND,
      );
    }

    const answers = ongoingQuiz.answers as unknown as UserAnswer[];

    return {
      data: {
        ongoingQuizId: ongoingQuiz.id,
        totalAnswered: answers.length,
        totalQuestions: ongoingQuiz.totalQuestions,
        currentIndex: ongoingQuiz.currentIndex,
        timeRemaining: ongoingQuiz.timeRemaining,
        expiresAt: ongoingQuiz.expiresAt,
        // Always returned in submit_format shape
        responses: answers.map(({ quizId, selectedAnswer }) => ({
          quizId,
          selectedAnswer,
        })),
      },
      message: 'success',
      success: true,
    };
  } catch (error) {
    if (error instanceof HttpException) throw error;

    throw new HttpException(
      error?.message || 'Failed to fetch quiz answers',
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }
}

  async updateLiveQuiz(updateData: any, id: string) {
    try {
      const response = await firstValueFrom(
        this.httpService.patch(`${this.liveQuizGoBaseUrl}/live/${id}`, updateData),
      );
      this.eventEmitter.emit('liveQuiz.changed', { action: 'updated', id });
      return response.data;
    } catch (error) {
      this.rethrowGoProxyError(error, 'Failed to update live quiz');
    }
  }

  async getAllCategory() {
    const response = await firstValueFrom(
      this.httpService.get(`${this.baseUrl}/categories`),
    );
    return response.data;
  }

  async deleteLiveQuiz(id: string) {
    try {
      const response = await firstValueFrom(
        this.httpService.delete(`${this.liveQuizGoBaseUrl}/live/${id}`),
      );
      this.eventEmitter.emit('liveQuiz.changed', { action: 'deleted' });
      return response.data;
    } catch (error) {
      this.rethrowGoProxyError(error, 'Failed to delete live quiz');
    }
  }

  async closeExpiredLiveQuizSessions(): Promise<number> {
    const sessions = await prisma.ongoingLiveQuiz.findMany({
      where: { completed: false },
    });

    if (!sessions.length) {
      return 0;
    }

    const now = this.getLagosNow();
    let closed = 0;

    for (const session of sessions) {
      const questions = (session.questions as any[]) || [];
      if (!questions.length) {
        continue;
      }

      const allFinished = questions.every((question) => {
        const finishAt = this.toDate(
          question?.quizFinishDate ?? question?.quizScheduleDate,
        );
        return finishAt ? now >= finishAt : false;
      });

      if (!allFinished) {
        continue;
      }

      try {
        await this.submitLiveQuiz(String(session.userId));
        closed += 1;
      } catch (error) {
        this.logger.warn(
          `Failed to auto-close live quiz session for user ${session.userId}: ${error?.message}`,
        );
      }
    }

    return closed;
  }

  async createQuizCategory(createQuizCategoryData: CreateQuizCategoryDto) {
    const response = await firstValueFrom(
      this.httpService.post(
        `${this.baseUrl}/create-category`,
        createQuizCategoryData,
      ),
    );
    return response.data;
  }

  async getQuiz(id: string) {
    const response = await firstValueFrom(
      this.httpService.get(`${this.baseUrl}/get/${id}`),
    );
    return response.data;
  }

  async getAllQuiz() {
    const response = await firstValueFrom(
      this.httpService.get(`${this.baseUrl}/getall`),
    );
    return response.data;
  }

  async updateQuiz(id: string, updateData: any) {
    const response = await firstValueFrom(
      this.httpService.patch(`${this.baseUrl}/update/${id}`, updateData),
    );
    return response.data;
  }

  async deleteQuiz(id: string) {
    const response = await firstValueFrom(
      this.httpService.delete(`${this.baseUrl}/delete/${id}`),
    );
    return response.data;
  }
}
