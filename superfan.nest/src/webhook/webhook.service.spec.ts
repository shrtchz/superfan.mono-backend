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
    jest.clearAllMocks();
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

  it('persists a Clerk OTP for an unverified social email without sending a duplicate email', async () => {
    mockPrisma.user.findFirst.mockResolvedValue({ id: 7 });
    mockPrisma.user.update.mockResolvedValue({ id: 7 });

    const mailService = {
      welcomeUserEmail: jest.fn(),
      verifyEmail: jest.fn(),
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

    // Clerk already delivered this email; forwarding it here caused duplicates.
    expect(mailService.verifyEmail).not.toHaveBeenCalled();
    expect(mailService.welcomeUserEmail).not.toHaveBeenCalled();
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
        deliveredBy: 'clerk',
      }),
    );
    expect(result).not.toHaveProperty('otp');
    expect(result).not.toHaveProperty('jobId');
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
