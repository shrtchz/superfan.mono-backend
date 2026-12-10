import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { MailService } from './mail.service';
import { prisma } from '../prisma/prisma';

describe('MailService admin invitation labels', () => {
  const queue = {
    add: jest.fn().mockResolvedValue({ id: 'mail-job' }),
  };
  const config = {
    get: jest.fn().mockReturnValue(undefined),
  };
  const service = new MailService(
    queue as unknown as Queue,
    config as unknown as ConfigService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['Owner', 'Super Admin'],
    ['Super Admin', 'Super Admin'],
    ['Restricted Admin', 'Sub Admin'],
    ['Full Admin', 'Sub Admin'],
  ])('uses %s as the %s email label', async (inputRole, expectedRole) => {
    await service.subAdminInvitationEmail(
      'invitee@example.com',
      'odofin smith',
      'https://example.com/invite',
      inputRole,
      7,
      new Date('2026-12-03T00:00:00.000Z'),
    );

    expect(queue.add).toHaveBeenCalledWith(
      'send_email',
      expect.objectContaining({
        subject: `You have been invited to be a ${expectedRole}`,
        context: expect.objectContaining({
          role: expectedRole,
          inviterName: 'Odofin Smith',
        }),
      }),
    );
  });

  it('links verification emails to the code-entry route without exposing the code in the URL', async () => {
    jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
    jest.spyOn(prisma.subAdminInvite, 'findFirst').mockResolvedValue(null);
    config.get.mockImplementation((key: string) =>
      key === 'FRONTEND_URL' ? 'https://app.example.com/' : undefined,
    );

    await service.verifyEmail('member@example.com', '123456', 'Member');

    expect(queue.add).toHaveBeenCalledWith(
      'send_email',
      expect.objectContaining({
        template: './verify-email',
        context: expect.objectContaining({
          verify_url:
            'https://app.example.com/verify-email?email=member%40example.com&source=email-template',
          code: '123456',
        }),
      }),
      expect.any(Object),
    );
  });

  it('routes TikTok social verification emails to the code-entry flow', async () => {
    jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
    jest.spyOn(prisma.subAdminInvite, 'findFirst').mockResolvedValue(null);
    config.get.mockImplementation((key: string) =>
      key === 'FRONTEND_URL' ? 'https://app.example.com/' : undefined,
    );

    await service.verifyEmail(
      'member@example.com',
      '123456',
      'Member',
      'social-signup',
    );

    expect(queue.add).toHaveBeenCalledWith(
      'send_email',
      expect.objectContaining({
        context: expect.objectContaining({
          verify_url:
            'https://app.example.com/verify-email?email=member%40example.com&source=social-signup&provider=tiktok',
        }),
      }),
      expect.any(Object),
    );
  });

  it('deduplicates identical verification sends per email and code', async () => {
    jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
    jest.spyOn(prisma.subAdminInvite, 'findFirst').mockResolvedValue(null);

    await service.verifyEmail('member@example.com', '123456', 'Member');
    await service.verifyEmail('member@example.com', '123456', 'Member');
    await service.verifyEmail('member@example.com', '654321', 'Member');

    const jobIds = queue.add.mock.calls.map((call) => call[2].jobId);
    expect(jobIds[0]).toBe(jobIds[1]);
    expect(jobIds[2]).not.toBe(jobIds[0]);
    expect(jobIds[0]).toMatch(/^verify-[a-f0-9]{64}$/);
  });

  it('uses a retained stable job id to deduplicate welcome emails per account', async () => {
    await service.welcomeUserEmail(
      'member@example.com',
      'Member',
      'https://app.example.com/sign-in',
      'clerk:user_123',
    );
    await service.welcomeUserEmail(
      'member@example.com',
      'Member',
      'https://app.example.com/sign-in',
      'clerk:user_123',
    );

    expect(queue.add).toHaveBeenCalledWith(
      'send_email',
      expect.objectContaining({
        to: 'member@example.com',
        subject: 'Welcome to Superfan!',
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^welcome-[a-f0-9]{64}$/),
        removeOnComplete: false,
      }),
    );
    const firstJobId = queue.add.mock.calls[0][2].jobId;
    const secondJobId = queue.add.mock.calls[1][2].jobId;
    expect(secondJobId).toBe(firstJobId);
    expect(queue.add.mock.calls[0][2].removeOnComplete).toBe(false);
  });
});
