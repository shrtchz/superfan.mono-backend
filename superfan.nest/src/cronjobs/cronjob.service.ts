import { Injectable, Logger, NotFoundException, Inject, forwardRef } from "@nestjs/common";
import { Cron, CronExpression, SchedulerRegistry } from "@nestjs/schedule";
import { randomBytes } from "crypto";
import { subMinutes } from 'date-fns';
import { NotificationService } from "../notification/notification.service";
import { prisma } from "../prisma/prisma";
import { QuizService } from "../quiz/quiz.service";
import { UserService } from "../user/user.service";
import { VersusService } from "../versus/versus.service";

@Injectable()
export class CronJobService {
    private readonly logger = new Logger(CronJobService.name);

    constructor(
        private readonly notificationService: NotificationService,
        @Inject(forwardRef(() => UserService))
        private readonly userService: UserService,
        private readonly quizService: QuizService,
        private readonly schedulerRegistry: SchedulerRegistry,
        private readonly versusService: VersusService,
    ) {}

    @Cron(CronExpression.EVERY_10_SECONDS)
    async handleVersusExpirySweep() {
        try {
            await this.versusService.sweepExpiredRequests();
        } catch (error: any) {
            this.logger.error(`Error sweeping expired versus requests: ${error.message}`);
        }
    }

    @Cron(CronExpression.EVERY_MINUTE)
    async handleVersusJackpotAlertDispatch() {
        try {
            await this.versusService.dispatchDueJackpotAlerts();
        } catch (error: any) {
            this.logger.error(`Error dispatching versus jackpot alerts: ${error.message}`);
        }
    }

    @Cron(CronExpression.EVERY_10_MINUTES)
    async handleSubscriptionExpirySweep() {
        try {
            const count = await this.userService.sweepExpiredSubscriptions();
            if (count > 0) {
                this.logger.log(`Subscription expiry sweep: expired ${count} unrenewed subscriptions.`);
            }
        } catch (error: any) {
            this.logger.error(`Error sweeping expired subscriptions: ${error.message}`);
        }
    }

    @Cron(CronExpression.EVERY_DAY_AT_11AM)
    async sendDailyQuizNotification() {
        this.logger.log('Sending daily quiz notifications...');

        const result = await this.userService.findAllUsers();
        const users = result.data;
        const clientUsers = users.filter((user) => user.roleName === 'client');

        await Promise.all(
            clientUsers.map((user) =>
                this.notificationService.quizReminder(user.id),
            ),
        );

        this.logger.log(`Daily quiz notifications sent to ${clientUsers.length} users.`);
    }

      @Cron('0 21 * * *', { timeZone: 'Africa/Lagos' })
      async sendStreakEndingSoonNotifications() {
        try {
          const dateParts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Lagos',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).formatToParts(new Date());
          const datePart = (type: string) => dateParts.find((part) => part.type === type)?.value;
          const year = Number(datePart('year'));
          const month = Number(datePart('month'));
          const day = Number(datePart('day'));
          const todayStart = new Date(Date.UTC(year, month - 1, day) - 60 * 60 * 1000);
          const yesterdayStart = new Date(todayStart.getTime() - 24 * 60 * 60 * 1000);

          const users = await prisma.user.findMany({
            where: {
              roleName: 'client',
              dailyStreak: { gt: 0 },
              lastStreakDate: { gte: yesterdayStart, lt: todayStart },
            },
            select: { id: true, dailyStreak: true },
          });

          let sent = 0;
          for (const user of users) {
            const alreadySent = await prisma.notification.findFirst({
              where: {
                userId: user.id,
                type: 'streak_ending_soon',
                createdAt: { gte: todayStart },
              },
              select: { id: true },
            });
            if (alreadySent) continue;

            await this.notificationService.streakEndingSoon(user.id, user.dailyStreak);
            sent += 1;
          }

          this.logger.log(`Streak-ending-soon notifications sent to ${sent} users.`);
        } catch (error) {
          this.logger.error('Streak-ending-soon notification cron failed', error?.stack);
        }
      }

