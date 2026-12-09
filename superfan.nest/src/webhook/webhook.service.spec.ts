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
});
