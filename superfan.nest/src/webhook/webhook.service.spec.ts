jest.mock('../prisma/prisma', () => ({
  prisma: {
    user: {
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    subAdminInvite: {
      findFirst: jest.fn(),
    },
  },
}));

import { prisma } from '../prisma/prisma';
import { MonnifyWebhookService } from './webhook.service';

const mockPrisma = prisma as unknown as {
  user: { findFirst: jest.Mock; update: jest.Mock };
  subAdminInvite: { findFirst: jest.Mock };
};

describe('MonnifyWebhookService Clerk email routing', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('sends one welcome instead of a verification email for an X/Twitter user', async () => {
    const mailService = {
      welcomeUserEmail: jest.fn().mockResolvedValue({ id: 'welcome-job' }),
      verifyEmail: jest.fn(),
    };
    const users = {
      updateUser: jest.fn().mockResolvedValue(undefined),
    };
    const clerkService = {
      findByEmail: jest.fn().mockResolvedValue({
        id: 'user_x',
        firstName: 'Alex',
        publicMetadata: {},
        externalAccounts: [{ provider: 'oauth_x' }],
        emailAddresses: [
          {
            id: 'email_x',
            emailAddress: 'alex@example.com',
            verification: { status: 'verified' },
          },
        ],
      }),
      getClient: jest.fn().mockReturnValue({ users }),
    };

    const service = new MonnifyWebhookService(
      {} as any,
      {} as any,
      {} as any,
      mailService as any,
      clerkService as any,
    );

    const result = await service.handleClerkWebhookEvent({
      type: 'email.created',
      data: {
        to_email_address: 'alex@example.com',
        otp_code: '123456',
      },
    });

    expect(mailService.verifyEmail).not.toHaveBeenCalled();
    expect(mailService.welcomeUserEmail).toHaveBeenCalledTimes(1);
    expect(mailService.welcomeUserEmail).toHaveBeenCalledWith(
      'alex@example.com',
      'Alex',
      'https://superfan.ng/sign-in',
      'clerk:user_x',
    );
    expect(users.updateUser).toHaveBeenCalledWith(
      'user_x',
      expect.objectContaining({
        publicMetadata: expect.objectContaining({
          welcomeEmailSent: true,
        }),
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        handled: true,
        template: 'welcome',
        provider: 'x',
      }),
    );
  });

  it('sends the verification email for an unverified TikTok email', async () => {
    mockPrisma.user.findFirst.mockResolvedValue({ id: 7 });
    mockPrisma.user.update.mockResolvedValue({ id: 7 });

    const mailService = {
      welcomeUserEmail: jest.fn(),
      verifyEmail: jest.fn().mockResolvedValue({ id: 'verification-job' }),
    };
    const clerkService = {
      findByEmail: jest.fn().mockResolvedValue({
        id: 'user_tiktok',
        firstName: 'Alex',
        publicMetadata: {},
        externalAccounts: [{ provider: 'oauth_tiktok' }],
        emailAddresses: [
          {
            id: 'email_tiktok',
            emailAddress: 'alex@example.com',
            verification: { status: 'unverified' },
          },
        ],
      }),
      getClient: jest.fn(),
    };

    const service = new MonnifyWebhookService(
      {} as any,
      {} as any,
      {} as any,
      mailService as any,
      clerkService as any,
    );

    const result = await service.handleClerkWebhookEvent({
      type: 'email.created',
      data: {
        to_email_address: 'alex@example.com',
        email_address_id: 'email_tiktok',
        otp_code: '654321',
      },
    });

    expect(mailService.welcomeUserEmail).not.toHaveBeenCalled();
    expect(mailService.verifyEmail).toHaveBeenCalledTimes(1);
    expect(mailService.verifyEmail).toHaveBeenCalledWith(
      'alex@example.com',
      '654321',
      'Alex',
      'social-signup',
    );
    expect(mockPrisma.user.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: {
        verificationCode: '654321',
        verificationCodeExpiry: expect.any(Date),
      },
    });
    expect(result).toEqual(
      expect.objectContaining({
        handled: true,
        event: 'email.created',
        template: 'verify-email',
        jobId: 'verification-job',
      }),
    );
    expect(result).not.toHaveProperty('otp');
  });

  it('does not send a verification email for a non-TikTok social account', async () => {
    mockPrisma.user.findFirst.mockResolvedValue({ id: 7 });

    const mailService = {
      welcomeUserEmail: jest.fn(),
      verifyEmail: jest.fn(),
    };
    const clerkService = {
      findByEmail: jest.fn().mockResolvedValue({
        id: 'user_x',
        firstName: 'Alex',
        publicMetadata: {},
        externalAccounts: [{ provider: 'oauth_x' }],
        emailAddresses: [
          {
            id: 'email_x',
            emailAddress: 'alex@example.com',
            verification: { status: 'unverified' },
          },
        ],
      }),
      getClient: jest.fn(),
    };

    const service = new MonnifyWebhookService(
      {} as any,
      {} as any,
      {} as any,
      mailService as any,
      clerkService as any,
    );

    const result = await service.handleClerkWebhookEvent({
      type: 'email.created',
      data: {
        to_email_address: 'alex@example.com',
        email_address_id: 'email_x',
        otp_code: '111111',
      },
    });

    expect(mailService.verifyEmail).not.toHaveBeenCalled();
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        handled: false,
        reason: 'verification_email_not_required',
      }),
    );
  });

  it('sends a verification email when an in-progress signup has no Clerk user yet', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(null);

    const mailService = {
      welcomeUserEmail: jest.fn(),
      verifyEmail: jest.fn().mockResolvedValue({ id: 'verification-job' }),
    };
    const clerkService = {
      findByEmail: jest.fn().mockResolvedValue(null),
      getClient: jest.fn(),
    };

    const service = new MonnifyWebhookService(
      {} as any,
      {} as any,
      {} as any,
      mailService as any,
      clerkService as any,
    );

    const result = await service.handleClerkWebhookEvent({
      type: 'email.created',
      data: {
        to_email_address: 'new-tiktok@example.com',
        otp_code: '222222',
      },
    });

    expect(mailService.verifyEmail).toHaveBeenCalledWith(
      'new-tiktok@example.com',
      '222222',
      'new-tiktok',
      'social-signup',
    );
    expect(result).toEqual(
      expect.objectContaining({
        handled: true,
        template: 'verify-email',
        jobId: 'verification-job',
      }),
    );
  });

  it('does not send a welcome email before a password signup completes OTP verification', async () => {
    mockPrisma.user.findFirst.mockResolvedValue({
      roleName: 'client',
      active: false,
      admin: null,
      subAdmin: null,
    });
    mockPrisma.subAdminInvite.findFirst.mockResolvedValue(null);

    const mailService = {
      welcomeUserEmail: jest.fn(),
      verifyEmail: jest.fn(),
    };
    const clerkService = {
      findByEmail: jest.fn(),
      getClient: jest.fn(),
    };

    const service = new MonnifyWebhookService(
      {} as any,
      {} as any,
      {} as any,
      mailService as any,
      clerkService as any,
    );

    const result = await service.handleClerkWebhookEvent({
      type: 'user.created',
      data: {
        id: 'user_member',
        first_name: 'Member',
        primary_email_address_id: 'email_member',
        email_addresses: [
          {
            id: 'email_member',
            email_address: 'member@example.com',
            verification: { status: 'verified' },
          },
        ],
        external_accounts: [],
        public_metadata: {},
      },
    });

    expect(mailService.welcomeUserEmail).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        handled: false,
        reason: 'awaiting_email_verification',
      }),
    );
  });

  it('sends one welcome email once the password signup is verified locally', async () => {
    mockPrisma.user.findFirst.mockResolvedValue({
      roleName: 'client',
      active: true,
      admin: null,
      subAdmin: null,
    });
    mockPrisma.subAdminInvite.findFirst.mockResolvedValue(null);

    const users = {
      updateUser: jest.fn().mockResolvedValue(undefined),
    };
    const mailService = {
      welcomeUserEmail: jest.fn().mockResolvedValue({ id: 'welcome-job' }),
      verifyEmail: jest.fn(),
    };
    const clerkService = {
      findByEmail: jest.fn(),
      getClient: jest.fn().mockReturnValue({ users }),
    };

    const service = new MonnifyWebhookService(
      {} as any,
      {} as any,
      {} as any,
      mailService as any,
      clerkService as any,
    );

    const result = await service.handleClerkWebhookEvent({
      type: 'user.updated',
      data: {
        id: 'user_member',
        first_name: 'Member',
        primary_email_address_id: 'email_member',
        email_addresses: [
          {
            id: 'email_member',
            email_address: 'member@example.com',
            verification: { status: 'verified' },
          },
        ],
        external_accounts: [],
        public_metadata: {},
      },
    });

    expect(mailService.welcomeUserEmail).toHaveBeenCalledTimes(1);
    expect(mailService.welcomeUserEmail).toHaveBeenCalledWith(
      'member@example.com',
      'Member',
      'https://superfan.ng/sign-in',
      'clerk:user_member',
    );
    expect(result).toEqual(
      expect.objectContaining({ handled: true, to: 'member@example.com' }),
    );
  });
});