    @Cron(CronExpression.EVERY_MINUTE)
    async sendLiveQuizStartingSoonNotifications() {
        this.logger.log('Checking for live quizzes starting soon...');
        try {
            const response: any = await this.quizService.getAllLiveQuiz();
            const payload = response?.data?.data ?? response?.data ?? response ?? {};
            const quizzes = Array.isArray(payload) ? payload : [];
            if (!quizzes.length) return;

            const now = new Date();
            // Kickoff window: between 1 minute (60,000ms) and 5 minutes (300,000ms)
            const minWindowMs = 60 * 1000;
            const maxWindowMs = 5 * 60 * 1000;

            const upcoming = quizzes
                .map((quiz: any) => {
                    const raw = quiz?.quizScheduleDate ?? quiz?.scheduleDate ?? quiz?.startDate;
                    const schedule = raw ? new Date(String(raw)) : null;
                    if (!schedule || Number.isNaN(schedule.getTime())) return null;
                    const diffMs = schedule.getTime() - now.getTime();
                    // Must be between 1 min and 5 mins before start
                    if (diffMs < minWindowMs || diffMs > maxWindowMs) return null;
                    return { minutes: Math.max(1, Math.round(diffMs / 60000)) };
                })
                .filter((entry: any) => entry !== null);

            if (!upcoming.length) return;

            const result = await this.userService.findAllUsers();
            const clientUsers = (result.data ?? []).filter((user: any) => user.roleName === 'client');
            // Only dedup within the last 30 minutes so users get alerts for each distinct live quiz
            const cutoff = new Date(Date.now() - 30 * 60 * 1000);

            const targetUsers: number[] = [];
            for (const user of clientUsers) {
                const recent = await prisma.notification.count({
                    where: {
                        userId: user.id,
                        type: 'live_quiz_starting_soon',
                        createdAt: { gte: cutoff },
                    },
                });
                if (recent === 0) targetUsers.push(user.id);
            }

            if (!targetUsers.length) return;

            const minutes = Math.min(...upcoming.map((entry: any) => entry.minutes));
            await this.notificationService.liveQuizStartingSoon(targetUsers, minutes);
            this.logger.log(`Live-quiz-starting-soon notifications sent to ${targetUsers.length} users.`);
        } catch (error) {
            this.logger.error(
                'Live quiz starting soon cron failed',
                (error as any)?.stack,
            );
        }
    }

    @Cron(CronExpression.EVERY_MINUTE)
    async activateScheduledStreams() {
        try {
            const now = new Date();
            const dueStreams = await prisma.stream.findMany({
                where: {
                    status: { in: ['pre-recorded', 'scheduled'] },
                    scheduledDate: { lte: now },
                },
            });

            for (const dueStream of dueStreams) {
                let broadcastId = dueStream.broadcastId;
                if (!broadcastId) {
                    const candidate = dueStream.recordedVideoUrl || dueStream.streamUrl;
                    if (candidate) {
                        const watchMatch = candidate.match(/[?&]v=([^?&/]+)/i);
                        const shortMatch = candidate.match(/youtu\.be\/([^?&/]+)/i);
                        const embedMatch = candidate.match(/youtube\.com\/embed\/([^?&/]+)/i);
                        if (watchMatch?.[1]) {
                            broadcastId = watchMatch[1];
                        } else if (shortMatch?.[1]) {
                            broadcastId = shortMatch[1];
                        } else if (embedMatch?.[1]) {
                            broadcastId = embedMatch[1];
                        } else if (/^[A-Za-z0-9_-]{8,}$/.test(candidate) && !candidate.includes('/')) {
                            broadcastId = candidate;
                        }
                    }
                }

                await prisma.stream.update({
                    where: { id: dueStream.id },
                    data: {
                        status: 'live',
                        isActive: true,
                        ...(broadcastId ? { broadcastId } : {}),
                    },
                });

                const allUsers = await this.userService.findAllUsers().catch(() => ({ data: [] }));
                const clientUsers = (allUsers.data ?? []).filter((u: any) => u.active !== false);
                if (clientUsers.length) {
                    await this.notificationService
                        .streamGoingLive(
                            clientUsers.map((u: any) => u.id),
                            dueStream.title || 'Livestream',
                        )
                        .catch(() => undefined);
                }
                this.logger.log(`Scheduled stream ${dueStream.id} ("${dueStream.title}") transitioned to live.`);
            }
        } catch (error: any) {
            this.logger.error(`Error activating scheduled streams: ${error?.message}`);
        }
    }

