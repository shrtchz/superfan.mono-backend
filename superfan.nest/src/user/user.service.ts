import { verifyToken } from '@clerk/backend';
import { timingSafeEqual } from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  forwardRef,
  HttpException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, TestLevel, User } from '@prisma/client';
import * as argon from 'argon2';
import { PostHog } from 'posthog-node';
import { ClerkService } from '../common/clerk/clerk.service';
import {
  accountBannedException,
  buildAccountBannedPayload,
} from '../common/auth/account-ban';
import { generateReferralCode } from '../common/shared/lib';
import {
  getCountrySearchFilters,
  normalizeCountryName,
} from '../common/utils/country.util';
import { PointsConversionUtil } from '../common/utils/points-conversion.util';
import { isValidQuizTimePair } from '../common/utils/quiz-time-rules';
import { ExchangeRateService } from '../common/services/exchange-rate.service';
import { generateFiveUniqueRandomNumbers } from '../common/utils/utils';
import { ElasticsearchService } from '../elasticsearch/elasticsearch.service';
import { ImageService } from '../image/image.service';
import { MailService } from '../mail/mail.service';
import { NotificationService } from '../notification/notification.service';

import { prisma } from '../prisma/prisma';
import {
	addDaysToLagosKey,
	computeDailyStreakTransition,
	FINALIZE_LOCK_NAMESPACE,
	formatLagosDateKey,
} from './daily-streak';
import { calculateTierStatistics, TierStatisticsResponse } from './tier-engine';
import { TaskService } from '../tasks/tasks.service';
import { ActivityType } from '../common/enums/task.enum';
import { WalletService } from '../wallet/wallet.service';
import {
  AuthDto,
  KycDto,
  LoginDto,
  SocialLoginDto,
  UpdateOnboardingDto,
  UpdateUserDto,
  VerifyEmailDto,
  VerifyBvnDto,
  VerifyNinDto,
  VerifyIdDocumentDto,
} from './dto/auth.dto';
import { PresenceGateway } from './gateway/presence.gateway';
import { DiditService, FileUploadInput } from './didit.service';
import { AccountCreationRateLimiterService } from './account-creation-rate-limiter.service';

