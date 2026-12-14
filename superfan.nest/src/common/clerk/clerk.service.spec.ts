import { ClerkService } from './clerk.service';

describe('ClerkService.revokeAllSessionsForUser', () => {
  let service: ClerkService;
  let client: any;
  let getSessionList: jest.Mock;
  let revokeSession: jest.Mock;

  beforeEach(() => {
    getSessionList = jest.fn();
    revokeSession = jest.fn().mockResolvedValue({ id: 'sess' });
    client = {
      sessions: { getSessionList, revokeSession },
      users: { getUserList: jest.fn() },
    };
    service = new ClerkService({ get: jest.fn() } as any);
    (service as any).client = client;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('revokes every non-terminal Clerk session for the user', async () => {
    getSessionList
      .mockResolvedValueOnce({
        data: [
          { id: 'sess_1', status: 'active' },
          { id: 'sess_2', status: 'active' },
          { id: 'sess_old', status: 'ended' },
          { id: 'sess_revoked', status: 'revoked' },
        ],
      })
      .mockResolvedValueOnce({ data: [] });

    const count = await service.revokeAllSessionsForUser({
      clerkUserId: 'user_abc',
    });

    expect(count).toBe(2);
    expect(getSessionList).toHaveBeenCalledWith({
      userId: 'user_abc',
      limit: 100,
      offset: 0,
    });
    expect(revokeSession).toHaveBeenCalledWith('sess_1');
    expect(revokeSession).toHaveBeenCalledWith('sess_2');
    expect(revokeSession).not.toHaveBeenCalledWith('sess_old');
  });

  it('falls back to resolving the Clerk user by email', async () => {
    client.users.getUserList.mockResolvedValue({
      data: [{ id: 'user_from_email' }],
    });
    getSessionList.mockResolvedValueOnce({
      data: [{ id: 'sess_1', status: 'active' }],
    });
    getSessionList.mockResolvedValueOnce({ data: [] });

    const count = await service.revokeAllSessionsForUser({
      email: 'ada@example.com',
    });

    expect(count).toBe(1);
    expect(client.users.getUserList).toHaveBeenCalledWith({
      emailAddress: ['ada@example.com'],
      limit: 1,
    });
    expect(getSessionList).toHaveBeenCalledWith({
      userId: 'user_from_email',
      limit: 100,
      offset: 0,
    });
  });

  it('does not loop forever when revocation keeps failing', async () => {
    getSessionList.mockResolvedValue({
      data: [{ id: 'sess_bad', status: 'active' }],
    });
    revokeSession.mockRejectedValue(new Error('clerk down'));

    const count = await service.revokeAllSessionsForUser({
      clerkUserId: 'user_abc',
    });

    expect(count).toBe(0);
    expect(revokeSession).toHaveBeenCalledTimes(1);
  });

  it('returns 0 when there is no Clerk user to revoke', async () => {
    const count = await service.revokeAllSessionsForUser({});
    expect(count).toBe(0);
    expect(getSessionList).not.toHaveBeenCalled();
  });
});