    @Cron(CronExpression.EVERY_5_MINUTES)
    async sendStreamEndingSoonNotifications() {
        this.logger.log('Checking for live streams ending soon...');
        try {
            const now = new Date();
            const soonWindowMs = 10 * 60 * 1000;

            const streams = await prisma.stream.findMany({
                where: { status: 'live' },
                select: {
                    id: true,
                    title: true,
                    scheduledDate: true,
                    createdAt: true,
                    duration: true,
                },
            });

            const endingSoon: Array<{ title: string; minutes: number }> = [];
            for (const stream of streams) {
                const durationSec = Number(stream.duration);
                if (!durationSec || Number.isNaN(durationSec) || durationSec <= 0) continue;
                const start = stream.scheduledDate ?? stream.createdAt;
                const end = new Date(start.getTime() + durationSec * 1000);
                const diffMs = end.getTime() - now.getTime();
                if (diffMs <= 0 || diffMs > soonWindowMs) continue;
                endingSoon.push({
                    title: stream.title || 'Livestream',
                    minutes: Math.max(1, Math.round(diffMs / 60000)),
                });
            }

            if (!endingSoon.length) return;

            const minutes = Math.min(...endingSoon.map((entry) => entry.minutes));
            const result = await this.userService.findAllUsers();
            const clientUsers = (result.data ?? []).filter((user: any) => user.roleName === 'client');
            const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

            const targetUsers: number[] = [];
            for (const user of clientUsers) {
                const recent = await prisma.notification.count({
                    where: {
                        userId: user.id,
                        type: 'stream_ending_soon',
                        createdAt: { gte: cutoff },
                    },
                });
                if (recent === 0) targetUsers.push(user.id);
            }

            if (!targetUsers.length) return;

            await this.notificationService.streamEndingSoon(targetUsers, endingSoon[0].title, minutes);
            this.logger.log(`Stream-ending-soon notifications sent to ${targetUsers.length} users.`);
        } catch (error) {
            this.logger.error(
                'Stream ending soon cron failed',
                (error as any)?.stack,
            );
        }
    }
async handleDeleteInactiveSubscription() {
  console.log('Running delete inactive subscription job at', new Date().toISOString());
  const fiveMinutesAgo = subMinutes(new Date(), 5);

  await prisma.subscription.deleteMany({
    where: {
      status: {
        in: ['PENDING', 'PENDING_AUTHORIZATION'],
      },
      startDate: {
        lte: fiveMinutesAgo,
      },
    },
  });
}