type SyncUserMetadata = {
  referralCode?: string;
  ip_address?: string;
  location?: string;
  userAgent?: string;
  email?: string;
};

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);
  private static readonly MAX_VERIFICATION_ATTEMPTS = 5;
  private static readonly VERIFICATION_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
  private readonly verificationAttempts = new Map<
    string,
    { count: number; windowStart: number }
  >();

  private clearVerificationAttempts(email: string) {
    this.verificationAttempts.delete(String(email || '').trim().toLowerCase());
  }

  private assertVerificationAttemptsAllowed(email: string) {
    const key = String(email || '').trim().toLowerCase();
    const entry = this.verificationAttempts.get(key);
    if (!entry) return;
    if (
      Date.now() - entry.windowStart >
      UserService.VERIFICATION_ATTEMPT_WINDOW_MS
    ) {
      this.verificationAttempts.delete(key);
      return;
    }
    if (entry.count >= UserService.MAX_VERIFICATION_ATTEMPTS) {
      throw new HttpException(
        {
          statusCode: 429,
          error: 'Too Many Requests',
          message:
            'Too many invalid verification attempts. Please try again later.',
        },
        429,
      );
    }
  }

  private recordFailedVerificationAttempt(email: string) {
    const key = String(email || '').trim().toLowerCase();
    const now = Date.now();
    const existing = this.verificationAttempts.get(key);
    if (
      !existing ||
      now - existing.windowStart > UserService.VERIFICATION_ATTEMPT_WINDOW_MS
    ) {
      this.verificationAttempts.set(key, { count: 1, windowStart: now });
      return;
    }
    existing.count += 1;
    if (this.verificationAttempts.size > 1000) {
      for (const [entryKey, entry] of this.verificationAttempts) {
        if (now - entry.windowStart > UserService.VERIFICATION_ATTEMPT_WINDOW_MS) {
          this.verificationAttempts.delete(entryKey);
        }
      }
    }
  }

  constructor(
    private mail: MailService,
    @Inject(forwardRef(() => TaskService))
    private taskService: TaskService,
    private walletService: WalletService,
    private notificationService: NotificationService,
    private readonly eventEmitter: EventEmitter2,
    private readonly posthog: PostHog,
    private presenceGateway: PresenceGateway,
    private readonly es: ElasticsearchService,
    private readonly clerkService: ClerkService,
    private pointsConversionUtil: PointsConversionUtil,
    private readonly diditService: DiditService,
    private readonly imageService: ImageService,
    private readonly rateLimiter: AccountCreationRateLimiterService,
    private readonly exchangeRateService: ExchangeRateService,
  ) {}

  async signupUser(dto: AuthDto, ip?: string): Promise<any> {
    const clientIp = this.rateLimiter.normalizeIp(ip || dto.ip_address);
    const releaseRateLimit = await this.rateLimiter.checkAndReserve(clientIp);

    try {
      // ✅ Check if email already exists
      const existingEmail = await prisma.user.findUnique({
        where: { email: dto.email },
      });

      if (existingEmail) {
        throw new ForbiddenException('Email already in use');
      }

      // ✅ Check if phone already exists
      if (dto.phone) {
        const existingPhone = await prisma.user.findFirst({
          where: { phone: dto.phone },
        });

        if (existingPhone) {
          throw new ForbiddenException('Phone number already in use');
        }
      }

      // ✅ Check if username already exists
      const existingUsername = await prisma.user.findUnique({
        where: { username: dto.username },
      });

      if (existingUsername) {
        throw new ForbiddenException('Username already taken');
      }

      let referrer = null;

      if (dto.referralCode) {
        referrer = await prisma.user.findUnique({
          where: { referral_code: dto.referralCode.toUpperCase() },
        });

        if (!referrer) {
          throw new ForbiddenException('Invalid referral code');
        }
      }

      // ✅ Check if roleName already exists
      let role = await prisma.role.findFirst({
        where: { name: dto.roleName },
      });

      // If role does not exist, create it
      if (!role) {
        role = await prisma.role.create({
          data: {
            name: dto.roleName,
          },
        });
      }

      // Create user in Clerk first
      const normalizedPhone = dto.phone?.replace(/[\s\-()]/g, '').trim();
      const clerkPhoneNumber =
        normalizedPhone && /^\+[1-9]\d{6,14}$/.test(normalizedPhone)
          ? normalizedPhone
          : undefined;
      let createdClerkUserId: string;
      try {
        const createdClerkUser = await this.clerkService.getClient().users.createUser({
          emailAddress: [dto.email],
          password: dto.password,
          username: dto.username,
          firstName: dto.firstName,
          lastName: dto.lastName || '',
          ...(clerkPhoneNumber ? { phoneNumber: [clerkPhoneNumber] } : {}),
        });
        createdClerkUserId = createdClerkUser.id;
      } catch (err: any) {
        console.error('Failed to create user in Clerk:', err);
        throw new ForbiddenException(
          err.errors?.[0]?.longMessage ||
            err.errors?.[0]?.message ||
            err.message ||
            'Failed to create user in Clerk'
        );
      }

      const password = await argon.hash(dto.password);

      const referralCode = generateReferralCode(dto.firstName);

      const verificationCode = Math.floor(
        100000 + Math.random() * 900000,
      ).toString();

      const verificationExpiry = new Date(Date.now() + 10 * 60 * 1000);

      const user = await prisma.user.create({
        data: {
          clerkUserId: createdClerkUserId,
          email: dto.email,
          firstName: dto.firstName,
          lastName: dto.lastName,
          username: dto.username,
          password,
          phone: dto.phone,
          roleName: dto.roleName,
          login_method: 'clerk',
          subscriptionPlan: dto.subscriptionPlan || 'FREE',

          referral_code: referralCode,
          referredByCode: dto.referralCode,

          verificationCode,
          verificationCodeExpiry: verificationExpiry,
          active: false,
          ip_address: clientIp || null,
        },
      });

      // Create wallet for new user
      await prisma.wallet.create({
        data: {
          userId: user.id,
        },
      });

      /**
       * HANDLE REFERRAL
       */
      if (dto.referralCode) {
        await this.processReferralSignup(user, dto.referralCode);
      }

      try {
        this.posthog.capture({
          event: 'user_registered',
          // distinctId, sessionId, and request properties
          // are automatically included from the interceptor context
        });
      } catch (posthogError) {
        console.warn('PostHog capture failed during signup (non-fatal):', posthogError);
      }

      await prisma.user.update({
        where: { id: user.id },
        data: {
          userCode: user.id.toString().padStart(4, '0'),
        },
      });

      try {
        await this.mail.verifyEmail(dto.email, verificationCode, dto.firstName);
        await this.notificationService.otpCodeSent(user.id, verificationCode).catch(() => null);
      } catch (mailError) {
        console.warn('Verification email failed to queue during signup (non-fatal):', mailError);
      }

      return {
        message:
          'Signup successful. Please check your email to verify your account.',
        email: user.email,
        id: user.id,
        suscriptionPlan: user.subscriptionPlan,
      };
    } catch (error) {
      releaseRateLimit();
      console.error('Signup error:', error);
      if (error instanceof HttpException) {
        throw error;
      }
      throw new InternalServerErrorException(
        error instanceof Error ? error.message : 'Something went wrong'
      );
    }
  }

  async verifyEmailCode(dto: VerifyEmailDto): Promise<any> {
    try {
      const normalizedEmail = String(dto.email || '').trim().toLowerCase();
      const user = await prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      });

      if (!user) {
        throw new ForbiddenException('User not found');
      }

      this.assertVerificationAttemptsAllowed(normalizedEmail);

      const storedCode = String(user.verificationCode || '');
      const providedCode = String(dto.verificationCode || '');
      const codeMatches =
        storedCode.length > 0 &&
        storedCode.length === providedCode.length &&
        timingSafeEqual(Buffer.from(storedCode), Buffer.from(providedCode));
      if (!codeMatches) {
        this.recordFailedVerificationAttempt(normalizedEmail);
        throw new ForbiddenException('Invalid verification code');
      }

      if (!user.verificationCodeExpiry || user.verificationCodeExpiry <= new Date()) {
        throw new ForbiddenException('Verification code has expired');
      }

      this.clearVerificationAttempts(normalizedEmail);

      await prisma.user.update({
        where: { id: user.id },
        data: {
          active: true,
          verificationCode: null,
          verificationCodeExpiry: null,
        },
      });

      // Keep Clerk in sync when verification happens from a new tab/browser via backend OTP.
      let resolvedClerkUserId = user.clerkUserId || null;
      let clerkSignInToken: string | null = null;
      try {
        const clerkClient = this.clerkService.getClient();
        const clerkUser = resolvedClerkUserId
          ? await clerkClient.users.getUser(resolvedClerkUserId)
          : await this.clerkService.findByEmail(user.email);
        if (clerkUser?.id) {
          resolvedClerkUserId = clerkUser.id;
          if (!user.clerkUserId) {
            await prisma.user.update({
              where: { id: user.id },
              data: { clerkUserId: clerkUser.id },
            });
          }
        }
        const matchingEmail = clerkUser?.emailAddresses?.find(
          (address) =>
            String(address.emailAddress || '').toLowerCase() === normalizedEmail,
        );
        let targetEmailId = matchingEmail?.id || null;
        const clerkPrimaryEmailId =
          (clerkUser as any)?.primaryEmailAddressId ||
          (clerkUser as any)?.primary_email_address_id;
        if (matchingEmail?.id) {
          const needsVerified = matchingEmail.verification?.status !== 'verified';
          const needsPrimary =
            !clerkPrimaryEmailId || clerkPrimaryEmailId !== matchingEmail.id;
          if (needsVerified || needsPrimary) {
            await clerkClient.emailAddresses.updateEmailAddress(
              matchingEmail.id,
              { verified: true, primary: true },
            );
          }
        } else if (clerkUser?.id) {
          const createdEmail = await clerkClient.emailAddresses.createEmailAddress({
            userId: clerkUser.id,
            emailAddress: normalizedEmail,
            verified: true,
            primary: true,
          });
          targetEmailId = createdEmail?.id || null;
        }
        // Only drop unverified leftovers (abandoned changes); never delete
        // verified secondary addresses the account may legitimately own.
        if (clerkUser?.emailAddresses?.length) {
          for (const address of clerkUser.emailAddresses) {
            if (!address?.id || address.id === targetEmailId) continue;
            const addressEmail = String(address.emailAddress || '')
              .trim()
              .toLowerCase();
            if (addressEmail === normalizedEmail) continue;
            if (address.verification?.status === 'verified') continue;
            await clerkClient.emailAddresses
              .deleteEmailAddress(address.id)
              .catch((cleanupError: any) => {
                console.warn(
                  `[UserService] Failed to remove stale Clerk email ${address.id}: ${cleanupError?.message || cleanupError}`,
                );
              });
          }
        }
        if (resolvedClerkUserId) {
          clerkSignInToken = await this.clerkService.createSignInTicket(
            resolvedClerkUserId,
          );
        }
      } catch (clerkSyncError: any) {
        console.warn(
          '[UserService] Failed to sync email verification to Clerk (non-fatal):',
          clerkSyncError?.message || clerkSyncError,
        );
      }

      // Call userRegistered after signup
      await this.taskService.userRegistered({
        id: user.id,
        name: user.username,
        email: user.email,
        role: user.roleName,
      });

      const frontendUrl = process.env.FRONTEND_URL || 'https://superfan.ng';
      const loginUrl = `${frontendUrl.replace(/\/+$/, '')}/sign-in`;

      if (resolvedClerkUserId) {
        await this.mail.welcomeUserEmail(
          user.email,
          user.firstName || 'Superfan',
          loginUrl,
          `clerk:${resolvedClerkUserId}`,
        );
      } else {
        // The follow-up Clerk session sync (which has the Clerk id) will send
        // the welcome email. Sending here with a different key would duplicate it.
        this.logger.warn(
          `[UserService] Skipping welcome email for ${user.email}: Clerk user id unavailable`,
        );
      }

      return {
        message: 'Email verified successfully',
        id: user.id,
        ...(clerkSignInToken ? { clerkSignInToken } : {}),
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      console.error('Email verification error:', error);
      throw new InternalServerErrorException(
        error instanceof Error ? error.message : 'Verification failed'
      );
    }
  }

  private formatSyncUser(user: User) {
    const onboarded = Boolean(
      user.languagePreference &&
        user.subjectPreference &&
        user.testLevel &&
        user.questionPreference &&
        user.timePreference,
    );

    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      firstName: user.firstName,
      lastName: user.lastName,
      username: user.username,
      role: user.roleName,
      roleName: user.roleName,
      active: user.active,
      subscriptionPlan: user.subscriptionPlan,
      lastLoginTimeStamp: user.login_timestamp,
      state: user.state,
      country: normalizeCountryName(user.country),
      ip_address: user.ip_address,
      location: user.location,
      profilePicture: user.profilePicture,
      profileThumb: user.profileThumb,
      photo_url: user.profilePicture,
      thumb_url: user.profileThumb,
      clerkUserId: user.clerkUserId,
      languagePreference: user.languagePreference,
      subjectPreference: user.subjectPreference,
      testLevel: user.testLevel,
      questionPreference: user.questionPreference,
      timePreference: user.timePreference,
      submissionMode: (user as any).submissionMode ?? 'interval',
      onboarded,
      isOnboarded: onboarded,
    };
  }

  async findUserByClerkId(clerkUserId: string): Promise<User | null> {
    return prisma.user.findUnique({
      where: { clerkUserId },
    });
  }

  async syncFromClerkToken(
    authorizationHeader: string | undefined,
    metadata: SyncUserMetadata = {},
    userAgent?: string,
    ip?: string,
  ) {
    try {
      const token = (authorizationHeader || '')
        .replace(/^Bearer\s+/i, '')
        .trim();

      if (!token) {
        throw new ForbiddenException('No Clerk session token provided');
      }

      if (token.startsWith('sit_')) {
        throw new ForbiddenException(
          'Clerk sign-in tickets cannot be used for sync. Complete Clerk sign-in first.',
        );
      }

      const payload = await verifyToken(token, {
        secretKey: process.env.CLERK_SECRET_KEY,
        clockSkewInMs: 300000,
      });

      const clerkUser = await this.clerkService.getClient().users.getUser(payload.sub);
      return this.syncFromClerk(clerkUser, metadata, userAgent, ip);
    } catch (error) {
      console.error('Sync from Clerk token error:', error);
      if (error instanceof HttpException) {
        throw error;
      }
      throw new ForbiddenException(
        error instanceof Error ? error.message : 'Failed to sync with Clerk'
      );
    }
  }

  private isStoredClerkEmailDrifted(
    clerkUser: any,
    storedEmail: string,
  ): boolean {
    const normalizedStored = String(storedEmail || '').trim().toLowerCase();
    if (!normalizedStored) return false;
    const addresses: any[] = clerkUser?.emailAddresses || [];
    const storedAddress = addresses.find(
      (address) =>
        String(address?.emailAddress || '').trim().toLowerCase() ===
        normalizedStored,
    );
    if (!storedAddress?.id) return true;
    const primaryId =
      clerkUser?.primaryEmailAddressId || clerkUser?.primary_email_address_id;
    return (
      storedAddress.verification?.status !== 'verified' ||
      (Boolean(primaryId) && storedAddress.id !== primaryId)
    );
  }

  private resolveClerkEmail(
    clerkUser: any,
    preferredEmail?: string,
  ): { email?: string; verified: boolean; matchedPreferred: boolean } {
    const addresses: any[] = clerkUser?.emailAddresses || [];
    const normalize = (value: unknown) =>
      String(value || '').trim().toLowerCase();
    const preferred = normalize(preferredEmail);
    const matchingPreferred = preferred
      ? addresses.find(
          (address) => normalize(address?.emailAddress) === preferred,
        )
      : undefined;
    const primaryId =
      clerkUser?.primaryEmailAddressId || clerkUser?.primary_email_address_id;
    const target =
      matchingPreferred ||
      addresses.find((address) => address?.id && address.id === primaryId) ||
      addresses.find(
        (address) => address?.verification?.status === 'verified',
      ) ||
      addresses[0];

    return {
      email: target?.emailAddress ? String(target.emailAddress) : undefined,
      verified: target?.verification?.status === 'verified',
      matchedPreferred: Boolean(matchingPreferred),
    };
  }

  async syncFromClerk(clerkUser: any, metadata: SyncUserMetadata = {}, userAgent?: string, ip?: string) {
    try {
      const clerkUserId = clerkUser.id as string;
      const loginMethod =
        clerkUser.externalAccounts?.[0]?.provider?.replace(/^oauth_/, '') || 'clerk';
      // metadata.email is set by the email-change/verification screens and is
      // only honored if it belongs to this Clerk user.
      let {
        email,
        verified: isEmailVerified,
        matchedPreferred,
      } = this.resolveClerkEmail(clerkUser, metadata.email);

      const phone =
        (clerkUser.unsafeMetadata?.phone as string) ||
        clerkUser.phoneNumbers?.[0]?.phoneNumber ||
        '';
      const referralCode =
        metadata.referralCode ||
        (clerkUser.unsafeMetadata?.referralCode as string | undefined);

      let user = await this.findUserByClerkId(clerkUserId);

      if (!user) {
        user = email ? await this.findUserByEmail(email) : null;
        if (!user && email) {
          user = await prisma.user.findFirst({
            where: { email: { equals: email, mode: 'insensitive' } },
          });
        }
        if (user) {
          user = await prisma.user.update({
            where: { id: user.id },
            data: { clerkUserId },
          });
        }
      }

      if (!user) {
        if (!email) {
          throw new BadRequestException(
            'Email address is required to complete registration. Please verify your email on the sign-up page.',
          );
        }
        const clientIp = this.rateLimiter.normalizeIp(
          ip || metadata.ip_address || (clerkUser.unsafeMetadata?.ip_address as string),
        );
        const releaseRateLimit = await this.rateLimiter.checkAndReserve(clientIp);

        try {
          user = await this.registerClerkUser({
            clerkUserId,
            email,
            firstName: clerkUser.firstName || 'User',
            lastName: clerkUser.lastName || '',
            username:
              clerkUser.username ||
              clerkUser.firstName?.toLowerCase() ||
              `user_${clerkUserId.slice(-6)}`,
            phone,
            login_method: loginMethod,
            referralCode,
            ip_address: clientIp || null,
            active: isEmailVerified,
          });
        } catch (err) {
          releaseRateLimit();
          throw err;
        }
      }

      if (user.isBanned) {
        throw accountBannedException((user as any).banReason);
      }

      const clerkImageUrl =
        typeof clerkUser.imageUrl === 'string' ? clerkUser.imageUrl.trim() : '';

      const normalizedResolvedEmail = email
        ? String(email).trim().toLowerCase()
        : '';
      const currentStoredEmail = String(user.email || '').trim().toLowerCase();

      // Repair accounts where Postgres holds a verified email Clerk never
      // received (or never verified/promoted) by moving Clerk forward instead
      // of reverting the local account.
      if (
        !metadata.email &&
        user.active &&
        currentStoredEmail &&
        this.isStoredClerkEmailDrifted(clerkUser, currentStoredEmail)
      ) {
        try {
          await this.updateClerkEmailForLocalUser(user, user.email);
          email = user.email;
          isEmailVerified = true;
          matchedPreferred = true;
        } catch (repairError: any) {
          this.logger.warn(
            `[UserService] Could not repair Clerk email for user ${user.id}: ${repairError?.message || repairError}`,
          );
        }
      }

      // Never rewrite an active user's email from client-supplied metadata:
      // email changes for active accounts go through the server-side change
      // path. For unverified accounts, only sync when a supplied metadata email
      // actually resolved to an address attached to this Clerk user (prevents
      // a mismatched fallback from reverting the stored email).
      const shouldSyncEmail =
        Boolean(email) &&
        normalizedResolvedEmail !== currentStoredEmail &&
        !user.active &&
        (!metadata.email || matchedPreferred);

      if (shouldSyncEmail) {
        const emailOwner = await prisma.user.findFirst({
          where: {
            email: { equals: email, mode: 'insensitive' },
            id: { not: user.id },
          },
          select: { id: true },
        });
        if (emailOwner) {
          throw new ForbiddenException('Email already in use');
        }
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          login_timestamp: new Date(),
          isOnline: true,
          ...(shouldSyncEmail && email ? { email } : {}),
          ...(isEmailVerified && !user.active ? { active: true } : {}),
          ...(metadata.ip_address ? { ip_address: metadata.ip_address } : {}),
          ...(metadata.location ? { location: metadata.location } : {}),
          ...(clerkImageUrl && !user.profilePicture?.trim()
            ? { profilePicture: clerkImageUrl }
            : {}),
        },
      });

      const effectiveReferralCode = user.referredByCode || referralCode || undefined;
      if (effectiveReferralCode) {
        if (!user.referredByCode) {
          user = await prisma.user.update({
            where: { id: user.id },
            data: { referredByCode: effectiveReferralCode },
          });
        }
        await this.processReferralSignup(user, effectiveReferralCode);
      }

      try {
        this.presenceGateway.setUserOnline(user.id);
      } catch (presenceError) {
        console.warn('Presence update failed during sync (non-fatal):', presenceError);
      }

      try {
        await this.eventEmitter.emit('user.logged_in', { userId: user.id });
      } catch (eventError) {
        console.warn('user.logged_in event failed during sync (non-fatal):', eventError);
      }

      try {
        await this.flagNewLoginDevice(user, userAgent);
      } catch {
        // notifications must never break login flow
      }

      // Automatically send welcome email once OTP / email is verified if not already sent
      if (isEmailVerified && !clerkUser.publicMetadata?.welcomeEmailSent) {
        try {
          const frontendUrl = process.env.FRONTEND_URL || 'https://superfan.ng';
          const loginUrl = `${frontendUrl.replace(/\/+$/, '')}/sign-in`;
          await this.mail.welcomeUserEmail(
            user.email,
            user.firstName || clerkUser.firstName || 'Superfan',
            loginUrl,
            `clerk:${clerkUserId}`,
          );
          await this.clerkService
            .getClient()
            .users.updateUser(clerkUserId, {
              publicMetadata: {
                ...(clerkUser.publicMetadata || {}),
                welcomeEmailSent: true,
              },
            })
            .catch((err) => {
              console.warn(
                'Failed to update Clerk publicMetadata with welcomeEmailSent:',
                err?.message,
              );
            });
        } catch (welcomeErr) {
          console.warn('Failed to send welcome email in syncFromClerk:', welcomeErr);
        }
      }

      return this.formatSyncUser(user);
    } catch (error) {
      console.error('Sync from Clerk error:', error);
      if (error instanceof HttpException) {
        throw error;
      }
      throw new InternalServerErrorException(
        error instanceof Error ? error.message : 'Failed to sync with Clerk'
      );
    }
  }

  private async flagNewLoginDevice(user: User, userAgent?: string) {
    if (!userAgent || typeof userAgent !== 'string') return false;

    const fingerprint = this.deviceFingerprint(userAgent);

    const existing = await prisma.userDevice.findUnique({
      where: { userId_fingerprint: { userId: user.id, fingerprint } },
    });

    if (existing) {
      await prisma.userDevice.update({
        where: { id: existing.id },
        data: { lastSeenAt: new Date() },
      });
      return false;
    }

    await prisma.userDevice.create({
      data: {
        userId: user.id,
        fingerprint,
        userAgent: userAgent.slice(0, 500),
      },
    });

    await this.notificationService.newLoginDevice(user.id);
    return true;
  }

  private deviceFingerprint(userAgent: string): string {
    let hash = 5381;
    const normalized = userAgent.trim().replace(/\s+/g, ' ').toLowerCase();
    for (let i = 0; i < normalized.length; i++) {
      hash = (hash * 33) ^ normalized.charCodeAt(i);
    }
    return `djb2_${(hash >>> 0).toString(16)}_${normalized.length}`;
  }

  async updateOnboarding(
    userId: number,
    dto: UpdateOnboardingDto,
  ): Promise<any> {
    const questionCount = Number(dto.questionPreference);
    const timeMinutes = Number(dto.timePreference);
    if (!isValidQuizTimePair(questionCount, timeMinutes)) {
      throw new BadRequestException(
        'Invalid quiz duration for the selected question count. Timed quizzes allow 24-60 seconds per question in 5-minute steps.',
      );
    }

    const questionMap = {
      '5': 'Q5',
      '10': 'Q10',
      '15': 'Q15',
      '20': 'Q20',
      '25': 'Q25',
      '30': 'Q30',
    } as const;

    const timeMap = {
      '5': 'T5',
      '10': 'T10',
      '15': 'T15',
      '20': 'T20',
      '25': 'T25',
      '30': 'T30',
    } as const;

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        languagePreference: dto.languagePreference,
        subjectPreference: dto.subjectPreference,
        testLevel: dto.testLevel,
        questionPreference: questionMap[dto.questionPreference],
        timePreference: timeMap[dto.timePreference],
        ...(dto.submissionMode ? { submissionMode: dto.submissionMode } : {}),
      },
      select: {
        id: true,
        email: true,
        languagePreference: true,
        subjectPreference: true,
        testLevel: true,
        questionPreference: true,
        timePreference: true,
        submissionMode: true,
      },
    });

    return {
      message: 'Onboarding preferences updated successfully',
      data: updatedUser,
    };
  }

  async findUsersWithPreferences(filters: {
  languagePreference: string;
  subjectPreference: string;
  testLevel: TestLevel;
}): Promise<User[]> {
  return prisma.user.findMany({
    where: {
      languagePreference: filters.languagePreference,
      subjectPreference: filters.subjectPreference,
      testLevel: filters.testLevel,
    },
  });
}

  async fetchOnboardingdetails(userId: number): Promise<any> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        languagePreference: true,
        subjectPreference: true,
        testLevel: true,
        questionPreference: true,
        timePreference: true,
        submissionMode: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return {
      message: 'Onboarding details fetched successfully',
      data: user,
    };
  }

  private async updateClerkEmailForLocalUser(
    user: User,
    newEmail: string,
  ): Promise<void> {
    const clerkClient = this.clerkService.getClient();
    const normalizedNewEmail = newEmail.trim().toLowerCase();
    const normalizedOldEmail = String(user.email || '').trim().toLowerCase();

    let clerkUser: any = null;
    try {
      if (user.clerkUserId) {
        clerkUser = await clerkClient.users.getUser(user.clerkUserId);
      }
    } catch (lookupError: any) {
      this.logger.warn(
        `[UserService] Clerk lookup by clerkUserId failed for user ${user.id}: ${lookupError?.message || lookupError}`,
      );
    }
    if (!clerkUser) {
      clerkUser = await this.clerkService.findByEmail(user.email);
      if (clerkUser?.id && user.clerkUserId !== clerkUser.id) {
        await prisma.user.update({
          where: { id: user.id },
          data: { clerkUserId: clerkUser.id },
        });
      }
    }
    if (!clerkUser?.id) {
      return;
    }

    try {
      const existingClerkUser = await this.clerkService.findByEmail(newEmail);
      if (existingClerkUser?.id && existingClerkUser.id !== clerkUser.id) {
        throw new ForbiddenException('Email already in use');
      }

      const addresses: any[] = clerkUser.emailAddresses || [];
      const previousPrimaryId =
        clerkUser.primaryEmailAddressId || clerkUser.primary_email_address_id;
      const nextAddress = addresses.find(
        (address) =>
          String(address.emailAddress || '').trim().toLowerCase() ===
          normalizedNewEmail,
      );
      const previousAddress = addresses.find(
        (address) =>
          String(address.emailAddress || '').trim().toLowerCase() ===
          normalizedOldEmail,
      );

      let targetAddressId = nextAddress?.id || null;
      if (nextAddress?.id) {
        await clerkClient.emailAddresses.updateEmailAddress(nextAddress.id, {
          verified: true,
          primary: true,
        });
      } else {
        const createdAddress = await clerkClient.emailAddresses.createEmailAddress({
          userId: clerkUser.id,
          emailAddress: newEmail,
          verified: true,
          primary: true,
        });
        targetAddressId = createdAddress?.id || null;
      }

      const staleAddressIds = new Set<string>();
      if (previousAddress?.id) staleAddressIds.add(previousAddress.id);
      if (previousPrimaryId) staleAddressIds.add(previousPrimaryId);
      for (const address of addresses) {
        if (!address?.id) continue;
        if (address.id === targetAddressId) continue;
        if (address.verification?.status !== 'verified') {
          staleAddressIds.add(address.id);
        }
      }
      if (targetAddressId) staleAddressIds.delete(targetAddressId);
      for (const staleId of staleAddressIds) {
        await clerkClient.emailAddresses
          .deleteEmailAddress(staleId)
          .catch((deleteError: any) => {
            this.logger.warn(
              `[UserService] Failed to remove old Clerk email ${staleId}: ${deleteError?.message}`,
            );
          });
      }
    } catch (error: any) {
      if (error instanceof ForbiddenException) {
        throw error;
      }
      const clerkMessage =
        error?.errors?.[0]?.longMessage ||
        error?.errors?.[0]?.message ||
        error?.message;
      const isDuplicate = /already|exists|taken|unique/i.test(
        String(clerkMessage || ''),
      );
      throw new ForbiddenException(
        isDuplicate
          ? 'Email already in use'
          : clerkMessage || 'Failed to update email address',
      );
    }
  }

  async resendVerificationEmail(
    currentEmail: string,
    newEmail?: string,
    source: 'email-template' | 'social-signup' = 'email-template',
  ): Promise<any> {
    const normalizedCurrentEmail = String(currentEmail || '').trim().toLowerCase();
    const normalizedNewEmail = newEmail
      ? String(newEmail).trim().toLowerCase()
      : '';

    const user = await prisma.user.findFirst({
      where: { email: { equals: normalizedCurrentEmail, mode: 'insensitive' } },
      include: { admin: true, subAdmin: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const role = String(user.roleName || '').toLowerCase();
    if (
      user.admin ||
      user.subAdmin ||
      role === 'admin' ||
      role === 'superadmin' ||
      role === 'subadmin'
    ) {
      throw new ForbiddenException('Admin accounts do not require email verification');
    }

    if (user.active) {
      throw new ForbiddenException('User already verified');
    }

    const resolvedSource: 'email-template' | 'social-signup' =
      source === 'social-signup' &&
      String(user.login_method || '').toLowerCase().includes('tiktok')
        ? 'social-signup'
        : 'email-template';

    // If user wants to change email
    let emailToUse = user.email;
    const storedEmail = String(user.email || '').trim().toLowerCase();
    const isEmailChange =
      Boolean(normalizedNewEmail) && normalizedNewEmail !== storedEmail;

    if (isEmailChange) {
      const existingUser = await prisma.user.findFirst({
        where: {
          email: { equals: normalizedNewEmail, mode: 'insensitive' },
          id: { not: user.id },
        },
        select: { id: true },
      });

      if (existingUser) {
        throw new ForbiddenException('Email already in use');
      }

      await this.updateClerkEmailForLocalUser(user, normalizedNewEmail);

      try {
        await prisma.user.update({
          where: { id: user.id },
          data: { email: normalizedNewEmail },
        });
      } catch (dbError) {
        await this.updateClerkEmailForLocalUser(
          { ...user, email: normalizedNewEmail } as User,
          user.email,
        ).catch(() => undefined);
        throw dbError;
      }

      this.notificationService
        .contactInfoUpdated(user.id, 'email')
        .catch(() => undefined);

      emailToUse = normalizedNewEmail;
    }

    // Generate new verification code
    const verificationCode = Math.floor(
      100000 + Math.random() * 900000,
    ).toString();

    const verificationExpiry = new Date(Date.now() + 10 * 60 * 1000);

    // Update verification details
    await prisma.user.update({
      where: { id: user.id },
      data: {
        verificationCode,
        verificationCodeExpiry: verificationExpiry,
      },
    });

    // Send email to updated email
    await this.mail.verifyEmail(emailToUse, verificationCode, user.firstName, resolvedSource);

    return {
      message: 'Verification email sent successfully',
      email: emailToUse,
      id: user.id,
    };
  }

  private async authenticateExistingUser(
    user: User,
    password: string,
  ): Promise<{ verified: boolean; clerkUserId: string | null; user: User }> {
    let clerkUser: any = await this.clerkService.findByEmail(user.email);

    // Drifted accounts: Postgres holds a verified email Clerk never received.
    // Authenticate against the linked Clerk user and move Clerk to the local email.
    if (!clerkUser?.id && user.clerkUserId) {
      try {
        clerkUser = await this.clerkService
          .getClient()
          .users.getUser(user.clerkUserId);
      } catch (lookupError: any) {
        this.logger.warn(
          `[UserService] Could not load linked Clerk user for user ${user.id}: ${lookupError?.message || lookupError}`,
        );
      }
    }

    if (clerkUser?.id) {
      const identityMatches =
        !user.clerkUserId || user.clerkUserId === clerkUser.id;
      const verified = await this.clerkService.verifyPassword(
        clerkUser.id,
        password,
      );
      if (!verified) {
        return { verified: false, clerkUserId: clerkUser.id, user };
      }
      if (
        user.active &&
        identityMatches &&
        this.isStoredClerkEmailDrifted(clerkUser, user.email)
      ) {
        try {
          await this.updateClerkEmailForLocalUser(user, user.email);
        } catch (repairError: any) {
          this.logger.warn(
            `[UserService] Could not repair Clerk email for user ${user.id}: ${repairError?.message || repairError}`,
          );
          if (repairError instanceof ForbiddenException) {
            throw repairError;
          }
          throw new ForbiddenException(
            'Could not sync your account email with Clerk. Please try again.',
          );
        }
      }
      return { verified: true, clerkUserId: clerkUser.id, user };
    }

    const passwordMatches = await argon.verify(user.password, password);
    if (!passwordMatches) {
      return { verified: false, clerkUserId: null, user };
    }

    const migrated = await this.clerkService.migrateLocalUser(user, password);
    return { verified: true, clerkUserId: migrated.id, user };
  }

  private async authenticateClerkOnlyUser(dto: LoginDto): Promise<{
    verified: boolean;
    clerkUserId: string | null;
    user: User | null;
  }> {
    const clerkUser = await this.clerkService.findByIdentifier(dto.identifier);
    if (!clerkUser?.id) {
      return { verified: false, clerkUserId: null, user: null };
    }

    const verified = await this.clerkService.verifyPassword(
      clerkUser.id,
      dto.password,
    );
    if (!verified) {
      return { verified: false, clerkUserId: clerkUser.id, user: null };
    }

    const email = clerkUser.emailAddresses?.[0]?.emailAddress;
    if (!email) {
      return { verified: true, clerkUserId: clerkUser.id, user: null };
    }

    let user = await this.findUserByClerkId(clerkUser.id);
    if (!user) {
      const phone =
        (clerkUser.unsafeMetadata?.phone as string) ||
        clerkUser.phoneNumbers?.[0]?.phoneNumber ||
        '';
      const referralCode = clerkUser.unsafeMetadata?.referralCode as
        | string
        | undefined;
      const loginMethod =
        clerkUser.externalAccounts?.[0]?.provider || 'clerk';

      user = await this.registerClerkUser({
        clerkUserId: clerkUser.id,
        email,
        firstName: clerkUser.firstName || 'User',
        lastName: clerkUser.lastName || '',
        username:
          clerkUser.username ||
          clerkUser.firstName?.toLowerCase() ||
          `user_${clerkUser.id.slice(-6)}`,
        phone,
        login_method: loginMethod,
        referralCode,
      });
    }

    return { verified: true, clerkUserId: clerkUser.id, user };
  }

  async signinUser(dto: LoginDto, ip?: string): Promise<any> {
    let user = await prisma.user.findFirst({
      where: {
        OR: [
          { email: dto.identifier },
          { phone: dto.identifier },
          { username: dto.identifier },
        ],
      },
    });

    if (user?.isBanned) {
      throw accountBannedException(user.banReason);
    }

    const authResult = user
      ? await this.authenticateExistingUser(user, dto.password)
      : await this.authenticateClerkOnlyUser(dto);

    user = authResult.user ?? user;

    if (!user) {
      throw new ForbiddenException('Identifier is invalid.');
    }

    if (!authResult.verified) {
      throw new ForbiddenException('Incorrect password');
    }

    if (!user.active) {
      throw new ForbiddenException({
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email address before signing in.',
        email: user.email,
        login_method: user.login_method,
      });
    }

    const clerkUserId =
      authResult.clerkUserId ??
      user.clerkUserId ??
      (await this.clerkService.findByEmail(user.email))?.id ??
      null;

    if (!clerkUserId) {
      throw new ForbiddenException(
        'This account is not linked to Clerk. Try signing in with Google or contact support.',
      );
    }

    if (user.clerkUserId !== clerkUserId) {
      try {
        user = await prisma.user.update({
          where: { id: user.id },
          data: { clerkUserId },
        });
      } catch (linkError) {
        console.warn('Failed to link clerkUserId during signin:', linkError);
      }
    }

    const clerkSignInToken =
      await this.clerkService.createSignInTicket(clerkUserId);

    const role = await prisma.role.findFirst({
      where: { name: user.roleName },
    });

    if (!role) {
      throw new ForbiddenException('Role not found');
    }

    let permissions: string[] = [];

    if (user.roleName === 'subadmin') {
      const subAdmin = await prisma.subAdmin.findUnique({
        where: { userId: user.id },
        include: {
          subAdminPermissions: {
            include: {
              permission: true,
            },
          },
        },
      });

      permissions =
        subAdmin?.subAdminPermissions
          .map((p) => p.permission.name)
          .filter((name) => name !== 'home') || [];
    }

    const effectiveIp =
      dto.ip_address?.trim() || this.rateLimiter.normalizeIp(ip) || undefined;
    const effectiveLocation = dto.location?.trim() || undefined;

    await prisma.user.update({
      where: { id: user.id },
      data: {
        login_timestamp: new Date(),
        isOnline: true,
        ...(effectiveIp ? { ip_address: effectiveIp } : {}),
        ...(effectiveLocation ? { location: effectiveLocation } : {}),
      },
    });

    this.eventEmitter.emit('user.logged_in', { userId: user.id });
    this.presenceGateway.setUserOnline(user.id);

    return {
      message: 'Signin successful',
      clerkSignInToken,
      role: user.roleName,
      roleName: user.roleName,
      userId: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
      username: user.username,
      profilePicture: user.profilePicture,
      profileThumb: user.profileThumb,
      photo_url: user.profilePicture,
      thumb_url: user.profileThumb,
      permissions: user.roleName === 'subadmin' ? permissions : undefined,
      lastLoginTimeStamp: user.login_timestamp,
      subscriptionPlan: user.subscriptionPlan,
    };
  }

  async loginOrSignup(dto: SocialLoginDto) {
    try {
      // 1️⃣ Check if user exists
      let user = await prisma.user.findUnique({
        where: { email: dto.email },
      });

      // 2️⃣ If user exists, throw error
      // 3️⃣ If user does not exist, create
      if (!user) {
        const referralCode = generateReferralCode(dto.firstName);

        user = await prisma.user.create({
          data: {
            email: dto.email,
            firstName: dto.firstName,
            lastName: dto.lastName,
            username: dto.username,
            password: '',
            login_method: dto.login_method,
            phone: dto.phone,
            roleName: 'client',
            subscriptionPlan: 'FREE',
            referral_code: referralCode,
            referredByCode: dto.referralCode || null,
            active: true,
          },
        });

        // Create wallet
        await prisma.wallet.create({ data: { userId: user.id } });

        // Handle referral bonuses
        if (dto.referralCode) {
          await this.processReferralSignup(user, dto.referralCode);
        }

        // Log user registration activity for platform updates
        try {
          await this.taskService.userRegistered({
            id: user.id,
            name: user.username || user.firstName || 'User',
            email: user.email,
            role: user.roleName || 'client',
          });
        } catch (activityErr) {
          console.error('[UserService] Failed to log userRegistered activity:', activityErr);
        }
      }

      // 4️⃣ Update last login timestamp
      await prisma.user.update({
        where: { id: user.id },
        data: {
          login_timestamp: new Date(),
          isOnline: true,
          ip_address: dto.ip_address,
          location: dto.location,
        },
      });

      // 5️⃣ Return user info (Clerk session handles auth)
      return {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        username: user.username,
        role: user.roleName,
        subscriptionPlan: user.subscriptionPlan,
        lastLoginTimeStamp: user.login_timestamp,
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error; // preserve known errors
      }

      // fallback
      throw new InternalServerErrorException(error || 'Something went wrong');
    }
  }

  async getUserLoginMethod(userId: number) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        login_method: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return {
      userId: user.id,
      email: user.email,
      loginMethod: user.login_method,
    };
  }

  async findUserAccount(userId: number): Promise<any> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        accounts: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

    async findUserCards(userId: number): Promise<any> {
    const user = await prisma.userCard.findFirst({
      where: { userId: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  async createCard(userId: number, payload: any): Promise<any> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    /**
     * payload example:
     * {
     *   type: "VISA",
     *   token: "flw-t1nf-xxxx",
     *   expiry: "09/32",
     *   issuer: "ACCESS BANK PLC",
     *   country: "NIGERIA NG",
     *   last_4digits: "4246",
     *   first_6digits: "418742"
     * }
     */

    const cardNumber = String(payload.cardNumber || '');

    if (cardNumber.length < 10) {
      throw new BadRequestException('Invalid card number');
    }

    const last_4digits = cardNumber.slice(-4);
    // Mask all digits except the last 4
    const maskedPan = `**** **** **** ${last_4digits}`;

    // Extract and normalize expiry
    let expiry = String(
      payload.expiry ||
      payload.expiryDate ||
      payload.cardExpiry ||
      payload.card_expiry ||
      payload.expiration ||
      ''
    ).trim();

    if (!expiry && (payload.expiryMonth || payload.month) && (payload.expiryYear || payload.year)) {
      const month = String(payload.expiryMonth || payload.month).padStart(2, '0');
      const rawYear = String(payload.expiryYear || payload.year);
      const year = rawYear.length === 4 ? rawYear.slice(2) : rawYear;
      expiry = `${month}/${year}`;
    } else if (expiry && !expiry.includes('/') && expiry.replace(/\D/g, '').length === 4) {
      const digits = expiry.replace(/\D/g, '');
      expiry = `${digits.slice(0, 2)}/${digits.slice(2, 4)}`;
    }

    // check if card already exists
    const existingCard = await prisma.userCard.findFirst({
      where: {
        userId,
        cardNumber: payload.cardNumber,
      },
    });

    if (existingCard) {
      // If existing card is missing expiry, update it
      if (expiry && !existingCard.expiry) {
        const updated = await prisma.userCard.update({
          where: { id: existingCard.id },
          data: { expiry },
        });
        return {
          success: true,
          message: 'Card already exists',
          data: updated,
        };
      }
      return {
        success: true,
        message: 'Card already exists',
        data: existingCard,
      };
    }

    // make first card default automatically
    const totalCards = await prisma.userCard.count({
      where: { userId },
    });

    const card = await prisma.userCard.create({
      data: {
        userId,
        cardToken: payload.token || payload.cardToken || payload.card_token || null,
        cardNumber: payload.cardNumber,
        maskedPan,
        cardType: payload.type || payload.cardType || payload.brand || 'Card',
        expiry: expiry || null,
        issuer: payload.issuer || null,
        country: payload.country || null,
        isDefault: totalCards === 0,
      },
    });

    this.notificationService
      .paymentMethodAdded(userId, card.issuer || card.cardType || card.maskedPan)
      .catch(() => undefined);

    return {
      success: true,
      message: 'Card saved successfully',
      data: card,
    };
} catch (error: any) {
  console.error('createCard error:', error); // 👈 log real issue

  throw new BadRequestException(
    error?.message ||
    error?.meta?.message ||
    error?.response?.data?.message ||
    'Unable to save card',
  );
}
}


async getCard(userId: number): Promise<any> {
    const user = await prisma.userCard.findMany({
      where: { userId },
    });
    return user;
  }

  async getCardById(id: number): Promise<any> {
    const user_card = await prisma.userCard.findUnique({
      where: { id }
    })

    return user_card;
  }

  async setDefaultCard(userId: number, cardId: number) {
    const card = await prisma.userCard.findFirst({
      where: {
        id: cardId,
        userId,
      },
    });

    if (!card) {
      throw new NotFoundException('Card not found');
    }

    return prisma.$transaction(async (tx) => {
      // 1. Remove existing default cards
      await tx.userCard.updateMany({
        where: {
          userId,
          isDefault: true,
        },
        data: {
          isDefault: false,
        },
      });

      // 2. Set new default card
      const updatedCard = await tx.userCard.update({
        where: {
          id: cardId,
        },
        data: {
          isDefault: true,
        },
      });

      this.notificationService
        .defaultPaymentMethodChanged(userId, card.issuer || card.cardType || card.maskedPan)
        .catch(() => undefined);

      return {
        success: true,
        message: 'Default card updated successfully',
        data: updatedCard,
      };
    });
  }

    async deleteCard(userId: number, cardId: number) {
    const card = await prisma.userCard.findFirst({
      where: {
        id: cardId,
        userId,
      },
    });

    if (!card) {
      throw new NotFoundException('Card not found');
    }

    return prisma.$transaction(async (tx) => {
      // delete card
      await tx.userCard.delete({
        where: {
          id: cardId,
        },
      });

      // optional: if deleted card was default, assign another card as default
      if (card.isDefault) {
        const anotherCard = await tx.userCard.findFirst({
          where: { userId },
          orderBy: { id: 'desc' },
        });

        if (anotherCard) {
          await tx.userCard.update({
            where: { id: anotherCard.id },
            data: { isDefault: true },
          });
        }
      }

      this.notificationService
        .paymentMethodRemoved(userId, card.issuer || card.cardType || card.maskedPan)
        .catch(() => undefined);

      return {
        success: true,
        message: 'Card deleted successfully',
      };
    });
  }

  async getPaymentMethods(userId: number): Promise<any> {
  const [findAccounts, userCard] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        accounts: true,
      },
    }),

    prisma.userCard.findFirst({
      where: { userId },
    }),
  ]);

  if (!findAccounts && !userCard) {
    throw new NotFoundException('User not found');
  }

  return {
    accounts: findAccounts?.accounts || [],
    card: userCard || null,
  };
}

  async findUserById(userId: number): Promise<any> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        username: true,
        referral_code: true,
        phone: true,
        roleName: true,
        login_timestamp: true,
        profilePicture: true,
        active: true,
        isOnline: true,
        languagePreference: true,
        subjectPreference: true,
        questionPreference: true,
        timePreference: true,
        subscriptionPlan: true,
        testLevel: true,
        ip_address: true,
        location: true,
        state: true,
        country: true,
        address: true,
        nin: true,
        bvn: true,
        dob: true,
        postal_code: true,
        accounts: true,
        isBanned: true,
        banReason: true,
        unBanReason: true,
        verify_photo: true,
        busha_customer_id: true
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const [badgeInfo, quizEarnings] = await Promise.all([
      this.getUserBadge(userId),
      this.getQuizEarnings(userId),
    ]);
    return {
      ...user,
      ...badgeInfo,
      quizEarnings,
    };
  }


  /** New: full-text / prefix search via Elasticsearch with database fallback */
  async searchUsersByUsername(query: string, limit = 10) {
    let results: any[] = [];
    try {
      results = await this.es.searchUsers(query, limit);
    } catch {
      results = [];
    }

    // Optional: fall back to Prisma ILIKE if ES returns nothing
    if (!results.length) {
      return prisma.user.findMany({
        where: { username: { contains: query, mode: 'insensitive' } },
        select: {
          id: true,
          username: true,
          profilePicture: true,
          firstName: true,
          lastName: true,
        },
        take: limit,
      });
    }

    // Enrich ES results with profilePicture and names from Prisma
    const userIds = results.map((r: any) => Number(r.id)).filter(Boolean);
    if (userIds.length > 0) {
      const users = await prisma.user.findMany({
        where: { id: { in: userIds } },
        select: {
          id: true,
          username: true,
          profilePicture: true,
          firstName: true,
          lastName: true,
        },
      });
      const userMap = new Map(users.map((u) => [u.id, u]));
      return results.map((r: any) => {
        const u = userMap.get(Number(r.id));
        return {
          ...r,
          profilePicture: u?.profilePicture ?? null,
          firstName: u?.firstName ?? null,
          lastName: u?.lastName ?? null,
        };
      });
    }

    return results;
  }

  /** Call this after every user create/update to keep ES in sync */
  async indexUser(userId: number) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, email: true, createdAt: true, profilePicture: true },
    });
    if (user) await this.es.indexUser({id: user.id, username: user.username, email: user.email, createdAt: user.createdAt, profilePicture: user.profilePicture });
  }

  async findUserByUsername(username: string): Promise<any> {
    const user = await prisma.user.findUnique({
      where: { username },
      select: {
        id: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  private isSameLagosDay(left: Date, right: Date): boolean {
    return formatLagosDateKey(left) === formatLagosDateKey(right);
  }

  private lagosDateKey(date: Date): string {
    return formatLagosDateKey(date);
  }

  private addDaysToKey(dayKey: string, days: number): string {
    return addDaysToLagosKey(dayKey, days);
  }

  private lagosWeek(now: Date, lastStreakKey: string | null, currentStreak: number) {
    const todayKey = this.lagosDateKey(now);
    const tomorrowKey = this.addDaysToKey(todayKey, 1);
    const doneKeys = new Set<string>();
    if (lastStreakKey && currentStreak > 0) {
      for (let index = 0; index < currentStreak; index += 1) {
        doneKeys.add(this.addDaysToKey(lastStreakKey, -index));
      }
    }
    const labels = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
    return Array.from({ length: 7 }, (_, index) => {
      const dayKey = this.addDaysToKey(todayKey, index - 5);
      const anchor = new Date(`${dayKey}T12:00:00.000Z`);
      return {
        date: dayKey,
        label: labels[anchor.getUTCDay()],
        done: doneKeys.has(dayKey),
        isToday: dayKey === todayKey,
        isTomorrow: dayKey === tomorrowKey,
      };
    });
  }

  async getUserStreak(userId: number): Promise<any> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        dailyStreak: true,
        lastStreakDate: true,
        lastStreakWelcomeAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const now = new Date();
    const todayKey = this.lagosDateKey(now);
    const yesterdayKey = this.addDaysToKey(todayKey, -1);
    const lastStreakKey = user.lastStreakDate
      ? this.lagosDateKey(user.lastStreakDate)
      : null;

    const welcomeSeenToday = Boolean(
      user.lastStreakWelcomeAt &&
        this.isSameLagosDay(user.lastStreakWelcomeAt, now),
    );
    const todayCounted = Boolean(lastStreakKey && lastStreakKey === todayKey);
    const streakLost = Boolean(
      user.dailyStreak > 0 &&
        lastStreakKey &&
        lastStreakKey !== todayKey &&
        lastStreakKey !== yesterdayKey,
    );
    const current =
      user.dailyStreak > 0 &&
      (todayCounted || lastStreakKey === yesterdayKey)
        ? user.dailyStreak
        : 0;
    const showA1 =
      current >= 1 &&
      !todayCounted &&
      !streakLost &&
      lastStreakKey === yesterdayKey &&
      !welcomeSeenToday;

    return {
      dailyStreak: user.dailyStreak,
      current,
      todayCounted,
      streakLost,
      showA1,
      week: this.lagosWeek(now, lastStreakKey, current),
      lastStreakDate: user.lastStreakDate,
      lastStreakWelcomeAt: user.lastStreakWelcomeAt,
      welcomeSeenToday,
    };
  }

  async markStreakWelcomeSeen(userId: number): Promise<any> {
    if (!Number.isFinite(userId) || userId <= 0) {
      throw new BadRequestException('Invalid user id');
    }
    const now = new Date();
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { lastStreakWelcomeAt: now },
      select: { lastStreakWelcomeAt: true },
    });

    return {
      welcomeSeenToday: true,
      lastStreakWelcomeAt: updated.lastStreakWelcomeAt,
    };
  }

  async getUserBadge(userId: number) {
    const totalPoints = await prisma.point.aggregate({
      where: {
        userId,
      },
      _sum: {
        points: true,
      },
    });

    const points = totalPoints._sum.points || 0;
    const tierStats = calculateTierStatistics(points);

    return {
      totalPoints: points,
      badge: tierStats.currentTier?.name || 'No Badge',
      nextBadge: tierStats.nextTier
        ? { name: tierStats.nextTier.name, required: tierStats.nextTier.threshold }
        : null,
      ...tierStats,
    };
  }

  async getUserTierStatistics(userId: number): Promise<TierStatisticsResponse> {
    const totalPoints = await prisma.point.aggregate({
      where: {
        userId,
      },
      _sum: {
        points: true,
      },
    });

    const points = totalPoints._sum.points || 0;
    return calculateTierStatistics(points);
  }

  async getQuizEarnings(userId: number) {
    try {
      // 1. Points exclusively earned from regular and live quiz
      const pointsAgg = await prisma.point.aggregate({
        where: {
          userId,
          type: {
            in: ['quiz_reward', 'live_quiz_consolation'],
          },
        },
        _sum: {
          points: true,
        },
      });

      const ongoingQuizzes = await prisma.ongoingQuiz.findMany({
        where: {
          userId,
          isCompleted: true,
        },
        select: {
          baseScore: true,
          accuracyBonus: true,
          speedBonus: true,
          streakMultiplier: true,
          adBonuses: true,
          totalEarninginNaira: true,
          totalEarning: true,
        },
      });

      const ongoingQuizPoints = ongoingQuizzes.reduce((sum, q) => {
        const pts =
          (q.baseScore || 0) +
          (q.accuracyBonus || 0) +
          (q.speedBonus || 0) +
          (q.streakMultiplier || 0) +
          (q.adBonuses || 0);
        return sum + pts;
      }, 0);

      const quizLeaderboardAgg = await prisma.quizLeaderboard.aggregate({
        where: {
          userId: String(userId),
        },
        _sum: {
          earning: true,
        },
      });
      const leaderboardPoints = quizLeaderboardAgg._sum.earning || 0;

      const liveWinnerRewards = await prisma.reward.findMany({
        where: {
          userId,
          type: 'live_quiz_winner',
        },
        select: {
          amount: true,
        },
      });

      const pointsToNairaRate = await this.pointsConversionUtil.getConversionRate();
      const liveWinCash = liveWinnerRewards.reduce(
        (sum, r) => sum + (Number(r.amount) || 0),
        0,
      );
      const liveWinPoints = Math.round(liveWinCash * pointsToNairaRate);

      const regularQuizPoints = Math.max(
        pointsAgg._sum.points || 0,
        ongoingQuizPoints,
        leaderboardPoints,
      );

      const totalPoints = regularQuizPoints + liveWinPoints;

      // 2. Cash converted exclusively from quiz points to Naira (NGN)
      const totalCash = await this.pointsConversionUtil.pointsToNaira(totalPoints);

      // 3. Stablecoin converted directly from cash via backend exchange rate
      let totalStablecoin = 0;
      try {
        const usdtRate = await this.exchangeRateService.getNairaToUSDTRate();
        if (totalCash > 0 && usdtRate > 0) {
          totalStablecoin = totalCash / usdtRate;
        }
      } catch (err) {
        this.logger.warn(`Failed to fetch USDT rate in getQuizEarnings: ${err?.message}`);
        totalStablecoin = totalCash > 0 ? totalCash / 1600 : 0;
      }

      return {
        points: totalPoints,
        cash: totalCash,
        stablecoin: totalStablecoin,
      };
    } catch (error) {
      this.logger.error(`Failed to calculate quiz earnings for user ${userId}:`, error);
      return {
        points: 0,
        cash: 0,
      };
    }
  }

  async updateKycDetails(userId: number, dto: KycDto) {
    try {
      const existingUser = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!existingUser) {
        throw new NotFoundException('User not found');
      }

      const normalizedCountry = normalizeCountryName(dto.country);

      const user = await prisma.user.update({
        where: { id: userId },
        data: {
          ...(dto.dob && { dob: new Date(dto.dob) }),
          ...(dto.firstName && { firstName: dto.firstName }),
          ...(dto.lastName && { lastName: dto.lastName }),
          ...(normalizedCountry && { country: normalizedCountry }),
          ...(dto.address && { address: dto.address }),
          ...(dto.bvn && { bvn: dto.bvn }),
          ...(dto.nin && { nin: dto.nin }),
          ...(dto.state && { state: dto.state }),
          ...(dto.verify_photo && { verify_photo: dto.verify_photo }),
          ...(dto.postal_code && { postal_code: dto.postal_code }),
          kyc_status: 'PENDING',
        },
      });

      // Create Didit Hosted Verification Session
      const session = await this.diditService.createSession({
        userId,
        workflowId: dto.workflowId || 'a885a4bb-7c24-45db-a5db-a1ef8eb9e820',
        vendorData: `user-${userId}`,
        callbackUrl: dto.callbackUrl,
      });

      if (session?.session_id) {
        await prisma.user.update({
          where: { id: userId },
          data: {
            didit_session_id: session.session_id,
          },
        });
      }

      return {
        message: 'KYC details saved and Didit verification session created',
        data: user,
        session: {
          session_id: session.session_id,
          sessionId: session.session_id,
          url: session.url,
          session_token: session.session_token,
          status: session.status,
        },
        url: session.url,
        session_id: session.session_id,
      };
    } catch (error: any) {
      console.error('[KYC] updateKycDetails error', error);
      throw error;
    }
  }

  /**
   * Validates BVN via Didit Standalone v3 Database Validation
   */
  async verifyBvnWithDidit(userId: number, dto: VerifyBvnDto) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, firstName: true, lastName: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const firstName = dto.firstName || user.firstName || '';
    const lastName = dto.lastName || user.lastName || '';

    const result = await this.diditService.validateBvn(
      userId,
      firstName,
      lastName,
      dto.bvn,
    );

    const isMatch =
      result.status === 'Approved' ||
      result.match_type === 'full_match' ||
      result.validations?.some((v) => v.outcome_code === 'MATCH');

    if (isMatch) {
      await prisma.user.update({
        where: { id: userId },
        data: { bvn: dto.bvn.trim() },
      });
    }

    return {
      requestSuccessful: isMatch,
      responseMessage: isMatch ? 'BVN verified successfully' : 'BVN information mismatch',
      responseBody: {
        bvnInformationMatch: isMatch,
        ...result,
      },
      ...result,
    };
  }

  /**
   * Validates NIN via Didit Standalone v3 Database Validation
   */
  async verifyNinWithDidit(userId: number, dto: VerifyNinDto) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, firstName: true, lastName: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const firstName = dto.firstName || user.firstName || '';
    const lastName = dto.lastName || user.lastName || '';

    const result = await this.diditService.validateNin(
      userId,
      firstName,
      lastName,
      dto.nin,
    );

    const isMatch =
      result.status === 'Approved' ||
      result.match_type === 'full_match' ||
      result.validations?.some((v) => v.outcome_code === 'MATCH');

    if (isMatch) {
      await prisma.user.update({
        where: { id: userId },
        data: { nin: dto.nin.trim() },
      });
    }

    return {
      requestSuccessful: isMatch,
      responseMessage: isMatch ? 'NIN verified successfully' : 'NIN information mismatch',
      responseBody: {
        ninInformationMatch: isMatch,
        ...result,
      },
      ...result,
    };
  }

  /**
   * Verifies ID Document via Didit Standalone v3 ID Verification
   * and saves copies of front/back ID images to Cloudinary (site_assets/profile/kyc/id_card/front & back)
   */
  async verifyIdWithDidit(
    userId: number,
    frontImage: FileUploadInput,
    backImage?: FileUploadInput,
  ) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // 1. Upload ID card images to Cloudinary
    let frontImageUrl: string | undefined;
    let backImageUrl: string | undefined;

    if (frontImage) {
      try {
        frontImageUrl = await this.imageService.uploadFileInput(
          frontImage,
          'site_assets/profile/kyc/id_card/front',
        );
      } catch (uploadErr: any) {
        this.logger.warn(
          `Failed to upload KYC front ID card to Cloudinary: ${uploadErr?.message || uploadErr}`,
        );
      }
    }

    if (backImage) {
      try {
        backImageUrl = await this.imageService.uploadFileInput(
          backImage,
          'site_assets/profile/kyc/id_card/back',
        );
      } catch (uploadErr: any) {
        this.logger.warn(
          `Failed to upload KYC back ID card to Cloudinary: ${uploadErr?.message || uploadErr}`,
        );
      }
    }

    // 2. Perform Didit ID verification with base64 / blob
    const result = await this.diditService.verifyIdDocument(userId, frontImage, backImage);

    const isApproved =
      result.id_verification?.status === 'Approved' ||
      result.id_verification?.status === 'verified';

    if (isApproved) {
      const doc = result.id_verification;
      await prisma.user.update({
        where: { id: userId },
        data: {
          kyc_status: 'VERIFIED',
          kyc_tier: 'TIER_1',
          didit_verification_id: result.request_id,
          kyc_verified_at: new Date(),
          kyc_rejection_reason: null,
          ...(doc.date_of_birth && { dob: new Date(doc.date_of_birth) }),
          ...(doc.first_name && !user.firstName && { firstName: doc.first_name }),
          ...(doc.last_name && !user.lastName && { lastName: doc.last_name }),
        },
      });

      this.eventEmitter.emit('user.kyc.verified', { userId, tier: 'TIER_1' });
      this.eventEmitter.emit('user.wallet.updated', { userId });
    }

    return {
      requestSuccessful: isApproved,
      message: isApproved ? 'ID document verified successfully' : 'ID document verification pending or declined',
      data: result,
      frontImageUrl,
      backImageUrl,
    };
  }

  /**
   * Initiates a hosted Didit KYC verification session
   * POST /v3/session/
   */
  async initiateDiditHostedSession(
    userId: number,
    dto?: { callbackUrl?: string; workflowId?: string },
  ) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const session = await this.diditService.createSession({
      userId,
      workflowId: dto?.workflowId,
      callbackUrl: dto?.callbackUrl,
      vendorData: `user-${userId}`,
    });

    await prisma.user.update({
      where: { id: userId },
      data: {
        didit_session_id: session.session_id,
        ...(user.kyc_status !== 'VERIFIED' && { kyc_status: 'PENDING' }),
      },
    });

    return {
      message: 'Didit verification session initiated successfully',
      data: {
        session_id: session.session_id,
        sessionId: session.session_id,
        url: session.url,
        session_token: session.session_token,
        status: session.status,
      },
    };
  }

  /**
   * Alias for initiateDiditHostedSession
   */
  async initiateDiditKyc(
    userId: number,
    dto?: { callbackUrl?: string; workflowId?: string },
  ) {
    return this.initiateDiditHostedSession(userId, dto);
  }

  /**
   * Retrieves decision from Didit v3 session and updates user verification status
   * GET /v3/session/{session_id}/decision/
   */
  async syncDiditSessionDecision(userId: number, sessionId?: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const targetSessionId = sessionId || user.didit_session_id;

    if (!targetSessionId) {
      throw new BadRequestException('No Didit session ID found for user');
    }

    const decisionResp = await this.diditService.getSessionDecision(targetSessionId);
    const rawStatus = decisionResp.status || decisionResp.decision?.status || '';
    const status = String(rawStatus).toLowerCase();

    const isApproved =
      status === 'approved' ||
      status === 'verified' ||
      decisionResp.decision?.status === 'Approved' ||
      decisionResp.decision?.status === 'verified';

    const isDeclined =
      status === 'declined' ||
      status === 'rejected' ||
      decisionResp.decision?.status === 'Declined' ||
      decisionResp.decision?.status === 'Rejected';

    if (isApproved) {
      const verificationId =
        decisionResp.decision?.verification_id ||
        decisionResp.verification_id ||
        targetSessionId;

      const doc = decisionResp.decision?.id_verification;

      await prisma.user.update({
        where: { id: userId },
        data: {
          kyc_status: 'VERIFIED',
          kyc_tier: 'TIER_1',
          didit_verification_id: verificationId,
          kyc_verified_at: new Date(),
          kyc_rejection_reason: null,
          ...(doc?.date_of_birth && { dob: new Date(doc.date_of_birth) }),
          ...(doc?.first_name && !user.firstName && { firstName: doc.first_name }),
          ...(doc?.last_name && !user.lastName && { lastName: doc.last_name }),
        },
      });

      this.eventEmitter.emit('user.kyc.verified', { userId, tier: 'TIER_1' });
      this.eventEmitter.emit('user.wallet.updated', { userId });

      await this.notificationService.createNotification(
        userId,
        'KYC Verification Successful',
        'Your identity has been verified successfully! Your account limit has been upgraded.',
        'kyc_approved',
      );
    } else if (isDeclined) {
      const rejectionReasons =
        decisionResp.decision?.rejection_reasons ||
        decisionResp.rejection_reasons ||
        (decisionResp.decision?.reason
          ? [decisionResp.decision.reason]
          : ['Identity verification was not approved. Please try again.']);
      const reasonStr = Array.isArray(rejectionReasons)
        ? rejectionReasons.join(', ')
        : String(rejectionReasons);

      await prisma.user.update({
        where: { id: userId },
        data: {
          kyc_status: 'REJECTED',
          kyc_tier: 'TIER_0',
          kyc_rejection_reason: reasonStr,
        },
      });

      this.eventEmitter.emit('user.kyc.rejected', { userId, reason: reasonStr });

      await this.notificationService.createNotification(
        userId,
        'KYC Verification Failed',
        `Identity verification was unsuccessful: ${reasonStr}. You can retry verification at any time.`,
        'kyc_failed',
      );
    }

    return {
      message: 'Didit session decision synchronized successfully',
      data: {
        sessionId: targetSessionId,
        status: decisionResp.status,
        decision: decisionResp.decision,
        isApproved,
        isDeclined,
      },
    };
  }

  /**
   * Retrieves real-time KYC status, tier, and transaction limits for a user (SCRUM-350)
   */
  async checkKycStatus(userId: number): Promise<{
    isComplete: boolean;
    isSubmitted: boolean;
    status: string;
    tier: string;
    reason?: string;
    limits?: any;
    kycData?: any;
  }> {
    let user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        dob: true,
        firstName: true,
        lastName: true,
        country: true,
        address: true,
        bvn: true,
        nin: true,
        state: true,
        verify_photo: true,
        postal_code: true,
        kyc_status: true,
        kyc_tier: true,
        didit_session_id: true,
        didit_verification_id: true,
        kyc_rejection_reason: true,
        kyc_verified_at: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // If status is PENDING and there is a didit_session_id, try a sync in case webhook was delayed
    if (user.kyc_status === 'PENDING' && user.didit_session_id) {
      try {
        await this.syncDiditSessionDecision(userId, user.didit_session_id);
        const refreshedUser = await prisma.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            dob: true,
            firstName: true,
            lastName: true,
            country: true,
            address: true,
            bvn: true,
            nin: true,
            state: true,
            verify_photo: true,
            postal_code: true,
            kyc_status: true,
            kyc_tier: true,
            didit_session_id: true,
            didit_verification_id: true,
            kyc_rejection_reason: true,
            kyc_verified_at: true,
          },
        });
        if (refreshedUser) {
          user = refreshedUser;
        }
      } catch (err: any) {
        // Non-blocking sync error
      }
    }

    const isVerified = user.kyc_status === 'VERIFIED';
    const isSubmitted = user.kyc_status === 'PENDING' || isVerified;
    const limitStatus = await this.walletService.getTransactionLimitStatus(userId);

    return {
      isComplete: isVerified,
      isSubmitted,
      status: user.kyc_status,
      tier: user.kyc_tier,
      reason: user.kyc_rejection_reason || (isVerified ? undefined : 'Identity verification incomplete'),
      limits: limitStatus,
      kycData: {
        firstName: user.firstName || '',
        lastName: user.lastName || '',
        fullName: [user.firstName, user.lastName].filter(Boolean).join(' '),
        dob: user.dob ? user.dob.toISOString() : '',
        country: normalizeCountryName(user.country) || '',
        state: user.state || '',
        address: user.address || '',
        bvn: user.bvn || '',
        nin: user.nin || '',
        verify_photo: user.verify_photo || '',
        postal_code: user.postal_code || '',
      },
    };
  }

  async forgotPassword(email: string): Promise<{ message: string }> {
    const user = await prisma.user.findUnique({
      where: { email: email },
    });

    if (!user) {
      // To prevent email enumeration, return a generic message
      return {
        message:
          'If that email is registered, you will receive a password reset link.',
      };
    }
    // Generate a password reset token (for simplicity, using a random 6-digit code here)
    const resetToken = Math.floor(100000 + Math.random() * 900000).toString();
    const resetTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    await prisma.user.update({
      where: { email },
      data: {
        resetToken: resetToken,
        resetTokenExpiry: resetTokenExpiry,
      },
    });
    let splitToken = resetToken.split('');
    // Send password reset email
    await this.mail.sendForgotPassword(email, splitToken, user.username);

    return {
      message:
        'If that email is registered, you will receive a password reset link.',
    };
  }

  // reset-password
  async resetPassword(
    email: string,
    resetToken: string,
    newPassword: string,
  ): Promise<{ message: string }> {
    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user || !user.resetToken || !user.resetTokenExpiry) {
      throw new ForbiddenException('Invalid or expired reset token');
    }

    if (user.resetToken !== resetToken) {
      throw new ForbiddenException('Invalid or expired reset token');
    }
    if (new Date() > user.resetTokenExpiry) {
      throw new ForbiddenException('Invalid or expired reset token');
    }

    const hashedPassword = await argon.hash(newPassword);

    await prisma.user.update({
      where: { email },
      data: {
        password: hashedPassword,
        resetToken: null,
        resetTokenExpiry: null,
      },
    });

    this.notificationService
      .passwordChanged(user.id)
      .catch(() => undefined);

    return { message: 'Password has been reset successfully' };
  }

  async updateUserSubAccountCode(userId: number, dto: UpdateUserDto) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!dto.accountNumber || !dto.bankCode) {
      throw new BadRequestException('accountNumber and bankCode are required');
    }

    try {
      // ✅ Create subaccount
      // const subAccountCode = await this.monnifyService.createSubAccount({
      //   customerCurrency: dto.customerCurrency,
      //   customerAccountNumber: dto.accountNumber,
      //   customerAccountBankCode: dto.bankCode,
      //   customerEmailAddress: user.email,
      //   defaultSplitPercentage: dto.defaultSplitPercentage,
      // });
      const subAccountCode = 'mocked_sub_account_code';

      if (!subAccountCode) {
        throw new BadRequestException('Failed to create sub account');
      }

      // ✅ Update user with subaccount details
      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          subAccountCode,
          accountNumber: dto.accountNumber,
          bankCode: dto.bankCode,
        },
        select: {
          id: true,
          email: true,
          subAccountCode: true,
          accountNumber: true,
          bankCode: true,
        },
      });

      return {
        message: 'Sub account created and linked successfully',
        data: updatedUser,
      };
    } catch (error) {
      console.error('Subaccount creation failed:', error);

      throw new BadRequestException(error || 'Failed to create sub account');
    }
  }

  async updateUserDetails(userId: number, dto: UpdateUserDto) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    let hashedPassword: string | undefined;

    if (dto.new_password) {
      if (!dto.current_password) {
        throw new ForbiddenException('Current password is required');
      }

      const passwordMatches = await argon.verify(
        user.password,
        dto.current_password,
      );

      if (!passwordMatches) {
        throw new ForbiddenException('Current password is incorrect');
      }

      hashedPassword = await argon.hash(dto.new_password);
    }

    const patch: Record<string, unknown> = {};

    const assign = <K extends keyof UpdateUserDto>(key: K) => {
      if (dto[key] !== undefined) {
        patch[key as string] = dto[key];
      }
    };

    assign('firstName');
    assign('lastName');
    assign('email');
    assign('phone');
    assign('state');
    assign('address');
    assign('username');
    assign('testLevel');
    assign('ip_address');
    assign('location');
    assign('dob');
    assign('languagePreference');
    assign('subjectPreference');
    assign('bvn');
    assign('nin');
    assign('roleName');
    if (dto.country !== undefined) {
      patch.country = normalizeCountryName(dto.country);
    }
    assign('subscriptionPlan');
    assign('profilePicture');

    if (dto.address !== undefined) {
      patch.lastSeen = dto.address;
    }

    if (hashedPassword) {
      patch.password = hashedPassword;
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: patch,
    });

    return {
      message: 'User details updated successfully',
      data: updatedUser,
    };
  }

  private getSubscriptionEndDate(
    now: Date,
    durationDays: number,
    nextPlan: string,
    existingSubscription?: { subscriptionPlan: string; endDate: Date } | null,
  ): Date {
    const newEndDate = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
    if (!existingSubscription || existingSubscription.endDate <= now) {
      return newEndDate;
    }

    const planRank: Record<string, number> = {
      FREE: 0,
      PREMIUM_PRO: 1,
      PREMIUM_PRO_MAX: 2,
    };
    const currentRank = planRank[String(existingSubscription.subscriptionPlan).toUpperCase()] ?? 0;
    const nextRank = planRank[String(nextPlan).toUpperCase()] ?? 0;
    if (nextRank <= currentRank) return newEndDate;

    return new Date(newEndDate.getTime() + (existingSubscription.endDate.getTime() - now.getTime()));
  }

  async createSubscription(userId: number, dto: any): Promise<any> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (['superadmin', 'subadmin'].includes(user.roleName)) {
      throw new ForbiddenException(
        'Admins are not allowed to create subscriptions',
      );
    }

    const subscriptionPlan = dto.subscriptionPlan || 'PREMIUM_PRO';
    const amount = Number(dto.mandateAmount || dto.debitAmount || dto.amount || 6000);
    const isWalletPayment =
      dto.paymentMethod === 'wallet' ||
      dto.paymentMethod === 'WALLET' ||
      dto.paymentMethod?.toLowerCase() === 'superfanvault' ||
      dto.paymentMethod?.toLowerCase() === 'superfan_vault' ||
      !dto.paymentMethod;
    const subWallet = (dto.subWallet || 'checking').toLowerCase();

    if (isWalletPayment) {
      let wallet = await prisma.wallet.findUnique({ where: { userId } });
      if (!wallet) {
        wallet = await prisma.wallet.create({
          data: { userId, balance: 0, checkingBalance: 0, savingsBalance: 0 },
        });
      }

      const isSavings = subWallet === 'savings';
      // For internal transactions like Pro subscriptions, funds in holding state can be used
      const walletBalance = isSavings
        ? Number(wallet.savingsBalance) || 0
        : Number(wallet.checkingBalance) || 0;

      if (walletBalance < amount) {
        throw new BadRequestException(
          `Insufficient ${isSavings ? 'Savings' : 'Checking'} wallet balance. Required: ₦${amount.toFixed(2)}, Available: ₦${walletBalance.toFixed(2)}`,
        );
      }

      // Deduct from wallet
      if (isSavings) {
        await prisma.wallet.update({
          where: { userId },
          data: {
            savingsBalance: { decrement: amount },
            balance: { decrement: amount },
          },
        });
      } else {
        await prisma.wallet.update({
          where: { userId },
          data: {
            checkingBalance: { decrement: amount },
            balance: { decrement: amount },
          },
        });

        // Release hold from active held transactions since funds are used for internal transaction
        let remainingToConsume = amount;
        const heldTransactions = await prisma.walletTransaction.findMany({
          where: {
            userId,
            account_type: { in: ['Checking', 'checking'] },
            holdUntil: { gt: new Date() },
          },
          orderBy: { createdAt: 'asc' },
        });

        for (const tx of heldTransactions) {
          if (remainingToConsume <= 0) break;
          const txAmount = Number(tx.amount) || 0;
          if (txAmount <= remainingToConsume) {
            await prisma.walletTransaction.update({
              where: { id: tx.id },
              data: { holdUntil: null },
            });
            remainingToConsume -= txAmount;
          } else {
            await prisma.walletTransaction.update({
              where: { id: tx.id },
              data: { amount: txAmount - remainingToConsume },
            });
            await prisma.walletTransaction.create({
              data: {
                userId: tx.userId,
                amount: remainingToConsume,
                type: tx.type,
                currency: tx.currency,
                username: tx.username,
                account_name: tx.account_name,
                payment_method: tx.payment_method,
                bank_name: tx.bank_name,
                cardToken: tx.cardToken,
                wallet_address: tx.wallet_address,
                account_no: tx.account_no,
                account_type: tx.account_type,
                settlement_date: tx.settlement_date,
                reference: tx.reference ? `${tx.reference}-UNHELD` : null,
                status: tx.status,
                total_earnings: tx.total_earnings,
                payouts: tx.payouts,
                last_payout: tx.last_payout,
                payment_date: tx.payment_date,
                pending_balance: tx.pending_balance,
                rewardType: tx.rewardType,
                transactionType: tx.transactionType,
                description: tx.description,
                trx_ref: tx.trx_ref,
                holdUntil: null,
                walletId: tx.walletId,
              },
            });
            remainingToConsume = 0;
          }
        }
      }

      // Record wallet transaction
      await prisma.walletTransaction.create({
        data: {
          userId,
          amount,
          type: 'debit',
          currency: 'NGN',
          payment_method: 'subscription',
          account_type: isSavings ? 'Savings' : 'Checking',
          reference: `SUB-${Date.now()}`,
          status: 'SUCCESS',
          account_name: `Subscription (${subscriptionPlan})`,
          description: subscriptionPlan === 'PREMIUM_PRO_MAX'
            ? 'Pro Max Subscription Payment'
            : 'Pro Subscription Payment',
        },
      });
    }

    // Upsert subscription
    const existingSubscription = await prisma.subscription.findFirst({
      where: { userId: user.id },
    });

    let subscription;
    const now = new Date();
    const durationDays = subscriptionPlan === 'PREMIUM_PRO_MAX' ? 365 : 30;
    const endDate = this.getSubscriptionEndDate(
      now,
      durationDays,
      subscriptionPlan,
      existingSubscription,
    );

    if (existingSubscription) {
      subscription = await prisma.subscription.update({
        where: { id: existingSubscription.id },
        data: {
          subscriptionPlan,
          status: 'ACTIVE',
          amount,
          debitAmount: amount,
          paymentMethod: isWalletPayment ? 'WALLET' : 'CARD',
          startDate: now,
          endDate,
        },
      });
    } else {
      subscription = await prisma.subscription.create({
        data: {
          userId: user.id,
          mandateReference: `SUB-REF-${Date.now()}`,
          mandateCode: `SUB-CODE-${Date.now()}`,
          subscriptionPlan,
          status: 'ACTIVE',
          amount,
          debitAmount: amount,
          paymentMethod: isWalletPayment ? 'WALLET' : 'CARD',
          paymentReference: `SUB-${Date.now()}`,
          paymentStatus: 'PAID',
          startDate: now,
          endDate,
        },
      });
    }

    // Update user subscription plan
    await prisma.user.update({
      where: { id: userId },
      data: { subscriptionPlan },
    });

    this.notificationService
      .planUpgraded(userId, subscriptionPlan)
      .catch(() => undefined);

    if (isWalletPayment) {
      this.eventEmitter.emit('user.wallet.updated', { userId });
    }

    return {
      message: 'Subscription created successfully',
      data: subscription,
      user: { ...user, subscriptionPlan },
    };
  }

  async createSubscriptionWithCard(
    userId: number,
    dto: any,
  ): Promise<any> {
    // const trx = await this.monnifyService.queryTransaction(
    //   dto.transactionReference,
    // );
    const trx = { responseBody: { paymentStatus: 'PAID', cardDetails: { cardToken: 'mocked' }, amountPaid: 0, paymentReference: 'mocked', transactionReference: 'mocked' } };
    console.log(trx, 'log trx record');

    if (trx.responseBody.paymentStatus !== 'PAID') {
      throw new BadRequestException('Payment not successful');
    }

    const card = trx.responseBody.cardDetails;

    const now = new Date();

    const existingSubscription = await prisma.subscription.findFirst({
      where: { userId },
    });
    const durationDays = dto.subscriptionPlan === 'PREMIUM_PRO_MAX' ? 365 : 30;
    const endDate = this.getSubscriptionEndDate(
      now,
      durationDays,
      dto.subscriptionPlan,
      existingSubscription,
    );

    // ✅ create subscription
    const subscription = await prisma.subscription.create({
      data: {
        userId,
        subscriptionPlan: dto.subscriptionPlan,
        status: 'ACTIVE',
        amount: Number(trx.responseBody.amountPaid),
        debitAmount: dto.debitAmount,
        paymentMethod: 'CARD',
        cardToken: card?.cardToken,
        paymentReference: trx.responseBody.paymentReference,
        paymentStatus: trx.responseBody.paymentStatus,
        startDate: now,
        endDate,
      },
    });

    // ✅ create subscription debit record
    await prisma.subscriptionDebit.create({
      data: {
        subscriptionId: subscription.id,
        amount: Number(trx.responseBody.amountPaid),
        debitDate: subscription.startDate,
        paymentReference: trx.responseBody.paymentReference,
        transactionRef: trx.responseBody.transactionReference,
        status: 'PAID',
        narration: `Subscription payment for ${dto.subscriptionPlan}`,
      },
    });

    // update model User table

    await prisma.user.update({
      where: { id: userId },
      data: { subscriptionPlan: dto.subscriptionPlan },
    });

    this.notificationService
      .planUpgraded(userId, dto.subscriptionPlan)
      .catch(() => undefined);

    return subscription;
  }

