jest.mock('../prisma/prisma', () => ({
  prisma: {
    user: {
      findFirst: jest.fn(),
    },
  },
}));

import { MonnifyWebhookService } from './webhook.service';

describe('MonnifyWebhookService Clerk social email routing', () => {
  it('sends welcome instead of verification email for an X/Twitter user', async () => {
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
    expect(mailService.welcomeUserEmail).toHaveBeenCalledWith(
      'alex@example.com',
      'Alex',
      'https://superfan.ng/sign-in',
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

  it('sends an OTP for an unverified email added to a social account', async () => {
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
    expect(mailService.verifyEmail).toHaveBeenCalledWith(
      'alex@example.com',
      '654321',
      'alex',
      'social-signup',
      expect.any(String),
    );
    expect(result).not.toHaveProperty('otp');
    expect(result).toEqual(
      expect.objectContaining({
        handled: true,
        event: 'email.created',
      }),
    );
  });
});
