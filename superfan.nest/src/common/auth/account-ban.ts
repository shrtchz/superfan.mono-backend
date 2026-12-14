import { ForbiddenException } from '@nestjs/common';

export const ACCOUNT_BANNED_CODE = 'ACCOUNT_BANNED';
export const ACCOUNT_BANNED_MESSAGE =
  'Your account has been banned. Contact support.';

export interface AccountBannedPayload {
  statusCode: number;
  code: string;
  message: string;
  banReason?: string;
}

export function buildAccountBannedPayload(
  banReason?: string | null,
): AccountBannedPayload {
  const normalizedReason =
    typeof banReason === 'string' && banReason.trim()
      ? banReason.trim()
      : undefined;
  return {
    statusCode: 403,
    code: ACCOUNT_BANNED_CODE,
    message: ACCOUNT_BANNED_MESSAGE,
    ...(normalizedReason ? { banReason: normalizedReason } : {}),
  };
}

export function accountBannedException(
  banReason?: string | null,
): ForbiddenException {
  return new ForbiddenException(buildAccountBannedPayload(banReason));
}