async checkSubscriptionStatus(userId: number, mandateCode?: string): Promise<{
  status: string | null;
  subscriptionPlan: string | null;
}> {
  const now = new Date();
  const subscription = await prisma.subscription.findFirst({
    where: { 
      userId,
      ...(mandateCode && { mandateCode })
    },
    orderBy: { startDate: 'desc' },
  });

  if (!subscription) {
    return { status: null, subscriptionPlan: 'FREE' };
  }

  const isExpired = subscription.endDate ? new Date(subscription.endDate) < now : false;
  if (isExpired && subscription.status === 'ACTIVE') {
    await prisma.$transaction([
      prisma.subscription.update({
        where: { id: subscription.id },
        data: { status: 'EXPIRED' },
      }),
      prisma.user.update({
        where: { id: userId },
        data: { subscriptionPlan: 'FREE' },
      }),
    ]);
    return { status: 'EXPIRED', subscriptionPlan: 'FREE' };
  }

  return {
    status: subscription.status,
    subscriptionPlan: subscription.subscriptionPlan,
  };
}

async checkSubscriptionStatusbyUserId(userId: number): Promise<{
  subscriptionPlan: string | null;
}> {
  const now = new Date();
  const subscription = await prisma.subscription.findFirst({
    where: { userId },
    orderBy: { startDate: 'desc' },
  });

  if (subscription) {
    const isExpired = subscription.endDate ? new Date(subscription.endDate) < now : false;
    const isCancelled = String(subscription.status || '').toUpperCase() === 'CANCELLED';

    if (isExpired || isCancelled || String(subscription.status || '').toUpperCase() === 'EXPIRED') {
      if (subscription.status === 'ACTIVE' && isExpired) {
        await prisma.$transaction([
          prisma.subscription.update({
            where: { id: subscription.id },
            data: { status: 'EXPIRED' },
          }),
          prisma.user.update({
            where: { id: userId },
            data: { subscriptionPlan: 'FREE' },
          }),
        ]);
      }
      return { subscriptionPlan: 'FREE' };
    }

    return { subscriptionPlan: subscription.subscriptionPlan };
  }

  const user = await prisma.user.findFirst({
    where: { id: userId },
    select: { subscriptionPlan: true },
  });
  return {
    subscriptionPlan: user?.subscriptionPlan ?? 'FREE',
  };
}

