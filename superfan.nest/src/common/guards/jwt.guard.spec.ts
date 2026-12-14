import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { verifyToken } from '@clerk/backend';
import { JwtGuard } from './jwt.guard';

jest.mock('@clerk/backend', () => ({
  verifyToken: jest.fn(),
}));

const mockedVerifyToken = verifyToken as jest.Mock;

function createContext(overrides: {
  isPublic?: boolean;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
}) {
  const request: any = {
    headers: overrides.headers ?? { authorization: 'Bearer valid-token' },
    cookies: overrides.cookies ?? {},
  };
  const context: any = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  };
  const reflector: any = {
    getAllAndOverride: jest.fn().mockReturnValue(Boolean(overrides.isPublic)),
  };
  return { context, request, reflector };
}

describe('JwtGuard account ban enforcement', () => {
  let userService: any;
  let clerkService: any;

  beforeEach(() => {
    jest.clearAllMocks();
    userService = {
      findUserByClerkId: jest.fn(),
      findUserByEmail: jest.fn(),
    };
    clerkService = {
      getClient: jest.fn(() => ({
        users: { getUser: jest.fn() },
      })),
    };
  });

  it('allows public routes without verifying tokens', async () => {
    const { context, reflector } = createContext({ isPublic: true });
    const guard = new JwtGuard(reflector, userService, clerkService);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(mockedVerifyToken).not.toHaveBeenCalled();
  });

  it('attaches an active user to the request', async () => {
    mockedVerifyToken.mockResolvedValue({ sub: 'user_active' });
    userService.findUserByClerkId.mockResolvedValue({
      id: 42,
      roleName: 'client',
      isBanned: false,
    });
    const { context, request, reflector } = createContext({});
    const guard = new JwtGuard(reflector, userService, clerkService);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user.id).toBe(42);
  });

  it('rejects a banned user with ACCOUNT_BANNED instead of invalid-token', async () => {
    mockedVerifyToken.mockResolvedValue({ sub: 'user_banned' });
    userService.findUserByClerkId.mockResolvedValue({
      id: 7,
      roleName: 'client',
      isBanned: true,
      banReason: 'Repeated abuse',
    });
    const { context, reflector } = createContext({});
    const guard = new JwtGuard(reflector, userService, clerkService);

    let thrown: unknown;
    try {
      await guard.canActivate(context);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ForbiddenException);
    expect((thrown as ForbiddenException).getResponse()).toEqual({
      statusCode: 403,
      code: 'ACCOUNT_BANNED',
      message: 'Your account has been banned. Contact support.',
      banReason: 'Repeated abuse',
    });
  });

  it('still rejects requests without a token', async () => {
    const { context, reflector } = createContext({
      headers: {},
      cookies: {},
    });
    const guard = new JwtGuard(reflector, userService, clerkService);

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
