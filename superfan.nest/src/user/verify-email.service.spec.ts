import { ForbiddenException } from '@nestjs/common';
import { User } from '@prisma/client';
import { prisma } from '../prisma/prisma';
import { UserService } from './user.service';

jest.mock('../prisma/prisma', () => ({
  prisma: {
    user: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

describe('UserService.verifyEmailCode', () => {
  const email = 'member@example.com';
  const code = '123456';
  const user = {
    id: 42,
    email,
    firstName: 'Member',
    username: 'member',
    roleName: 'client',
    verificationCode: code,
    verificationCodeExpiry: new Date(Date.now() + 60_000),
  } as User;

  let service: UserService;
  let userRegistered: jest.Mock;
  let welcomeUserEmail: jest.Mock;
  let logError: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    service = Object.create(UserService.prototype) as UserService;
    userRegistered = jest.fn().mockResolvedValue(undefined);
    welcomeUserEmail = jest.fn().mockResolvedValue(undefined);
    logError = jest.fn();

    Object.defineProperties(service, {
      taskService: { value: { userRegistered } },
      mail: { value: { welcomeUserEmail } },
      logger: { value: { error: logError } },
    });
  });

  it('preserves invalid-code errors as client errors', async () => {
    jest.mocked(prisma.user.findFirst).mockResolvedValue(user);

    await expect(
      service.verifyEmailCode({ email, verificationCode: '000000' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('does not report verification failure when post-verification side effects fail', async () => {
    jest.mocked(prisma.user.findFirst).mockResolvedValue(user);
    jest.mocked(prisma.user.updateMany).mockResolvedValue({ count: 1 });
    userRegistered.mockRejectedValue(new Error('activity service unavailable'));
    welcomeUserEmail.mockRejectedValue(new Error('mail service unavailable'));

    await expect(
      service.verifyEmailCode({ email, verificationCode: code }),
    ).resolves.toEqual({ message: 'Email verified successfully', id: user.id });
    expect(logError).toHaveBeenCalledTimes(2);
  });
});