async sweepExpiredSubscriptions(): Promise<number> {
  const now = new Date();
  const expiredSubs = await prisma.subscription.findMany({
    where: {
      status: 'ACTIVE',
      endDate: { lt: now },
    },
  });

  for (const sub of expiredSubs) {
    await prisma.$transaction([
      prisma.subscription.update({
        where: { id: sub.id },
        data: { status: 'EXPIRED' },
      }),
      prisma.user.update({
        where: { id: sub.userId },
        data: { subscriptionPlan: 'FREE' },
      }),
    ]);
  }

  return expiredSubs.length;
}

  async fetchClients(params: {
    page?: number;
    perPage?: number;
    status?: string;
    plan?: string;
    search?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }): Promise<any> {
    try {
      await this.sweepExpiredSubscriptions().catch(() => 0);
      const page = Math.max(1, Number(params.page) || 1);
      const perPage = Math.max(1, Number(params.perPage) || 10);
      const { status, plan, search, sortBy = 'createdAt', sortOrder = 'desc' } = params;

      const skip = (page - 1) * perPage;

      const baseWhere: any = {
        roleName: 'client',
      };

      const where: any = { ...baseWhere };

      if (status) {
        const normalized = status.toLowerCase().trim();
        if (normalized === 'active') {
          where.active = true;
        } else if (normalized === 'inactive') {
          where.active = false;
        } else if (normalized === 'online') {
          where.isOnline = true;
        } else if (normalized === 'offline') {
          where.isOnline = false;
        } else if (normalized === 'banned') {
          where.isBanned = true;
        }
      }

      if (plan) {
        const normalizedPlan = plan.toUpperCase().trim();
        if (normalizedPlan === 'FREE') {
          where.subscriptionPlan = 'FREE';
        } else if (normalizedPlan === 'PREMIUM_PRO' || normalizedPlan === 'PRO') {
          where.subscriptionPlan = 'PREMIUM_PRO';
        } else if (normalizedPlan === 'PREMIUM_PRO_MAX' || normalizedPlan === 'PRO_MAX' || normalizedPlan === 'PRO MAX') {
          where.subscriptionPlan = 'PREMIUM_PRO_MAX';
        } else if (normalizedPlan === 'PREMIUM') {
          where.subscriptionPlan = { in: ['PREMIUM_PRO', 'PREMIUM_PRO_MAX'] };
        }
      }

      if (search && search.trim()) {
        const q = search.trim();
        where.OR = [
          { username: { contains: q, mode: 'insensitive' } },
          { firstName: { contains: q, mode: 'insensitive' } },
          { lastName: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q, mode: 'insensitive' } },
          { bvn: { contains: q, mode: 'insensitive' } },
          { nin: { contains: q, mode: 'insensitive' } },
          ...getCountrySearchFilters(q),
          { state: { contains: q, mode: 'insensitive' } },
        ];
      }

      const orderBy: any = {};
      if (['createdAt', 'username', 'email', 'firstName', 'lastName', 'dob'].includes(sortBy)) {
        orderBy[sortBy] = sortOrder === 'asc' ? 'asc' : 'desc';
      } else {
        orderBy.createdAt = 'desc';
      }

      const [clients, total, activeCount, inactiveCount, bannedCount] = await prisma.$transaction([
        prisma.user.findMany({
          where,
          skip,
          take: perPage,
          orderBy,
        }),
        prisma.user.count({ where }),
        prisma.user.count({ where: { ...baseWhere, active: true } }),
        prisma.user.count({ where: { ...baseWhere, active: false } }),
        prisma.user.count({ where: { ...baseWhere, isBanned: true } }),
      ]);

      const clientIds = clients.map((c) => c.id);

      const subscriptions = clientIds.length > 0
        ? await prisma.subscription.findMany({
            where: { userId: { in: clientIds } },
            orderBy: { startDate: 'desc' },
          })
        : [];

      const subscriptionMap = subscriptions.reduce((acc, sub) => {
        if (!acc[sub.userId]) {
          acc[sub.userId] = sub;
        }
        return acc;
      }, {} as Record<number, any>);

      const formatted = clients.map((user) => {
        const sub = subscriptionMap[user.id];

        const now = new Date();
        const rawStatus = String(sub?.status || '').toUpperCase();
        const isExpired = sub?.endDate ? new Date(sub.endDate) < now : false;
        const isEnded = isExpired || rawStatus === 'EXPIRED' || rawStatus === 'CANCELLED';

        const effectivePlan = isEnded ? 'FREE' : (user.subscriptionPlan || (sub?.subscriptionPlan ?? 'FREE'));
        let subscriptionName = 'Free';
        let planTier: string | null = null;

        if (!isEnded && (effectivePlan === 'PREMIUM_PRO' || effectivePlan === 'PREMIUM_PRO_MAX')) {
          subscriptionName = 'Premium';
          planTier = effectivePlan === 'PREMIUM_PRO' ? 'Pro' : 'Pro Max';
        } else if (effectivePlan === 'FREE' || isEnded) {
          subscriptionName = 'Free';
          planTier = null;
        } else if (effectivePlan) {
          subscriptionName = String(effectivePlan);
        }

        // Compute subscription status: Active, Expired, Cancelled, or None
        let subscriptionStatus = 'None';
        if (sub) {
          if (rawStatus === 'CANCELLED') {
            subscriptionStatus = 'Cancelled';
          } else if (rawStatus === 'EXPIRED' || isExpired) {
            subscriptionStatus = 'Expired';
          } else if (rawStatus === 'ACTIVE') {
            subscriptionStatus = 'Active';
          } else {
            subscriptionStatus = sub.status || 'Active';
          }
        } else if (effectivePlan === 'PREMIUM_PRO' || effectivePlan === 'PREMIUM_PRO_MAX') {
          subscriptionStatus = 'Active';
        }

        let age: number | null = null;
        if (user.dob) {
          const birth = new Date(user.dob);
          if (!isNaN(birth.getTime())) {
            const today = new Date();
            let calculatedAge = today.getFullYear() - birth.getFullYear();
            const monthDiff = today.getMonth() - birth.getMonth();
            if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birth.getDate())) {
              calculatedAge--;
            }
            age = calculatedAge >= 0 ? calculatedAge : null;
          }
        }

        const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.username;

        return {
          id: user.id,
          username: user.username,
          displayPhoto: user.profilePicture || user.verify_photo || null,
          profilePicture: user.profilePicture || null,
          name: fullName,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          phone: user.phone || null,
          dateRegistered: user.createdAt,
          createdAt: user.createdAt,
          subscriptionPlan: effectivePlan,
          subscription: subscriptionName,
          plan: planTier,
          subscriptionStatus,
          subscriptionDate: sub?.startDate ?? null,
          subscriptionExpiry: sub?.endDate ?? null,
          birthDate: user.dob ?? null,
          dob: user.dob ?? null,
          age,
          country: normalizeCountryName(user.country),
          state: user.state || null,
          verifiedPhoto: user.verify_photo || null,
          verify_photo: user.verify_photo || null,
          bvn: user.bvn || null,
          nin: user.nin || null,
          residentialAddress: user.address || null,
          address: user.address || null,
          postal_code: user.postal_code || null,
          status: user.active ? 'active' : 'inactive',
          active: user.active,
          isOnline: user.isOnline,
          isBanned: user.isBanned,
          lastLogin: user.login_timestamp ?? null,
          login_timestamp: user.login_timestamp ?? null,
          location: user.location || null,
          ip_address: user.ip_address || null,
          kyc_status: user.kyc_status,
          kyc_tier: user.kyc_tier,
          report: {
            banReason: user.banReason || '',
            banCategory: user.banCategory || '',
            unbanReason: user.unBanReason || '',
          },
        };
      });

      return {
        data: formatted,
        meta: {
          page,
          perPage,
          total,
          lastPage: Math.ceil(total / perPage),
          hasNextPage: page < Math.ceil(total / perPage),
          hasPrevPage: page > 1,
        },
        counts: {
          total,
          active: activeCount,
          inactive: inactiveCount,
          banned: bannedCount,
        },
        statusCounts: {
          active: activeCount,
          inactive: inactiveCount,
          banned: bannedCount,
        },
      };
    } catch (error) {
      throw error;
    }
  }

  async fetchSubadmin(params: {
    page: number;
    perPage: number;
    status?: string;
  }): Promise<any> {
    try {
      const { page = 1, perPage = 10, status } = params;

      const skip = (page - 1) * perPage;

      const baseRoleWhere = {
        roleName: { in: ['superadmin', 'subadmin'] },
      };

      const where: any = { ...baseRoleWhere };

      if (status) {
        const normalized = status.toLowerCase().trim();
        if (normalized === 'active') {
          where.active = true;
        } else if (normalized === 'inactive') {
          where.active = false;
        }
      }

      const [users, total, activeCount, inactiveCount] = await prisma.$transaction([
        prisma.user.findMany({
          where,
          skip,
          take: perPage,
          orderBy: { createdAt: 'desc' },
        }),
        prisma.user.count({
          where,
        }),
        prisma.user.count({
          where: { ...baseRoleWhere, active: true },
        }),
        prisma.user.count({
          where: { ...baseRoleWhere, active: false },
        }),
      ]);

      // 👉 Get subadmin users
      const subadminUsers = users.filter((u) => u.roleName === 'subadmin');

      const subadminIds = subadminUsers.map((u) => u.id);

      // 👉 Fetch SubAdmin records
      const subAdmins = await prisma.subAdmin.findMany({
        where: {
          userId: { in: subadminIds },
        },
      });

      // 👉 Map: userId → subAdminId
      const subAdminMap = subAdmins.reduce(
        (acc, s) => {
          acc[s.userId] = s.id;
          return acc;
        },
        {} as Record<number, number>,
      );

      // 👉 Extract real subAdmin IDs
      const actualSubAdminIds = Object.values(subAdminMap);

      // 👉 Fetch permissions
      const permissions = await prisma.subAdminPermission.findMany({
        where: {
          subAdminId: { in: actualSubAdminIds },
        },
        include: {
          permission: true,
        },
      });

      // 👉 Group by subAdminId
      const permissionMap = permissions.reduce(
        (acc, item) => {
          if (!acc[item.subAdminId]) {
            acc[item.subAdminId] = [];
          }
          if (item.permission?.name !== 'home' && item.permission?.id !== 31) {
            acc[item.subAdminId].push(item.permission);
          }
          return acc;
        },
        {} as Record<number, any[]>,
      );

      // 👉 Attach permissions correctly
      const formatted = users.map((user) => {
        const photos = {
          profilePicture: user.profilePicture ?? null,
          profileThumb: user.profileThumb ?? null,
          photo_url: user.profilePicture ?? null,
          thumb_url: user.profileThumb ?? null,
        };
        if (user.roleName !== 'subadmin') {
          return { ...user, ...photos, permissions: [] };
        }

        const subAdminId = subAdminMap[user.id];

        return {
          ...user,
          ...photos,
          permissions: subAdminId ? permissionMap[subAdminId] || [] : [],
        };
      });

      return {
        data: formatted,
        meta: {
          page,
          perPage,
          total,
          lastPage: Math.ceil(total / perPage),
        },
        counts: {
          active: activeCount,
          inactive: inactiveCount,
          total: activeCount + inactiveCount,
        },
        statusCounts: {
          active: activeCount,
          inactive: inactiveCount,
        },
      };
    } catch (error) {
      throw error;
    }
  }

  private async notifyAdmins(
    title: string,
    message: string,
    type: string,
    data?: Prisma.InputJsonValue,
  ) {
    try {
      const admins = await prisma.user.findMany({
        where: { roleName: { in: ['superadmin', 'subadmin'] } },
        select: { id: true },
      });
      await Promise.all(
        admins.map((admin) =>
          this.notificationService.createNotification(
            admin.id,
            title,
            message,
            type,
            undefined,
            undefined,
            data,
          ),
        ),
      );
    } catch (error) {
      this.logger.error(
        `Failed to notify admins for ${type}: ${
          error instanceof Error ? error.message : error
        }`,
      );
    }
  }

  private async logModerationActivity(activity: {
    type: ActivityType;
    actorId?: number;
    actorName: string;
    actorEmail: string;
    metadata: Record<string, any>;
  }) {
    try {
      await this.taskService.logActivity(activity);
    } catch (error) {
      this.logger.error(
        `Failed to log ${activity.type} activity: ${
          error instanceof Error ? error.message : error
        }`,
      );
    }
  }

  async banClient(
    id: number,
    banReason: string,
    banCategory: string,
    creatorId: number,
  ) {
    try {
      // 1. Check if target user exists
      const existingUser = await prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          username: true,
          email: true,
          clerkUserId: true,
        },
      });

      if (!existingUser) {
        throw new NotFoundException('User not found');
      }

      const actingAdmin = await prisma.user.findUnique({
        where: { id: creatorId },
        select: { id: true, username: true, firstName: true },
      });
      const adminUsername =
        actingAdmin?.username || actingAdmin?.firstName || `admin_${creatorId}`;
      const targetUsername =
        existingUser.username || existingUser.firstName || `user_${id}`;
      const targetEmail = existingUser.email || '';
      const reason = String(banReason || '').trim();

      // 3. Update user (ban)
      const user = await prisma.user.update({
        where: { id },
        data: {
          isBanned: true,
          banReason,
          banCategory,
          isOnline: false,
          active: false,
        },
        select: {
          firstName: true,
          lastName: true,
          username: true,
        },
      });

      // Push the ban to every live socket first so the client can log out
      // immediately, without waiting on external Clerk/email/history calls.
      this.notificationService.kickUserForBan(
        id,
        buildAccountBannedPayload(banReason),
      );
      try {
        this.presenceGateway.setUserOffline(id);
      } catch {
        // presence broadcast is non-fatal
      }

      // Invalidate all Clerk sessions so no refresh/new token can keep the
      // account alive after the existing socket is closed.
      const revokeSessionsPromise = this.clerkService
        .revokeAllSessionsForUser({
          clerkUserId: existingUser.clerkUserId,
          email: existingUser.email,
        })
        .catch((error) => {
          this.logger.warn(
            `Failed to revoke Clerk sessions for banned user ${id}: ${
              error instanceof Error ? error.message : error
            }`,
          );
          return 0;
        });

      this.notificationService
        .accountBanned(id, banReason)
        .catch(() => undefined);

      // 4. Create history (you can also include creator name if needed)
      const historyPromise = this.taskService.createClientHistory({
        userId: id,
        creatorId,
        type: 'REPORT',
        title: 'User Banned',
        description: `${banReason}`,
        submittedBy: 'ADMIN',
      });

      await Promise.all([
        historyPromise,
        Promise.race([
          revokeSessionsPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 5000)),
        ]),
      ]);

      await this.notifyAdmins(
        'User banned',
        `Admin @${adminUsername} banned @${targetUsername}`,
        'client_account_banned',
        {
          event: 'client_banned',
          account_type: 'client',
          banned_by_username: adminUsername,
          actor_username: adminUsername,
          admin_username: adminUsername,
          target_username: targetUsername,
          ...(reason ? { reason } : {}),
        },
      );
      await this.logModerationActivity({
        type: ActivityType.client_account_banned,
        actorId: id,
        actorName: targetUsername,
        actorEmail: targetEmail,
        metadata: {
          label: 'Client banned:',
          event: 'client_banned',
          target_username: targetUsername,
          banned_by_username: adminUsername,
          actor_username: adminUsername,
          ...(reason ? { reason } : {}),
          mask_email: true,
        },
      });

      return {
        message: 'Client banned successfully',
        data: user,
        //   adminDetails: {
        //   creatorFirstName: creator.firstName,
        //   creatorLastName: creator.lastName,
        //   creatorUserName: creator.username
        // }
      };
    } catch (error) {
      throw error;
    }
  }

  // async unbanClient(id: number, unbanReason: string, banCategory: string, creatorId: number) {
  //   try {
  //     const user = await prisma.user.update({
  //       where: { id },
  //       data: {
  //         isBanned: false,
  //         banReason: null,
  //         unBanReason: unbanReason,
  //         banCategory,
  //         active: true,
  //       },
  //     });

  //     await this.taskService.createClientHistory({
  //       userId: id,
  //       creatorId,
  //       type: 'REPORT',
  //       title: "User Unbanned",
  //       description: unbanReason,
  //       submittedBy: 'ADMIN',
  //     });

  //     return {
  //       message: 'Client unbanned successfully',
  //       data: user,
  //     };
  //   } catch (error) {
  //     throw error;
  //   }
  // }

  async unbanClient(
    id: number,
    unbanReason: string,
    banCategory: string,
    creatorId: number,
  ) {
    try {
      // 1. Check if target user exists
      const existingUser = await prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          username: true,
          email: true,
          isBanned: true,
        },
      });

      if (!existingUser) {
        throw new NotFoundException('User not found');
      }

      // Optional: prevent unbanning a user that isn’t banned
      if (!existingUser.isBanned) {
        throw new BadRequestException('User is not banned');
      }

      const actingAdmin = await prisma.user.findUnique({
        where: { id: creatorId },
        select: { id: true, username: true, firstName: true },
      });
      const adminUsername =
        actingAdmin?.username || actingAdmin?.firstName || `admin_${creatorId}`;
      const targetUsername =
        existingUser.username || existingUser.firstName || `user_${id}`;
      const targetEmail = existingUser.email || '';

      // 3. Update user (unban)
      const user = await prisma.user.update({
        where: { id },
        data: {
          isBanned: false,
          banReason: null,
          unBanReason: unbanReason,
          banCategory,
          active: true,
        },
        select: {
          firstName: true,
          lastName: true,
          username: true,
        },
      });

      this.notificationService
        .accountUnbanned(id)
        .catch(() => undefined);

      // 4. Create history
      await this.taskService.createClientHistory({
        userId: id,
        creatorId,
        type: 'REPORT',
        title: 'User Unbanned',
        description: `${unbanReason}`,
        submittedBy: 'ADMIN',
      });

      await this.notifyAdmins(
        'User unbanned',
        `Admin @${adminUsername} restored @${targetUsername}'s access`,
        'client_account_unbanned',
        {
          event: 'client_unbanned',
          account_type: 'client',
          unbanned_by_username: adminUsername,
          actor_username: adminUsername,
          admin_username: adminUsername,
          target_username: targetUsername,
        },
      );
      await this.logModerationActivity({
        type: ActivityType.client_account_unbanned,
        actorId: id,
        actorName: targetUsername,
        actorEmail: targetEmail,
        metadata: {
          label: 'Client unbanned:',
          event: 'client_unbanned',
          target_username: targetUsername,
          actor_username: adminUsername,
          mask_email: true,
        },
      });

      return {
        message: 'Client unbanned successfully',
        data: user,
      };
    } catch (error) {
      throw error;
    }
  }

  async getBanStatus(id: number) {
    try {
      const user = await prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          email: true,
          isBanned: true,
        },
      });

      if (!user) {
        throw new NotFoundException('User not found');
      }

      return {
        message: 'User ban status fetched successfully',
        data: {
          id: user.id,
          email: user.email,
          isBanned: user.isBanned,
        },
      };
    } catch (error) {
      throw error;
    }
  }

  async getReferralLink(userId: number) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        referral_code: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const baseUrl = process.env.FRONTEND_URL || 'https://superfan.com';

    const referralLink = `${baseUrl}/signup?ref=${user.referral_code}`;

    return {
      referralCode: user.referral_code,
      referralLink,
    };
  }

  async findAllUsers() {
    try {
      const users = await prisma.user.findMany({});
      return { message: 'All users', data: users };
    } catch (error) {
      throw error;
    }
  }

  async getTopEarners(limit = 10) {
    try {
      const topUsers = await prisma.user.findMany({
        orderBy: { lifetimePoints: 'desc' },
        take: limit,
        select: {
          id: true,
          username: true,
          firstName: true,
          lastName: true,
          lifetimePoints: true,
          referral_code: true,
        },
      });

      return {
        message: 'Top earners fetched successfully',
        data: topUsers,
      };
    } catch (error) {
      throw error;
    }
  }

  async findAllUsersWithReferralCodes() {
    try {
      const users = await prisma.user.findMany({
        select: {
          id: true,
          username: true,
          email: true,
          referral_code: true,
        },
        orderBy: { id: 'asc' },
      });
      return {
        total: users.length,
        data: users,
      };
    } catch (error) {
      throw error;
    }
  }

  async deleteUser(id: number, password?: string, adminActorId?: number) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: id },
      });
      if (!user) {
        throw new NotFoundException('User not found');
      }
      if (password && user.password) {
        const passwordMatches = await argon.verify(user.password, password);
        if (!passwordMatches) {
          throw new ForbiddenException('Current password is incorrect');
        }
      }

      const closingAdmin =
        adminActorId && adminActorId !== id
          ? await prisma.user.findUnique({
              where: { id: adminActorId },
              select: { id: true, username: true, firstName: true },
            })
          : null;
      const closingAdminUsername =
        closingAdmin?.username || closingAdmin?.firstName || '';
      const closedUserUsername =
        user.username || user.firstName || `user_${id}`;
      const closedUserEmail = user.email || '';
      const closedUserRole = String(user.roleName || '').toLowerCase();

      // 1. Revoke access from Clerk
      if (user.clerkUserId && this.clerkService) {
        await this.clerkService
          .getClient()
          .users.deleteUser(user.clerkUserId)
          .catch((err) => {
            console.warn(`[deleteUser] Failed to delete Clerk user ${user.clerkUserId}:`, err);
          });
      }

      // 2. Clear private payment cards and withdrawal accounts
      await prisma.userCard.deleteMany({ where: { userId: id } }).catch(() => null);
      await prisma.userWithdrawalBank.deleteMany({ where: { userId: id } }).catch(() => null);
      await prisma.userWithdrawalWallet.deleteMany({ where: { userId: id } }).catch(() => null);
      await prisma.userDevice.deleteMany({ where: { userId: id } }).catch(() => null);

      // 3. Soft-delete and anonymize user PII (preserves accounting, reward & subscription history)
      const timestamp = Date.now();
      await prisma.user.update({
        where: { id: id },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
          active: false,
          isOnline: false,
          email: `deleted_${id}_${timestamp}@deleted.superfan.invalid`,
          username: `deleted_user_${id}_${timestamp}`,
          firstName: 'Deleted',
          lastName: 'User',
          phone: null,
          clerkUserId: null,
          referral_code: null,
          profilePicture: null,
          verify_photo: null,
          address: null,
          bvn: null,
          nin: null,
          resetToken: null,
          verificationCode: null,
        },
      });

      if (closingAdminUsername && closedUserRole === 'client') {
        await this.notifyAdmins(
          'Account closed',
          `Admin @${closingAdminUsername} closed @${closedUserUsername}'s client account`,
          'client_account_closed',
          {
            account_closed: true,
            account_type: 'client',
            closed_by_username: closingAdminUsername,
            actor_username: closingAdminUsername,
            target_username: closedUserUsername,
          },
        );
      } else if (!closingAdminUsername && closedUserRole === 'client') {
        await this.notifyAdmins(
          'Account closed by user',
          `@${closedUserUsername} closed their own client account`,
          'client_account_closed_by_user',
          {
            account_closed: true,
            account_type: 'client',
            target_username: closedUserUsername,
            username: closedUserUsername,
            actor_username: closedUserUsername,
            closed_by: 'user',
          },
        );
        await this.logModerationActivity({
          type: ActivityType.client_account_closed,
          actorId: id,
          actorName: closedUserUsername,
          actorEmail: closedUserEmail,
          metadata: {
            label: 'Client account closed:',
            event: 'client_account_closed',
            target_username: closedUserUsername,
            closed_by: 'user',
            mask_email: true,
          },
        });
      }

      return { message: 'User deleted successfully' };
    } catch (error) {
      throw error;
    }
  }

  async markOffline(userId: number) {
    await prisma.user.update({
      where: { id: userId },
      data: {
        isOnline: false,
        lastSeen: new Date(),
      },
    });
  }

  async logout(userId: number): Promise<{ message: string }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    await prisma.user.update({
      where: { id: userId },
      data: {
        isOnline: false,
        lastSeen: new Date(),
      },
    });

    // 🔥 notify gateway
    this.presenceGateway.setUserOffline(userId);

    return { message: 'Logout successful' };
  }

  async generateMagicLink(user: User) {
    const clerkUser = await this.clerkService.findByEmail(user.email);

    if (!clerkUser?.id) {
      throw new BadRequestException(
        'User is not linked to Clerk. Cannot generate magic link.',
      );
    }

    const clerkSignInToken = await this.clerkService.createSignInTicket(
      clerkUser.id,
    );

    const frontendUrl =
      process.env.FRONTEND_URL || 'https://app.superfan.ng';

    return {
      magicLinkURI: `${frontendUrl}/auth/magic?token=${clerkSignInToken}&userId=${user.id}&email=${encodeURIComponent(
        user.email,
      )}`,
      clerkSignInToken,
    };
  }

  async formatBirthDate(dateString: string) {
    const date = new Date(dateString);

    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = date.getFullYear();

    return `${year}-${month}-${day}`;
  }

  async updateDailyStreak(userId: number): Promise<{ streak: number }> {
    const now = new Date();
    const { transition, priorStreak } = await prisma.$transaction(
      async (tx) => {
        // Same transaction-scoped key as the Go quiz finalizer, so a legacy
        // submit and a v2 finalize cannot interleave a streak transition.
        // executeRaw avoids Prisma deserializing the function's void result.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${FINALIZE_LOCK_NAMESPACE}::int, ${userId}::int)`;

        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { dailyStreak: true, lastStreakDate: true },
        });
        if (!user) {
          throw new NotFoundException('User not found');
        }

        const priorStreak = user.dailyStreak ?? 0;
        const next = computeDailyStreakTransition(priorStreak, user.lastStreakDate, now);
        if (next.incrementedToday) {
          await tx.user.update({
            where: { id: userId },
            data: { dailyStreak: next.currentDays, lastStreakDate: now },
          });
        }
        return { transition: next, priorStreak };
      },
      { timeout: 15000 },
    );

    try {
      const streakWasReset =
        transition.incrementedToday && transition.bonusDays === 0 && priorStreak > 0;
      if (streakWasReset) {
        await this.notificationService.streakReset(userId);
      } else if (transition.incrementedToday && transition.currentDays === 5) {
        await this.notificationService.streakMilestone(userId, transition.currentDays);
      }
    } catch (error) {
      this.logger.warn(`Failed to send streak notification for user ${userId}: ${error}`);
    }

    return { streak: transition.currentDays };
  }

