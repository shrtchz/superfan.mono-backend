import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as handlebars from 'handlebars';
import * as path from 'path';
import { failureResponse } from '../common/interceptors/response.interceptor';
import { prisma } from '../prisma/prisma';
import { resolveTemplatesDir } from './mail.utils';

function capitalizeNameWords(value: string): string {
  return String(value || '')
    .trim()
    .split(/([\s._'-]+)/u)
    .map((part) =>
      /^[\s._'-]+$/u.test(part)
        ? part
        : `${part.charAt(0).toLocaleUpperCase()}${part.slice(1)}`,
    )
    .join('');
}

@Injectable()
export class MailService implements OnModuleInit {
  private readonly logger = new Logger(MailService.name);
  constructor(
    @InjectQueue('mail') private readonly mailQueue: Queue,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit() {
    this.registerPartials();
  }

  private registerPartials() {
    const partialsDir = resolveTemplatesDir(__dirname);

    if (fs.existsSync(partialsDir)) {
      const files = this.findHbsFiles(partialsDir);

      files.forEach((file) => {
        const templateExt = path.extname(file) || '.hbs';
        let templateName = path.basename(file, templateExt);
        const templateBaseDir = partialsDir;
        templateName = path
          .relative(templateBaseDir, file)
          .replace(templateExt, '');

        try {
          const template = fs.readFileSync(file, 'utf-8');
          handlebars.registerPartial(templateName, template);
        } catch (err) {
          console.error(`Failed to register partial ${templateName}:`, err);
        }
      });
    } else {
      console.warn(`Partials directory not found at ${partialsDir}`);
    }
  }

  private findHbsFiles(dir: string): string[] {
    let results: string[] = [];
    const list = fs.readdirSync(dir);
    list.forEach((file) => {
      file = path.join(dir, file);
      const stat = fs.statSync(file);
      if (stat && stat.isDirectory()) {
        results = results.concat(this.findHbsFiles(file));
      } else {
        if (path.extname(file) === '.hbs') {
          results.push(file);
        }
      }
    });
    return results;
  }


  async sendTestEmail(to: string, subject: string, context: any) {
    try {
      await this.mailQueue.add('send_email', {
        to,
        from: `Superfan <${
          this.configService.get<string>('LOCAL_SENDER_EMAIL') ||
          this.configService.get<string>('PROD_SENDER_EMAIL')
        }>`,
        subject,
        template: './test-email',
        context,
      });
    }
    catch (error) {
      throw failureResponse(error);
    }
  }

  async verifyEmail(
    email: string,
    code: string,
    firstName: string,
    source: 'email-template' | 'social-signup' = 'email-template',
  ): Promise<any> {
    this.logger.log('[MailService] verifyEmail called');
    try {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      if (normalizedEmail) {
        try {
          const [adminUser, pendingInvite] = await Promise.all([
            prisma.user.findFirst({
              where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
              select: {
                roleName: true,
                admin: { select: { id: true } },
                subAdmin: { select: { id: true } },
              },
            }),
            prisma.subAdminInvite.findFirst({
              where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
              select: { id: true },
            }),
          ]);
          const role = String(adminUser?.roleName || '').toLowerCase();
          if (
            pendingInvite ||
            adminUser?.admin ||
            adminUser?.subAdmin ||
            role === 'admin' ||
            role === 'superadmin' ||
            role === 'subadmin'
          ) {
            this.logger.log(`[MailService] Skipping verification email for admin/invited admin: ${email}`);
            return { skipped: true, reason: 'admin_no_verification_email' };
          }
        } catch {
          // If DB lookup is unavailable (e.g. unit test), continue normally
        }
      }
      const frontendUrl =
        this.configService.get<string>('FRONTEND_URL') ||
        process.env.FRONTEND_URL ||
        'https://superfan.ng';
      const verificationParams = new URLSearchParams({
        email,
        source,
      });
      if (source === 'social-signup') {
        verificationParams.set('provider', 'tiktok');
      }
      const verify_url = `${frontendUrl.replace(/\/+$/, '')}/verify-email?${verificationParams.toString()}`;
      const sender = `Superfan <${
        this.configService.get<string>('LOCAL_SENDER_EMAIL') ||
        this.configService.get<string>('PROD_SENDER_EMAIL') ||
        'admin@superfan.ng'
      }>`;

      const jobId = `verify-${createHash('sha256')
        .update(`${normalizedEmail}:${code}`)
        .digest('hex')}`;

      this.logger.log(`[MailService] Adding 'send_email' job to BullMQ queue "mail" for ${email}...`);
      const job = await this.mailQueue.add(
        'send_email',
        {
          to: email,
          from: sender,
          subject: 'Verify your email',
          template: './verify-email',
          context: { email, verify_url, firstName, code },
        },
        {
          attempts: 5,
          backoff: {
            type: 'exponential',
            delay: 10000,
          },
          jobId,
          // Keep completed verification jobs for the 10-minute OTP window to deduplicate webhook retries.
          removeOnComplete: { age: 600 },
        },
      );
      this.logger.log(`[MailService] Successfully queued 'send_email' job with ID: ${job?.id}`);
      return job;
    } catch (error: any) {
      this.logger.error(`[MailService] Failed to queue verifyEmail for ${email}: ${error?.message}`, error?.stack);
      throw failureResponse(error);
    }
  }

  /**
   * `accountKey` must identify the account (use `clerk:<clerkUserId>`), never
   * the trigger that happened to call this method. Every caller hashes the same
   * key so webhook retries, sign-in syncs and OTP verification collapse into a
   * single welcome email.
   */
  async welcomeUserEmail(
    email: string,
    firstName: string,
    loginUrl: string | undefined,
    accountKey: string,
  ) {
    try {
      const senderEmail =
        this.configService.get<string>('LOCAL_SENDER_EMAIL') ||
        this.configService.get<string>('PROD_SENDER_EMAIL') ||
        'admin@superfan.ng';
      const senderName =
        this.configService.get<string>('LOCAL_SENDER_NAME') ||
        this.configService.get<string>('PROD_SENDER_NAME') ||
        'Superfan';

      const frontendUrl =
        this.configService.get<string>('FRONTEND_URL') ||
        this.configService.get<string>('PROD_FRONTEND_URL') ||
        'https://superfan.ng';
      const resolvedLoginUrl = loginUrl || `${frontendUrl.replace(/\/+$/, '')}/sign-in`;
      const jobId = `welcome-${createHash('sha256')
        .update(accountKey)
        .digest('hex')}`;

      this.logger.log(`[MailService] Adding 'send_email' (welcome) job to BullMQ queue "mail" for ${email}...`);

      const job = await this.mailQueue.add(
        'send_email',
        {
          to: email,
          from: `"${senderName}" <${senderEmail}>`,
          subject: 'Welcome to Superfan!',
          template: './welcome-superfan',
          context: {
            email,
            firstName,
            login_url: resolvedLoginUrl,
            start_quiz_url: resolvedLoginUrl,
          },
        },
        {
          attempts: 5,
          backoff: {
            type: 'exponential',
            delay: 10000,
          },
          jobId,
          // Keep completed welcome jobs so duplicate signup triggers remain deduplicated.
          removeOnComplete: false,
        },
      );

      this.logger.log(`[MailService] Successfully queued welcome email job with ID: ${job?.id}`);
      return job;
    } catch (error: any) {
      this.logger.error(`[MailService] Failed to queue welcomeUserEmail for ${email}: ${error?.message}`, error?.stack);
      throw failureResponse(error);
    }
  }

  // in email, figure out which details should be used for the link.
  // check the link in the frontend and make sure it works with the details sent in the email.
  // in frontend, only email needs to be sent to the backend, so i am guessing, email will contain link that accepts the complete user details. i.e. firstName, lastName, email(prefilled), phone, password..
  async subAdminInvitationEmail(
    email: string,
    inviterName: string,
    inviteUrl: string,
    role: string,
    expiryDays: number,
    expiryDate: Date | string,
  ): Promise<any> {
    try {
      const normalizedRole = String(role || '')
        .toLowerCase()
        .replace(/[^a-z]/g, '');
      const emailRole =
        normalizedRole === 'owner' ||
        normalizedRole === 'superadmin' ||
        normalizedRole === 'ownersuperadmin'
          ? 'Super Admin'
          : 'Sub Admin';
      const formattedExpiryDate =
        expiryDate instanceof Date
          ? expiryDate.toLocaleDateString('en-US', {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
            })
          : String(expiryDate);

      let send_text = await this.mailQueue.add('send_email', {
        to: email,
        from: `Superfan <${
          this.configService.get<string>('LOCAL_SENDER_EMAIL') ||
          this.configService.get<string>('PROD_SENDER_EMAIL') ||
          'admin@superfan.ng'
        }>`,
        subject: `You have been invited to be a ${emailRole}`,
        template: 'subadmin-invitation',
        context: {
          email,
          inviterName: capitalizeNameWords(inviterName),
          inviteUrl,
          role: emailRole,
          expiryDays,
          expiryDate: formattedExpiryDate,
        },
      });
      return send_text;
    } catch (error) {
      throw failureResponse(error);
    }
  }

  async welcomeSubadminEmail(email: string): Promise<any> {
    try {
      await this.mailQueue.add('send_email', {
        to: email,
        from: `Superfan <${
          this.configService.get<string>('LOCAL_SENDER_EMAIL') ||
          this.configService.get<string>('PROD_SENDER_EMAIL')
        }>`,
        subject: 'Welcome to the team!',
        template: 'welcome-subadmin',
        context: { email },
      });
    } catch (error) {
      throw failureResponse(error);
    }
  }

  async sendPasswordReset(email: string, code: string): Promise<any> {
    try {
      await this.mailQueue.add('send_email', {
        to: email,
        from: `Superfan <${
          this.configService.get<string>('LOCAL_SENDER_EMAIL') ||
          this.configService.get<string>('PROD_SENDER_EMAIL')
        }>`,
        subject: 'Password reset request',
        template: 'password-reset',
        context: { email, code },
      });
    } catch (error) {
      throw failureResponse(error);
    }
  }

  async sendForgotPassword(email: string, resetToken: string[], username: string) {
    // const resetUrl = `${process.env.FRONTEND_URL}update-password?token=${resetToken}`;

    try {
      await this.mailQueue.add('send_email', {
        to: email,
        from: `Superfan <${
          this.configService.get<string>('LOCAL_SENDER_EMAIL') ||
          this.configService.get<string>('PROD_SENDER_EMAIL')
        }>`,
        subject: 'Reset your Superfan password',
        template: './password-reset.hbs',
        context: {
          resetToken,
          email,
          username
        },
      });
    } catch (error) {
      throw failureResponse(error);
    }
  }
}
