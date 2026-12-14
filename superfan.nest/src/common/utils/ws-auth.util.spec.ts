import { verifyToken } from '@clerk/backend';
import { prisma } from '../../prisma/prisma';
import { authenticateSocketClient } from './ws-auth.util';

jest.mock('@clerk/backend', () => ({
  verifyToken: jest.fn(),
}));

jest.mock('../../prisma/prisma', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
    },
  },
}));

const mockedVerifyToken = verifyToken as jest.Mock;
const mockFindUnique = (prisma as any).user.findUnique as jest.Mock;

function createSocket(): any {
  return {
    data: {},
    handshake: { auth: { token: 'valid-token' } },
    connected: true,
    emit: jest.fn(),
    disconnect: jest.fn(),
  };
}

describe('authenticateSocketClient account ban enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockedVerifyToken.mockResolvedValue({ sub: 'user_123' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('authenticates active users and stores identity on the socket', async () => {
    mockFindUnique.mockResolvedValue({
      id: 15,
      roleName: 'client',
      isBanned: false,
      banReason: null,
    });
    const client = createSocket();

    await expect(authenticateSocketClient(client)).resolves.toEqual({
      id: 15,
      roleName: 'client',
    });
    expect(client.data.userId).toBe(15);
    expect(client.data.roleName).toBe('client');
    expect(client.emit).not.toHaveBeenCalledWith(
      'account:banned',
      expect.anything(),
    );
  });

  it('pushes account:banned and disconnects banned users', async () => {
    mockFindUnique.mockResolvedValue({
      id: 15,
      roleName: 'client',
      isBanned: true,
      banReason: 'Fraud',
    });
    const client = createSocket();

    await expect(authenticateSocketClient(client)).resolves.toBeNull();
    expect(client.emit).toHaveBeenCalledWith(
      'account:banned',
      expect.objectContaining({
        code: 'ACCOUNT_BANNED',
        message: 'Your account has been banned. Contact support.',
        banReason: 'Fraud',
      }),
    );

    jest.advanceTimersByTime(200);
    expect(client.disconnect).toHaveBeenCalledWith(true);
  });

  it('does not emit duplicate ban events when gateways authenticate the same socket', async () => {
    mockFindUnique.mockResolvedValue({
      id: 15,
      roleName: 'client',
      isBanned: true,
      banReason: 'Fraud',
    });
    const client = createSocket();

    await authenticateSocketClient(client);
    await authenticateSocketClient(client);

    expect(client.emit).toHaveBeenCalledTimes(1);
  });
});