async findUserByEmail(email: string): Promise<any> {
  return prisma.user.findUnique({
    where: { email },
  });
}

  async registerClerkUser(data: {
    clerkUserId: string;
    email: string;
    firstName: string;
    lastName: string;
    username: string;
    phone: string;
    login_method: string;
    referralCode?: string;
    ip_address?: string | null;
    active?: boolean;
  }): Promise<any> {
    const referralCode = generateReferralCode(data.firstName);
    const user = await prisma.user.create({
      data: {
        clerkUserId: data.clerkUserId,
        email: data.email,
        firstName: data.firstName,
        lastName: data.lastName,
        username: data.username,
        password: '',
        login_method: data.login_method,
        phone: data.phone,
        roleName: 'client',
        subscriptionPlan: 'FREE',
        referral_code: referralCode,
        referredByCode: data.referralCode || null,
        active: data.active ?? true,
        ip_address: data.ip_address || null,
      },
    });

    // Create wallet
    await prisma.wallet.create({ data: { userId: user.id } });

    // Handle referral bonuses
    if (data.referralCode) {
      await this.processReferralSignup(user, data.referralCode);
    }

    // Log user registration activity for platform updates
    try {
      await this.taskService.userRegistered({
        id: user.id,
        name: user.username || user.firstName || 'User',
        email: user.email,
        role: user.roleName || 'client',
      });
    } catch (activityErr) {
      console.error('[UserService] Failed to log userRegistered activity:', activityErr);
    }

    // Welcome email is triggered automatically once user email/OTP is verified

    return user;
  }

  async processReferralSignup(user: User, referralCode?: string) {
    console.log('[Referral][START] processReferralSignup', {
      refereeId: user.id,
      refereeUsername: user.username,
      referralCode,
    });

    if (!referralCode) {
      console.log('[Referral][END] No referralCode provided');
      return;
    }

    const referrer = await prisma.user.findUnique({
      where: { referral_code: referralCode.toUpperCase() },
    });

    if (!referrer) {
      console.log('[Referral][END] Referrer not found for code', referralCode);
      return;
    }

    console.log('[Referral] Referrer found', {
      referrerId: referrer.id,
      referrerUsername: referrer.username,
    });

    // Block self-referrals (same user ID, email, phone, or IP address)
    const isSelfReferral =
      referrer.id === user.id ||
      (user.email && referrer.email && user.email.toLowerCase() === referrer.email.toLowerCase()) ||
      (user.phone && referrer.phone && user.phone === referrer.phone) ||
      (user.ip_address && referrer.ip_address && user.ip_address === referrer.ip_address);

    if (isSelfReferral) {
      console.warn(
        `[Referral] Self-referral attempt blocked for user ${user.id} attempting to use referral code ${referralCode}`,
      );
      return;
    }

    const existingReferral = await prisma.referral.findFirst({
      where: { refereeId: user.id },
    });

    if (existingReferral && existingReferral.referrerId !== referrer.id) {
      console.warn('[Referral] Existing referral attribution does not match code', {
        refereeId: user.id,
        existingReferrerId: existingReferral.referrerId,
        suppliedReferrerId: referrer.id,
      });
      return;
    }

    const referralRecord = existingReferral ?? await prisma.referral.create({
      data: {
        referrerId: referrer.id,
        refereeId: user.id,
        signupRewardGiven: false,
        testRewardGiven: false,
        status: 'SIGNED_UP',
      },
    });

    const signupReference = `REFERRAL_SIGNUP_${referralRecord.id}`;
    const refereeSignupReference = `REFERRAL_SIGNUP_REFEREE_${referralRecord.id}`;
    const nairaAmount = await this.pointsConversionUtil.pointsToNaira(20000);

    if (referralRecord.signupRewardGiven) {
      const legacyCredit = await prisma.walletTransaction.findFirst({
        where: {
          userId: referrer.id,
          type: 'credit',
          account_type: 'Savings',
          description: 'Referral Bonus - Sign up',
          createdAt: {
            gte: referralRecord.createdAt,
            lte: new Date(referralRecord.createdAt.getTime() + 120_000),
          },
        },
        select: { id: true },
      });

      const recoveredRewards = await prisma.$transaction(async (tx) => {
        const referrerWalletCredited = legacyCredit
          ? false
          : await this.creditReferralSignupWallet(
              tx,
              referrer.id,
              nairaAmount,
              signupReference,
              'Referral Bonus - Sign up',
            );
        const refereeRewardGranted = await this.grantRefereeSignupBonus(
          tx,
          user.id,
          referralRecord.id,
          nairaAmount,
        );

        return { referrerWalletCredited, refereeRewardGranted };
      });

      if (recoveredRewards.referrerWalletCredited) {
        this.emitReferralWalletUpdated(referrer.id);
        await this.notificationService.referralSignupBonus(referrer.id, user.username);
      }
      if (recoveredRewards.refereeRewardGranted) {
        this.emitReferralWalletUpdated(user.id);
        await this.notificationService.refereeSignupBonus(user.id);
      }
      return;
    }

    console.log('[Referral] Referral record created', {
      referralId: referralRecord.id,
      referrerId: referrer.id,
      refereeId: user.id,
    });

    const rewardsGranted = await prisma.$transaction(async (tx) => {
      const claim = await tx.referral.updateMany({
        where: { id: referralRecord.id, signupRewardGiven: false },
        data: { signupRewardGiven: true },
      });
      if (claim.count !== 1) return null;

      const point = await tx.point.create({
        data: {
          userId: referrer.id,
          points: 20000,
          reference: `POINTS_REFERRAL_SIGNUP_${referralRecord.id}`,
          type: 'referral_signup',
          accountType: 'Savings',
        },
      });

      const refereePoint = await tx.point.create({
        data: {
          userId: user.id,
          points: 20000,
          reference: `POINTS_REFERRAL_SIGNUP_REFEREE_${referralRecord.id}`,
          type: 'referee_signup_bonus',
          accountType: 'Savings',
        },
      });

      await tx.user.update({
        where: { id: referrer.id },
        data: { lifetimePoints: { increment: 20000 } },
      });
      await tx.user.update({
        where: { id: user.id },
        data: { lifetimePoints: { increment: 20000 } },
      });

      const referrerWalletCredited = await this.creditReferralSignupWallet(
        tx,
        referrer.id,
        nairaAmount,
        signupReference,
        'Referral Bonus - Sign up',
      );
      const refereeWalletCredited = await this.creditReferralSignupWallet(
        tx,
        user.id,
        nairaAmount,
        refereeSignupReference,
        'Referee Bonus - Sign up',
      );

      console.log('[Referral] Point created', {
        pointId: point.id,
        userId: referrer.id,
        points: point.points,
        type: point.type,
      });
      console.log('[Referral] Referee point created', {
        pointId: refereePoint.id,
        userId: user.id,
        points: refereePoint.points,
        type: refereePoint.type,
      });

      return { referrerWalletCredited, refereeWalletCredited };
    });

    if (!rewardsGranted) return;

    console.log('[Referral] Wallet credited for referrer', {
      referrerId: referrer.id,
      amount: nairaAmount,
    });

    if (rewardsGranted.referrerWalletCredited) {
      this.emitReferralWalletUpdated(referrer.id);
      await this.notificationService.referralSignupBonus(referrer.id, user.username);
    }
    if (rewardsGranted.refereeWalletCredited) {
      this.emitReferralWalletUpdated(user.id);
      await this.notificationService.refereeSignupBonus(user.id);
    }

    console.log('[Referral][END] Completed successfully');
  }

  private async creditReferralSignupWallet(
    tx: Prisma.TransactionClient,
    referrerId: number,
    amount: number,
    reference: string,
    description: string,
  ): Promise<boolean> {
    const existingCredit = await tx.walletTransaction.findFirst({
      where: { reference },
      select: { id: true },
    });
    if (existingCredit) return false;

    await tx.wallet.upsert({
      where: { userId: referrerId },
      update: {
        balance: { increment: amount },
        savingsBalance: { increment: amount },
              },
      create: {
        userId: referrerId,
        balance: amount,
        savingsBalance: amount,
              },
    });

    await tx.walletTransaction.create({
      data: {
        userId: referrerId,
        amount,
        type: 'credit',
        currency: 'NGN',
        status: 'SUCCESS',
        description,
        account_type: 'Savings',
        transactionType: 'Reward',
        reference,
        trx_ref: `REFERRAL_${generateFiveUniqueRandomNumbers()}`,
      },
    });

    await tx.activityWallet.create({
      data: {
        userId: referrerId,
        type: 'credit',
        title: description,
        description,
        amount,
        currency: 'NGN',
        status: 'SUCCESS',
      },
    });

    return true;
  }

  private async grantRefereeSignupBonus(
    tx: Prisma.TransactionClient,
    refereeId: number,
    referralId: number,
    amount: number,
  ): Promise<boolean> {
    const pointReference = `POINTS_REFERRAL_SIGNUP_REFEREE_${referralId}`;
    const walletReference = `REFERRAL_SIGNUP_REFEREE_${referralId}`;
    const existingPoint = await tx.point.findFirst({
      where: { reference: pointReference },
      select: { id: true },
    });

    if (!existingPoint) {
      await tx.point.create({
        data: {
          userId: refereeId,
          points: 20000,
          reference: pointReference,
          type: 'referee_signup_bonus',
          accountType: 'Savings',
        },
      });
      await tx.user.update({
        where: { id: refereeId },
        data: { lifetimePoints: { increment: 20000 } },
      });
    }

    return this.creditReferralSignupWallet(
      tx,
      refereeId,
      amount,
      walletReference,
      'Referee Bonus',
    );
  }

  private emitReferralWalletUpdated(userId: number): void {
    this.eventEmitter.emit('user.wallet.updated', { userId });
    this.eventEmitter.emit('user.payment.history', { userId });
  }
}