    @Cron(CronExpression.EVERY_10_HOURS)
  async handleMonthlyDebit() {
    const today = new Date();

    // Find subscriptions due today
    const subscriptions = await prisma.subscription.findMany({
      where: {
        status: 'ACTIVE',
      },
    });

    for (const sub of subscriptions) {
      const lastDebit = await prisma.subscriptionDebit.findFirst({
        where: { subscriptionId: sub.id },
        orderBy: { createdAt: 'desc' },
      });

      const shouldDebit =
        !lastDebit ||
        this.isDueForDebit(lastDebit.createdAt, today);

      if (!shouldDebit) continue;

      const paymentReference = `SUB_${Date.now()}${Math.floor(Math.random() * 1000)}`;

      // check if paymentReference alreeady existed
      const payment_ref_exists = await prisma.subscriptionDebit.findUnique({
        where: {paymentReference}
      })

      if(payment_ref_exists) {
        throw new NotFoundException('payment reference already exists')
      }

      // Save pending debit
      await prisma.subscriptionDebit.create({
        data: {
          subscriptionId: sub.id,
          amount: sub.debitAmount,
          debitDate: today,
          paymentReference,
          status: 'PENDING',
        },
      });

      let userDetails = await prisma.user.findFirst({
        where: { id: sub.userId },
      });

      if (!userDetails) {
        this.logger.warn(`User not found for subscription ${sub.id}`);
        continue;
      }

      // Call Monnify debit API (Now moved to Go)
      // await this.monnifyService.debitMandate({
      //   paymentReference,
      //   mandateCode: sub.mandateCode,
      //   debitAmount: sub.debitAmount,
      //   narration: 'Superfan Subscription monthly debit',
      //   customerEmail: userDetails.email,
      // });
    }
  }

// @Cron(CronExpression.EVERY_5_MINUTES)
async handleExpiredQuizzes() {
  this.logger.log('Checking for expired ongoing quizzes...');

  const now = new Date();

  const deletedQuizzes = await prisma.ongoingQuiz.deleteMany({
    where: {
      isCompleted: false,
      expiresAt: { lte: now },
    },
  });

  if (deletedQuizzes.count > 0) {
    this.logger.log(`Deleted ${deletedQuizzes.count} expired quizzes.`);
  }
}

@Cron(CronExpression.EVERY_10_MINUTES)
  async handleAutoSubmitQuiz() {
    try {
      // Same Lagos wall-clock convention as QuizService.submitQuiz's expiry
      // guard, so a quiz selected here is also accepted at submit time.
      const now = new Date(
        new Date().toLocaleString('en-US', {
          timeZone: 'Africa/Lagos',
        }),
      );

      // 1. Find expired quizzes
      const expiredQuizzes = await prisma.ongoingQuiz.findMany({
  where: {
    isCompleted: false,
    OR: [
      // Normal quizzes
      {
        isRandom: false,
        expiresAt: {
          lte: now,
        },
      },

      // Random quizzes
      {
        isRandom: true,
        quizAttempt: {
          is: {
            isStarted: true,
            expiresAt: {
              lte: now,
            },
          },
        },
      },
    ],
  },
  include: {
    quizAttempt: true,
  },
});

      if (!expiredQuizzes.length) {
        return;
      }

      this.logger.log(
        `Found ${expiredQuizzes.length} expired quizzes`,
      );

      for (const quiz of expiredQuizzes) {
        try {
          // 2. Parse answers
          const answers =
            typeof quiz.answers === 'string'
              ? JSON.parse(quiz.answers)
              : quiz.answers;

          // Skip if no answers - delete unattempted quiz so it does not falsely count against the user's daily limit
          if (!Array.isArray(answers) || answers.length === 0) {
            this.logger.warn(
              `Deleting unattempted expired quiz ${quiz.id} (no answers)`,
            );

            await prisma.ongoingQuiz.delete({
              where: { id: quiz.id },
            });

            continue;
          }

          // 3. Build responses payload
          const responses = answers.map((answer: any) => ({
            quizId: answer.quizId,
            selectedAnswer: answer.selectedAnswer,
          }));

          // 4. Calculate quiz time used
          // The session has already expired, so the user consumed the full
          // time limit. `timeRemaining` is never decremented by Go v2 answer
          // saves, so deriving time from it would wrongly report 0.
          const totalTime = quiz.totalTime || 0;
          const timeUsed = Math.max(1, totalTime * 60);

          // 5. Submit quiz automatically
          await this.quizService.submitQuiz(
            String(quiz.userId),
            quiz.testQuiz,
            timeUsed,
            0, // ad bonuses
            responses,
          );

          this.logger.log(
            `Auto submitted quiz ${quiz.id} for user ${quiz.userId}`,
          );
        } catch (error) {
          if (error?.message === 'Quiz already submitted') {
            this.logger.warn(
              `Skipping quiz ${quiz.id} because it was already submitted`,
            );
            continue;
          }

          this.logger.error(
            `Failed to auto submit quiz ${quiz.id}`,
            error?.stack,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        'Quiz auto submit cron failed',
        error?.stack,
      );
    }
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleAutoCloseLiveQuizSessions() {
    try {
      const closed = await this.quizService.closeExpiredLiveQuizSessions();
      if (closed > 0) {
        this.logger.log(`Auto-closed ${closed} expired live quiz session(s).`);
      }
    } catch (error) {
      this.logger.error(
        'Live quiz auto-close cron failed',
        error?.stack,
      );
    }
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
async handleUpdateCryptoPrices() {
  try {
    this.logger.log('Updating cryptocurrency prices...');
//     const [usdtQuote, usdcQuote] = await Promise.all([
//   this.bitnobService.createPayoutQuote({
//     amount: '10',
//     country: 'NG',
//     from_asset: 'USDT',
//     reference: `PAYOUT-USDT-${randomBytes(8).toString('hex')}`,
//     source: 'offchain',
//     to_currency: 'NGN',
//   }),
//   this.bitnobService.createPayoutQuote({
//     amount: '10',
//     country: 'NG',
//     from_asset: 'USDC',
//     reference: `PAYOUT-USDC-${randomBytes(8).toString('hex')}`,
//     source: 'offchain',
//     to_currency: 'NGN',
//   }),
// ]);

// this.logger.log({ usdtQuote, usdcQuote }, 'Cryptocurrency prices updated successfully')
  } catch (error) {
    this.logger.error(
      'Failed to update cryptocurrency prices',
      error?.stack,
    );
  }
}

  
getAllCronJobs() {
  const jobs = this.schedulerRegistry.getCronJobs();
  jobs.forEach((value, key, map) => {
    let next;
    try {
      next = value.nextDate().toJSDate();
    } catch (e) {
      next = 'error: next fire date is in the past!';
    }
    this.logger.log(`job: ${key} -> next: ${next}`);
  });
}



// check if ongoingQuiz isExpired and iscompleted is false, 

  private isNextOneMinute(lastDate: Date, current: Date): boolean {
  const diffInMs = current.getTime() - lastDate.getTime();
  return diffInMs >= 60 * 1000; // 1 minute
}

private isDueForDebit(lastDate: Date, current: Date): boolean {
  const msIn30Days = 30 * 24 * 60 * 60 * 1000;
  return (current.getTime() - lastDate.getTime()) >= msIn30Days;
}
}

