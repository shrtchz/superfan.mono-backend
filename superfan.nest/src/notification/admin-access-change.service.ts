import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { NotificationGateway } from './notification.gateway';

const ALL_FEATURE_PERMISSION_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 13, 14];

export interface AdminAccessChange {
  target: {
    id: number;
    firstName: string;
    lastName: string | null;
    username: string;
    roleName: string;
  };
  changedBy: {
    id: number;
    firstName: string;
    lastName: string | null;
    username: string;
  };
  roleBefore: string;
  roleAfter: string;
  permissionsBefore: number[];
  permissionsAfter: number[];
  changedAt: Date;
  accountClosed?: boolean;
}

@Injectable()
export class AdminAccessChangeService {
  constructor(private readonly gateway: NotificationGateway) {}

  private shortName(user: {
    firstName: string;
    lastName: string | null;
    username: string;
  }) {
    const firstName = String(user.firstName || '').trim();
    const lastInitial = String(user.lastName || '').trim().charAt(0);
    return firstName
      ? `${firstName}${lastInitial ? ` ${lastInitial}.` : ''}`
      : user.username;
  }

  private accessLabel(roleName: string, permissionIds: number[]) {
    const role = roleName.toLowerCase();
    if (role === 'superadmin' || role === 'admin') return 'Super Admin';
    if (role !== 'subadmin') return 'No Admin Access';
    return ALL_FEATURE_PERMISSION_IDS.every((id) => permissionIds.includes(id))
      ? 'Full Admin'
      : 'Restricted Admin';
  }

  private titleDirection(
    roleBefore: string,
    roleAfter: string,
    added: number[],
    removed: number[],
  ): 'upgraded' | 'downgraded' | 'changed' {
    if (added.length && removed.length) return 'changed';
    if (added.length) return 'upgraded';
    if (removed.length) return 'downgraded';

    const rank = (role: string) => {
      if (role === 'Super Admin') return 3;
      if (role === 'Full Admin') return 2;
      if (role === 'Restricted Admin') return 1;
      return 0;
    };
    const beforeRank = rank(roleBefore);
    const afterRank = rank(roleAfter);
    return afterRank > beforeRank
      ? 'upgraded'
      : afterRank < beforeRank
        ? 'downgraded'
        : 'changed';
  }

  async record(
    tx: Prisma.TransactionClient,
    change: AdminAccessChange,
  ) {
    const before = [...new Set(change.permissionsBefore)].sort((a, b) => a - b);
    const after = [...new Set(change.permissionsAfter)].sort((a, b) => a - b);
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    const added = after.filter((id) => !beforeSet.has(id));
    const removed = before.filter((id) => !afterSet.has(id));
    const roleBefore = this.accessLabel(change.roleBefore, before);
    const roleAfter = this.accessLabel(change.roleAfter, after);

    if (
      added.length === 0 &&
      removed.length === 0 &&
      change.roleBefore === change.roleAfter
    ) {
      return [];
    }

    const permissionNames = await tx.permission.findMany({
      where: { id: { in: [...added, ...removed] } },
      select: { id: true, name: true },
    });
    const nameById = new Map(permissionNames.map(({ id, name }) => [id, name]));
    const addedNames = added.map((id) => nameById.get(id) ?? `Permission ${id}`);
    const removedNames = removed.map((id) => nameById.get(id) ?? `Permission ${id}`);
    const direction = this.titleDirection(roleBefore, roleAfter, added, removed);
    const targetUsername = String(change.target.username || '').trim();
    const changedByUsername = String(change.changedBy.username || '').trim();
    const isAccountClosure = Boolean(change.accountClosed);
    const title = isAccountClosure
      ? 'Admin account closed'
      : `Admin access ${direction}`;
    const message = isAccountClosure
      ? `@${targetUsername}'s admin access was removed by @${changedByUsername}`
      : `${this.shortName(change.changedBy)} changed ${this.shortName(change.target)} from ${roleBefore} to ${roleAfter}`;
    const data: Prisma.InputJsonObject = {
      target_admin_id: change.target.id,
      changed_by_id: change.changedBy.id,
      role_before: roleBefore,
      role_after: roleAfter,
      permissions_added: added,
      permissions_removed: removed,
      permissions_added_names: addedNames,
      permissions_removed_names: removedNames,
      changed_at: change.changedAt.toISOString(),
      target_username: targetUsername,
      changed_by_username: changedByUsername,
      ...(isAccountClosure
        ? { account_closed: true, account_type: 'admin' }
        : {}),
    };

    await tx.adminAccessAudit.create({
      data: {
        targetAdminId: change.target.id,
        targetAdminName: this.shortName(change.target),
        changedById: change.changedBy.id,
        changedByName: this.shortName(change.changedBy),
        roleBefore,
        roleAfter,
        permissionsAdded: added,
        permissionsRemoved: removed,
        changedAt: change.changedAt,
      },
    });

    const recipients = await tx.user.findMany({
      where: { roleName: 'superadmin' },
      select: { id: true },
    });
    return Promise.all(
      recipients.map(({ id }) =>
        tx.notification.create({
          data: {
            userId: id,
            title,
            message,
            type: `admin_access_${direction}:high`,
            data,
            createdAt: change.changedAt,
          },
        }),
      ),
    );
  }

  async publish(notifications: Array<{ userId: number } & Record<string, unknown>>) {
    for (const notification of notifications) {
      await this.gateway.sendNotificationToUser(
        notification.userId,
        notification,
      );
    }
  }
}
