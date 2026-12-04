import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { MailService } from './mail.service';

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
});
